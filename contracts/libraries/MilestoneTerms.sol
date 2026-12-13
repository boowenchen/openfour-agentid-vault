// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice The create-time agreement shared by the template and its preset validator.
library MilestoneTerms {
    uint16 internal constant BPS = 10_000;

    struct Params {
        address referrer;
        address communityTreasury;
        uint16 referrerBps;
        uint16 creatorBps;
        uint16 trancheCount;
        uint32 trancheInterval;
        uint32 gracePeriod;
    }

    error InvalidReferrer();
    error InvalidTreasury();
    error InvalidSplit();
    error InvalidSchedule();

    function validate(Params memory p) internal pure {
        if (p.communityTreasury == address(0)) revert InvalidTreasury();
        if (p.referrerBps != 0 && p.referrer == address(0)) revert InvalidReferrer();
        if (uint256(p.referrerBps) + p.creatorBps > BPS) revert InvalidSplit();
        if (p.trancheCount == 0 || p.trancheInterval == 0 || p.gracePeriod == 0) revert InvalidSchedule();
    }
}
