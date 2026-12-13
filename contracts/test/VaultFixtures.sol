// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {BeaconProxy} from "@openzeppelin/contracts/proxy/beacon/BeaconProxy.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {AgentMilestoneRoyaltyVault} from "../AgentMilestoneRoyaltyVault.sol";

/// @dev Local settlement fixture. The wrapped-native instance uses this runtime at the network's WETH address.
contract VaultQuoteFixture is ERC20 {
    uint16 public transferFeeBps;
    bool public feeOnTop;
    address public unavailableAccount;

    constructor() ERC20("Local quote", "LQ") {}

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function reduceBalance(address account, uint256 amount) external {
        _burn(account, amount);
    }

    function setTransferFeeBps(uint16 bps) external {
        require(bps <= 10_000);
        transferFeeBps = bps;
    }

    function setFeeOnTop(bool enabled) external {
        feeOnTop = enabled;
    }

    function setUnavailableAccount(address account) external {
        unavailableAccount = account;
    }

    function balanceOf(address account) public view override returns (uint256) {
        require(account != unavailableAccount, "balance query unavailable");
        return super.balanceOf(account);
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        uint256 fee = amount * transferFeeBps / 10_000;
        if (fee != 0) _burn(from, fee);
        super._transfer(from, to, feeOnTop ? amount : amount - fee);
    }
}

/// @dev Test instrumentation for OpenZeppelin's existing guard.
contract VaultGuardViewFixture is AgentMilestoneRoyaltyVault {
    function guardEntered() external view returns (bool) {
        return _reentrancyGuardEntered();
    }

    function syncWhileGuarded() external nonReentrant {
        this.sync();
    }
}

contract VaultBeneficiaryFixture {
    bool public accepting;
    bool public observedGuard;
    uint256 public observedUnclaimed;
    uint256 public observedClaimed;

    function setAccepting(bool value) external {
        accepting = value;
    }

    function collect(AgentMilestoneRoyaltyVault vault) external {
        vault.claimReferrer();
    }

    receive() external payable {
        require(accepting, "payment declined");
        VaultGuardViewFixture vault = VaultGuardViewFixture(payable(msg.sender));
        observedGuard = vault.guardEntered();
        observedUnclaimed = vault.claimableReferrer();
        observedClaimed = vault.referrerClaimed();
    }
}
