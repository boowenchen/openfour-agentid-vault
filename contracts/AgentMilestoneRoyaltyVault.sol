// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import {BaseTaxVault} from "./openfour/taxvault/BaseTaxVault.sol";
import {ModuleEncodeSchema, ParamDescriptor} from "./openfour/libraries/OpenFourTypes.sol";
import {MilestoneTerms} from "./libraries/MilestoneTerms.sol";

/// @title Agent Milestone Royalty Vault
/// @notice Pull-based distribution of founder tax received by an OpenFour ForwardVault clone.
/// @dev The wrapper handles the author's royalty. All amounts here refer to the clone's net receipts.
contract AgentMilestoneRoyaltyVault is BaseTaxVault, ReentrancyGuardUpgradeable {
    using SafeERC20 for IERC20;

    bytes32 public constant TYPE_ID = keccak256("Bowen.AgentMilestoneRoyaltyVault.v1");

    enum RevenueAsset { Unset, Native, ERC20 }
    enum Bucket { Referrer, Creator, Treasury }

    address public creator;
    address public referrer;
    address public communityTreasury;
    uint16 public referrerBps;
    uint16 public creatorBps;
    uint16 public trancheCount;
    uint32 public trancheInterval;
    uint32 public gracePeriod;
    RevenueAsset public revenueAsset;
    bool public creatorRenounced;

    uint256 public startedAt;
    uint256 public creatorDeadline;
    uint256 public totalReceived;
    uint256 public referrerClaimed;
    uint256 public creatorClaimed;
    uint256 public treasuryClaimed;

    event VaultConfigured(
        address indexed creator, address indexed referrer, address indexed treasury,
        uint16 referrerBps, uint16 creatorBps, uint16 tranches, uint32 interval, uint32 grace, uint256 deadline
    );
    event ModeLocked(RevenueAsset indexed mode);
    event RevenueRecorded(address indexed caller, RevenueAsset indexed mode, uint256 received, uint256 lifetime);
    event Claimed(Bucket indexed bucket, address indexed beneficiary, address indexed asset, uint256 amount);
    event CreatorRenounced(address indexed creator, uint256 treasuryUnlock);

    error InvalidQuote();
    error InvalidBeneficiary();
    error RevenueAssetMismatch();
    error ModeUnconfirmed();
    error UnauthorizedClaimant();
    error AlreadyRenounced();
    error NothingToClaim();
    error AssetDeficit(uint256 obligation, uint256 balance);
    error UnexpectedTokenDebit();
    error NativePaymentFailed();

    constructor() {
        _disableInitializers();
    }

    function authorWallet() public pure override returns (address) {
        return 0xB8d14e443d805465D5AB5043BD17796b47560914;
    }

    function _customInit(address[] calldata, bytes calldata initParams) internal override {
        MilestoneTerms.Params memory p = abi.decode(initParams, (MilestoneTerms.Params));
        MilestoneTerms.validate(p);
        if (_taxVaultQuote.code.length == 0) revert InvalidQuote();
        if (p.communityTreasury == address(this) || (p.referrerBps != 0 && p.referrer == address(this))) {
            revert InvalidBeneficiary();
        }

        __ReentrancyGuard_init();
        _setTypeId(TYPE_ID);
        creator = owner();
        referrer = p.referrer;
        communityTreasury = p.communityTreasury;
        referrerBps = p.referrerBps;
        creatorBps = p.creatorBps;
        trancheCount = p.trancheCount;
        trancheInterval = p.trancheInterval;
        gracePeriod = p.gracePeriod;
        startedAt = block.timestamp;
        creatorDeadline = startedAt + uint256(trancheCount) * trancheInterval + gracePeriod;
        emit VaultConfigured(
            creator, referrer, communityTreasury, referrerBps, creatorBps,
            trancheCount, trancheInterval, gracePeriod, creatorDeadline
        );
    }

    receive() external payable override onlyTaxSender nonReentrant {
        _lockMode(RevenueAsset.Native);
        emit Received(msg.sender, msg.value);
        _recordBalance();
    }

    function onERC20TaxReceived(address asset, uint256 nominalAmount) public override nonReentrant {
        super.onERC20TaxReceived(asset, nominalAmount);
        _lockMode(RevenueAsset.ERC20);
        _recordBalance();
    }

    /// @notice Reconcile an outstanding transfer after a trusted receipt has established the asset.
    /// @dev ForwardVault's ERC20 notification is best effort. A later trusted notification also reconciles.
    function sync() external nonReentrant {
        if (revenueAsset == RevenueAsset.Unset) revert ModeUnconfirmed();
        _recordBalance();
    }

    function _lockMode(RevenueAsset expected) private {
        if (revenueAsset == RevenueAsset.Unset) {
            revenueAsset = expected;
            emit ModeLocked(expected);
        } else if (revenueAsset != expected) {
            revert RevenueAssetMismatch();
        }
    }

    function _recordBalance() private {
        uint256 balance = revenueAsset == RevenueAsset.Native
            ? address(this).balance
            : IERC20(_taxVaultQuote).balanceOf(address(this));
        uint256 obligation = outstanding();
        if (balance < obligation) revert AssetDeficit(obligation, balance);
        uint256 received = balance - obligation;
        if (received == 0) return;
        totalReceived += received;
        emit RevenueRecorded(msg.sender, revenueAsset, received, totalReceived);
    }

    function outstanding() public view returns (uint256) {
        return totalReceived - referrerClaimed - creatorClaimed - treasuryClaimed;
    }

    function treasuryBps() public view returns (uint16) {
        return MilestoneTerms.BPS - referrerBps - creatorBps;
    }

    /// @notice Lifetime entitlements, before claims or creator forfeiture.
    /// @dev Two successive proportional splits keep every bucket monotonic across receipts of any size.
    function allocations() public view returns (uint256 referrerTotal, uint256 creatorTotal, uint256 treasuryTotal) {
        referrerTotal = Math.mulDiv(totalReceived, referrerBps, MilestoneTerms.BPS);
        uint256 remainder = totalReceived - referrerTotal;
        if (referrerBps < MilestoneTerms.BPS) {
            creatorTotal = Math.mulDiv(remainder, creatorBps, MilestoneTerms.BPS - referrerBps);
        }
        treasuryTotal = remainder - creatorTotal;
    }

    function claimableReferrer() public view returns (uint256) {
        (uint256 gross,,) = allocations();
        return gross - referrerClaimed;
    }

    function claimableCreator() public view returns (uint256) {
        if (creatorRenounced || block.timestamp >= creatorDeadline) return 0;
        (, uint256 gross,) = allocations();
        uint256 opened = Math.min((block.timestamp - startedAt) / trancheInterval, trancheCount);
        return Math.mulDiv(gross, opened, trancheCount) - creatorClaimed;
    }

    function claimableTreasury() public view returns (uint256) {
        (, uint256 creatorGross, uint256 treasuryGross) = allocations();
        if (block.timestamp >= creatorDeadline) treasuryGross += creatorGross - creatorClaimed;
        return treasuryGross - treasuryClaimed;
    }

    function claimReferrer() external nonReentrant {
        if (msg.sender != referrer) revert UnauthorizedClaimant();
        uint256 amount = claimableReferrer();
        referrerClaimed += amount;
        _pay(Bucket.Referrer, amount);
    }

    function claimCreator() external nonReentrant {
        if (msg.sender != creator) revert UnauthorizedClaimant();
        uint256 amount = claimableCreator();
        creatorClaimed += amount;
        _pay(Bucket.Creator, amount);
    }

    function claimTreasury() external nonReentrant {
        if (msg.sender != communityTreasury) revert UnauthorizedClaimant();
        uint256 amount = claimableTreasury();
        treasuryClaimed += amount;
        _pay(Bucket.Treasury, amount);
    }

    function _pay(Bucket bucket, uint256 amount) private {
        if (amount == 0) revert NothingToClaim();
        address asset;
        if (revenueAsset == RevenueAsset.Native) {
            (bool paid,) = payable(msg.sender).call{value: amount}("");
            if (!paid) revert NativePaymentFailed();
        } else {
            asset = _taxVaultQuote;
            IERC20 token = IERC20(asset);
            uint256 balanceBefore = token.balanceOf(address(this));
            uint256 required = outstanding() + amount;
            if (balanceBefore < required) revert AssetDeficit(required, balanceBefore);
            token.safeTransfer(msg.sender, amount);
            // A recipient-side fee is compatible. Extra debits must never spend another bucket's funds.
            if (token.balanceOf(address(this)) != balanceBefore - amount) revert UnexpectedTokenDebit();
        }
        emit Claimed(bucket, msg.sender, asset, amount);
    }

    function renounceCreator() external nonReentrant {
        if (msg.sender != creator) revert UnauthorizedClaimant();
        if (creatorRenounced) revert AlreadyRenounced();
        _renounceCreator();
    }

    /// @dev Transferring ownership never transfers economic rights. Only the initial creator can waive them.
    function renounceOwnership() public override onlyOwner nonReentrant {
        if (msg.sender == creator && !creatorRenounced) _renounceCreator();
        super.renounceOwnership();
    }

    function _renounceCreator() private {
        creatorRenounced = true;
        creatorDeadline = Math.min(creatorDeadline, block.timestamp + gracePeriod);
        emit CreatorRenounced(creator, creatorDeadline);
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](7);
        p[0] = ParamDescriptor("referrer", "address", 0, true, "Referrer", "", "Required for a positive referrer share.", "", "");
        p[1] = ParamDescriptor("communityTreasury", "address", 0, false, "Community treasury", "", "Permanent reserve and expired-tranche beneficiary.", "", "");
        p[2] = ParamDescriptor("referrerBps", "uint16", 0, false, "Referrer share (bps)", "0", "Share of net receipts, in basis points.", "0", "10000");
        p[3] = ParamDescriptor("creatorBps", "uint16", 0, false, "Creator share (bps)", "6000", "Referrer and creator shares together may total 10000.", "0", "10000");
        p[4] = ParamDescriptor("trancheCount", "uint16", 0, false, "Creator tranches", "4", "Number of equal time cliffs.", "1", "65535");
        p[5] = ParamDescriptor("trancheInterval", "uint32", 0, false, "Cliff interval (seconds)", "604800", "Time from launch to the first cliff and between cliffs.", "1", "4294967295");
        p[6] = ParamDescriptor("gracePeriod", "uint32", 0, false, "Claim grace (seconds)", "2592000", "Claim window after the last cliff, shortened on renunciation.", "1", "4294967295");
        return ModuleEncodeSchema("taxvault", 1, p);
    }
}
