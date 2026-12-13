// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {BeaconProxy} from "@openzeppelin/contracts/proxy/beacon/BeaconProxy.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAgentIdRegistry} from "../interfaces/IAgentIdRegistry.sol";
import {ITaxVault} from "../openfour/taxvault/ITaxVault.sol";

/// @dev One atomic instance for the official modules' BeaconProxy lifecycle.
contract GateModuleProxyFixture is BeaconProxy {
    constructor(address implementation, bytes memory init)
        BeaconProxy(address(new UpgradeableBeacon(implementation)), init) {}
}

/// @dev Public surface of a bound tax token used by the module and settlement fixtures.
contract GateTokenFixture {
    using SafeERC20 for IERC20;

    address public customData;
    uint256 public buyFeeRate;
    uint256 public sellFeeRate;

    function setCustomData(address data) external {
        customData = data;
    }

    function setRates(uint256 buyBps, uint256 sellBps) external {
        buyFeeRate = buyBps;
        sellFeeRate = sellBps;
    }

    function dispatchQuote(address quote, address founder, uint256 amount) external {
        IERC20(quote).safeTransfer(founder, amount);
        ITaxVault(founder).onERC20TaxReceived(quote, amount);
    }
}

contract GateHandleRegistryFixture is IAgentIdRegistry {
    mapping(address => string) public override handleOf;

    function setHandle(address trader, string calldata handle) external {
        handleOf[trader] = handle;
    }
}

/// @dev A directory with a different return ABI, for compatibility checks.
contract GateFixedHandleFixture {
    function handleOf(address) external pure returns (bytes32) {
        return "fixed";
    }
}
