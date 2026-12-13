// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

library AgentGatePolicy {
    struct Params {
        address agentIdRegistry;
        uint32 agentOnlyDuration;
        uint32 cooldownSeconds;
        uint256 maxWalletQuote;
        bool sellEnabled;
    }

    error MissingAgentRegistry(address registry);
    error InvalidTradeParamsLength(uint256 length);

    function decode(bytes calldata rawParams) internal view returns (Params memory p) {
        if (rawParams.length != 5 * 32) revert InvalidTradeParamsLength(rawParams.length);
        p = abi.decode(rawParams, (Params));
        validate(p);
    }

    function validate(Params memory p) internal view {
        if (p.agentOnlyDuration != 0 && p.agentIdRegistry.code.length == 0) {
            revert MissingAgentRegistry(p.agentIdRegistry);
        }
    }
}
