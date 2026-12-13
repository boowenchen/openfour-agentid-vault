// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IOpenFourPresetValidator} from "../openfour/interfaces/IOpenFourPresetValidator.sol";
import {OpenFourTypes} from "../openfour/libraries/OpenFourTypes.sol";

/// @dev Test witness for the public validator callback. The test supplies the
///      expected original creation payload and independently computes its digest.
contract BondingValidatorFixture is IOpenFourPresetValidator {
    uint256 public immutable expectedId;
    bytes32 public expectedHash;

    error BasePayloadMismatch();

    constructor(uint256 id) {
        expectedId = id;
    }

    function expectPayload(bytes32 digest) external {
        expectedHash = digest;
    }

    function validate(uint256 id, OpenFourTypes.TokenInitParams calldata params) external view override {
        if (id != expectedId || keccak256(abi.encode(params)) != expectedHash) revert BasePayloadMismatch();
    }
}
