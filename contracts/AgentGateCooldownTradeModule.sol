// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IAgentIdRegistry} from "./interfaces/IAgentIdRegistry.sol";
import {AgentGatePolicy} from "./libraries/AgentGatePolicy.sol";
import {IOpenFourModuleSchema} from "./openfour/interfaces/IOpenFourModuleSchema.sol";
import {IOpenFourToken} from "./openfour/interfaces/IOpenFourToken.sol";
import {IOpenFourTradeModule} from "./openfour/interfaces/IOpenFourTradeModule.sol";
import {OpenFourTypes, ModuleEncodeSchema, ParamDescriptor} from "./openfour/libraries/OpenFourTypes.sol";

interface IAgentGateDataView {
    function walletState(address trader) external view returns (uint256 cumulativeBuyQuote, uint64 lastTradeAt);
}

/// @dev Public getters used by OpenFour's MIT-licensed TaxBondingTradeModule.
interface IAgentGateTaxRates {
    function buyFeeRate() external view returns (uint256);
    function sellFeeRate() external view returns (uint256);
}

/// @notice Agent ID opening window and wallet limits for OpenFour's tax bonding lifecycle.
contract AgentGateCooldownTradeModule is Initializable, IOpenFourTradeModule, IOpenFourModuleSchema {
    uint256 private constant VIEW_GAS_LIMIT = 150_000;
    uint256 private constant MAX_TAX_BPS = 1000;

    address public boundToken;
    address public fourCore;
    uint256 public agentOnlyUntil;
    AgentGatePolicy.Params public config;
    bytes private _initParams;
    string private _moduleVersion;

    error InvalidBinding();
    error GateNotInitialized();
    error WrongToken(address supplied, address expected);
    error SellNotEnabled();
    error AgentIdRequired(address trader);
    error AgentRegistryUnavailable(address registry);
    error CustomDataUnavailable(address token);
    error WalletCooldownActive(address trader, uint256 nextAllowedAt);
    error WalletBuyCapExceeded(address trader, uint256 purchased, uint256 requestedQuote, uint256 cap);
    error TaxRateUnavailable(address token);

    constructor() {
        _disableInitializers();
    }

    function init(address token_, address core_, bytes calldata rawParams, string calldata moduleVersion_)
        external override initializer
    {
        if (token_ == address(0) || core_ == address(0)) revert InvalidBinding();
        AgentGatePolicy.Params memory p = AgentGatePolicy.decode(rawParams);
        boundToken = token_;
        fourCore = core_;
        config = p;
        agentOnlyUntil = block.timestamp + p.agentOnlyDuration;
        _initParams = rawParams;
        _moduleVersion = moduleVersion_;
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.trade.agent_gate_cooldown";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    function getInitParams() external view override returns (bytes memory) {
        return _initParams;
    }

    /// @inheritdoc IOpenFourTradeModule
    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external view override returns (OpenFourTypes.TradeResult memory)
    {
        if (fourCore == address(0)) return _blocked(abi.encodeWithSelector(GateNotInitialized.selector));
        if (ctx.token != boundToken) return _blocked(abi.encodeWithSelector(WrongToken.selector, ctx.token, boundToken));

        AgentGatePolicy.Params memory p = config;
        if (!ctx.isBuy && !p.sellEnabled) return _blocked(abi.encodeWithSelector(SellNotEnabled.selector));
        if (block.timestamp < agentOnlyUntil) {
            (bool readable, bool registered) = _identity(p.agentIdRegistry, ctx.trader);
            if (!readable) return _blocked(abi.encodeWithSelector(AgentRegistryUnavailable.selector, p.agentIdRegistry));
            if (!registered) return _blocked(abi.encodeWithSelector(AgentIdRequired.selector, ctx.trader));
        }
        if (p.cooldownSeconds != 0 || (ctx.isBuy && p.maxWalletQuote != 0)) {
            bytes memory rejection = _walletRejection(ctx, p);
            if (rejection.length != 0) return _blocked(rejection);
        }
        return _taxResult(ctx.token, ctx.isBuy);
    }

    function _walletRejection(OpenFourTypes.TradeContext calldata ctx, AgentGatePolicy.Params memory p)
        private view returns (bytes memory)
    {
        (bool ok, uint256 size, uint256 rawAddress,) =
            _read(ctx.token, abi.encodeCall(IOpenFourToken.customData, ()));
        if (!ok || size != 32 || rawAddress == 0 || rawAddress > type(uint160).max) {
            return abi.encodeWithSelector(CustomDataUnavailable.selector, ctx.token);
        }
        uint256 purchased;
        uint256 lastTrade;
        (ok, size, purchased, lastTrade) =
            _read(address(uint160(rawAddress)), abi.encodeCall(IAgentGateDataView.walletState, (ctx.trader)));
        if (!ok || size != 64 || lastTrade > type(uint64).max) {
            return abi.encodeWithSelector(CustomDataUnavailable.selector, ctx.token);
        }

        uint256 nextAllowed = lastTrade + p.cooldownSeconds;
        if (p.cooldownSeconds != 0 && lastTrade != 0 && block.timestamp < nextAllowed) {
            return abi.encodeWithSelector(WalletCooldownActive.selector, ctx.trader, nextAllowed);
        }
        uint256 cap = p.maxWalletQuote;
        if (ctx.isBuy && cap != 0 && (purchased >= cap || ctx.curveQuote > cap - purchased)) {
            return abi.encodeWithSelector(WalletBuyCapExceeded.selector, ctx.trader, purchased, ctx.curveQuote, cap);
        }
        return "";
    }

    /// @dev Validate the ABI header without allocating or copying the returned handle.
    function _identity(address registry, address trader) private view returns (bool readable, bool registered) {
        (bool ok, uint256 size, uint256 offset, uint256 length) =
            _read(registry, abi.encodeCall(IAgentIdRegistry.handleOf, (trader)));
        if (!ok || size < 64 || offset != 32 || size % 32 != 0) return (false, false);
        uint256 payloadSize = size - 64;
        if (length > payloadSize || payloadSize - length >= 32) return (false, false);
        return (true, length != 0);
    }

    function _taxResult(address token, bool isBuy) private view returns (OpenFourTypes.TradeResult memory) {
        bytes4 selector = isBuy ? IAgentGateTaxRates.buyFeeRate.selector : IAgentGateTaxRates.sellFeeRate.selector;
        (bool ok, uint256 size, uint256 bps,) = _read(token, abi.encodeWithSelector(selector));
        if (!ok || size != 32 || bps > MAX_TAX_BPS) return _blocked(abi.encodeWithSelector(TaxRateUnavailable.selector, token));

        OpenFourTypes.FeeTier[] memory fees = new OpenFourTypes.FeeTier[](bps == 0 ? 0 : 1);
        if (bps != 0) fees[0] = OpenFourTypes.FeeTier(token, uint16(bps));
        return OpenFourTypes.TradeResult(true, 0, type(uint256).max, fees, "");
    }

    /// @dev Read at most the first two words, even for dynamic strings or external errors.
    ///      The caller checks the full ABI return size before interpreting either word.
    function _read(address target, bytes memory input)
        private view returns (bool ok, uint256 size, uint256 word0, uint256 word1)
    {
        assembly ("memory-safe") {
            ok := staticcall(VIEW_GAS_LIMIT, target, add(input, 32), mload(input), 0, 64)
            size := returndatasize()
            word0 := mload(0)
            word1 := mload(32)
        }
    }

    function _blocked(bytes memory rejection) private pure returns (OpenFourTypes.TradeResult memory) {
        return OpenFourTypes.TradeResult(false, 0, 0, new OpenFourTypes.FeeTier[](0), rejection);
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](5);
        p[0] = ParamDescriptor("agentIdRegistry", "address", 0, true, "Agent ID registry", "",
            "Use the preset's registry on this chain when the opening window is enabled.", "", "");
        p[1] = ParamDescriptor("agentOnlyDuration", "uint32", 0, true, "Agent opening (seconds)", "0",
            "Starts when the token is created. Zero opens trading immediately.", "0", "4294967295");
        p[2] = ParamDescriptor("cooldownSeconds", "uint32", 0, true, "Wallet cooldown (seconds)", "0",
            "Applies after each completed buy or sell. Zero disables the cooldown.", "0", "4294967295");
        p[3] = ParamDescriptor("maxWalletQuote", "uint256", 0, true, "Lifetime buy cap (raw quote units)", "0",
            "Cumulative executed buy quote before fees. Zero disables the cap.", "0", "");
        p[4] = ParamDescriptor("sellEnabled", "bool", 0, false, "Enable bonding sells", "true",
            "Allow sells while the token is on the bonding curve.", "", "");
        return ModuleEncodeSchema("trade", 1, p);
    }
}
