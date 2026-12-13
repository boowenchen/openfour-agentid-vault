// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IOpenFourPresetValidator} from "./openfour/interfaces/IOpenFourPresetValidator.sol";
import {OpenFourTypes} from "./openfour/libraries/OpenFourTypes.sol";
import {AgentGatePolicy} from "./libraries/AgentGatePolicy.sol";
import {MilestoneTerms} from "./libraries/MilestoneTerms.sol";

/// @notice Binds the gate, the original Bonding Tax V1 policy and the royalty template at creation.
contract AgentGatePresetValidator is IOpenFourPresetValidator {
    bytes32 public constant FORWARD_VAULT_TYPE_ID = keccak256("SafuSkill.ForwardVault.v1");
    address public immutable vaultTemplate;
    address public immutable trustedRegistry;
    IOpenFourPresetValidator public immutable bondingValidator;
    uint256 public immutable bondingPresetId;

    // Matches the public TaxToken.TaxTokenUserParams create schema. The token
    // module adds the platform dispatch thresholds after it consumes this tuple.
    struct TaxTokenUserParams {
        address founder;
        uint256 buyFeeRate;
        uint256 sellFeeRate;
        uint256 rateFounder;
        uint256 rateHolder;
        uint256 rateBurn;
        uint256 rateLiquidity;
        uint256 minShare;
        bytes32 taxVaultTypeId;
        bytes taxVaultInitParams;
    }

    // Matches the public ForwardVault.InitParams (a single dynamic tuple).
    struct ForwardParams {
        address template;
        bytes initData;
    }

    error InvalidBinding();
    error InvalidLaunchAmounts();
    error InvalidGateParams();
    error UnexpectedRegistry();
    error WalletCapAboveRaise();
    error InvalidTaxRates();
    error InvalidTaxWeights();
    error WrongVaultType();
    error WrongVaultTemplate();
    error InvalidMilestoneParams();

    constructor(address template_, address registry_, address baseValidator_, uint256 basePresetId_) {
        if (
            template_.code.length == 0 || baseValidator_.code.length == 0 || basePresetId_ == 0
                || (registry_ != address(0) && registry_.code.length == 0)
        ) revert InvalidBinding();
        vaultTemplate = template_;
        trustedRegistry = registry_;
        bondingValidator = IOpenFourPresetValidator(baseValidator_);
        bondingPresetId = basePresetId_;
    }

    function validate(uint256, OpenFourTypes.TokenInitParams calldata params) external view override {
        if (
            bytes(params.name).length == 0 || bytes(params.symbol).length == 0 || params.quoteAsset.code.length == 0
                || params.saleAmount == 0 || params.saleAmount >= params.maxSupply || params.raiseAmount == 0
        ) revert InvalidLaunchAmounts();
        if (params.customDataParams.length != 0) revert InvalidGateParams();

        AgentGatePolicy.Params memory gate = AgentGatePolicy.decode(params.tradeParams);
        if (gate.agentIdRegistry != address(0) && gate.agentIdRegistry != trustedRegistry) revert UnexpectedRegistry();
        if (gate.maxWalletQuote > params.raiseAmount) revert WalletCapAboveRaise();
        _validateFounderTax(params.tokenParams);

        // Preserve the original token, vault, curve, migrate and funding constraints.
        // Its public validator sees the original preset's empty tax-trade parameters.
        OpenFourTypes.TokenInitParams memory original = params;
        original.tradeParams = bytes("");
        bondingValidator.validate(bondingPresetId, original);
    }

    function _validateFounderTax(bytes calldata encoded) private view {
        TaxTokenUserParams memory tax = abi.decode(encoded, (TaxTokenUserParams));
        if (tax.buyFeeRate > 1000 || tax.sellFeeRate < 100 || tax.sellFeeRate > 1000) revert InvalidTaxRates();
        if (
            tax.rateFounder == 0 || tax.rateFounder > 100 || tax.rateHolder > 100 || tax.rateBurn > 100
                || tax.rateLiquidity > 100 || tax.rateFounder + tax.rateHolder + tax.rateBurn + tax.rateLiquidity != 100
        ) revert InvalidTaxWeights();
        if (tax.taxVaultTypeId != FORWARD_VAULT_TYPE_ID) revert WrongVaultType();
        ForwardParams memory forward = abi.decode(tax.taxVaultInitParams, (ForwardParams));
        if (forward.template != vaultTemplate) revert WrongVaultTemplate();
        if (forward.initData.length != 7 * 32) revert InvalidMilestoneParams();
        MilestoneTerms.validate(abi.decode(forward.initData, (MilestoneTerms.Params)));
    }
}
