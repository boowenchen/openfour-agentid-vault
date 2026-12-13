// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IOpenFourCustomDataModule} from "./openfour/interfaces/IOpenFourCustomDataModule.sol";
import {IOpenFourModuleSchema} from "./openfour/interfaces/IOpenFourModuleSchema.sol";
import {OpenFourTypes, ModuleEncodeSchema, ParamDescriptor} from "./openfour/libraries/OpenFourTypes.sol";

/// @notice Per-token execution history for the AgentGate trade module.
contract AgentGateCustomDataModule is Initializable, IOpenFourCustomDataModule, IOpenFourModuleSchema {
    struct WalletState {
        uint256 cumulativeBuyQuote;
        uint64 lastTradeAt;
    }

    address public token;
    address public fourCore;
    uint256 public migratedAt;
    mapping(address => WalletState) public walletState;
    string private _moduleVersion;

    error InvalidBinding();
    error UnexpectedCustomDataParams();
    error OnlyCore();
    error WrongToken(address supplied, address expected);

    event TradeRecorded(
        address indexed trader, bool isBuy, uint256 executedAmount, uint256 curveQuote,
        uint256 cumulativeBuyQuote, uint256 timestamp
    );
    event MigrationRecorded(address indexed token, uint256 totalRaised, uint256 remainingForSale);

    constructor() {
        _disableInitializers();
    }

    modifier onlyBoundCore(address suppliedToken) {
        if (msg.sender != fourCore) revert OnlyCore();
        if (suppliedToken != token) revert WrongToken(suppliedToken, token);
        _;
    }

    function init(address token_, address core_, bytes calldata rawParams, string calldata moduleVersion_)
        external override initializer
    {
        if (token_ == address(0) || core_ == address(0)) revert InvalidBinding();
        if (rawParams.length != 0) revert UnexpectedCustomDataParams();
        token = token_;
        fourCore = core_;
        _moduleVersion = moduleVersion_;
    }

    function afterHook(OpenFourTypes.TradeHookContext calldata ctx) external override onlyBoundCore(ctx.token) {
        if (ctx.executedAmount == 0) return;
        WalletState storage state = walletState[ctx.trader];
        if (ctx.isBuy) state.cumulativeBuyQuote += ctx.curveQuote;
        state.lastTradeAt = uint64(block.timestamp);
        emit TradeRecorded(ctx.trader, ctx.isBuy, ctx.executedAmount, ctx.curveQuote, state.cumulativeBuyQuote, block.timestamp);
    }

    function onMigrate(OpenFourTypes.MigrateHookContext calldata ctx) external override onlyBoundCore(ctx.token) {
        migratedAt = block.timestamp;
        emit MigrationRecorded(ctx.token, ctx.totalRaised, ctx.remainingForSale);
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.data.agent_gate";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    function getInitParams() external pure returns (bytes memory) {
        return "";
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        return ModuleEncodeSchema("customData", 1, new ParamDescriptor[](0));
    }
}
