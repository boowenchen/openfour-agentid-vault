// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice The chain-local identity registry configured for an AgentGate opening.
interface IAgentIdRegistry {
    function handleOf(address wallet) external view returns (string memory);
}
