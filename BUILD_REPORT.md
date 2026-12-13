# Build and verification report

**2026-12-13 · Windows · Asia/Taipei**

All 46 tests passed on each of two isolated Hardhat EVMs. The complete compiler output reported 44 Solidity source files, zero warnings and zero errors. The local acceptance boundary includes the official OpenFour ForwardVault and its actual EIP-1167 clone.

## Build identity

| Item | Verified value |
| --- | --- |
| Node.js / npm / Hardhat | 24.22.1 / 11.19.1 / 2.30.0 |
| Compiler | `0.8.24+commit.e11b9ed9.Emscripten.clang`, from the locked local `solc` package |
| Compiler settings | Optimizer enabled, 200 runs, `viaIR: true`, EVM target `paris` |
| OpenZeppelin | `contracts` and `contracts-upgradeable` 4.9.6 |
| Official source revision | `079a45e9c3358c9f357c84f336c7d915c9f0e9fc` |
| Lockfile SHA-256 | `f762c8d63766d813c78bb46329a8912c4c31271c22cfe541ba9131f15489816e` |
| Official `ForwardVault.sol` SHA-256 | `67eaf888480f1120b4c4f7d6f14efa94eee09fa597d07b2d892269fc109c5873` |

The supplied clone's `AGENTS.md`, two mechanism guides, tax vault base and wrapper, startup compiler config, trade example, custom-data example and preset validator were checked before implementation. All ten vendored files were then compared against their exact Git blobs at the reference revision. The package uses the public ABI for the protocol's external components. [OpenFour reference](https://github.com/four-meme-community/openfour-docs/tree/079a45e9c3358c9f357c84f336c7d915c9f0e9fc)

## Verification results

| Action | Result |
| --- | --- |
| `npm.cmd install` and independent `npm.cmd ci` | Both completed successfully. The clean install resolved the same lockfile. |
| `npx.cmd hardhat compile` and full `--force` rebuild | Successful. Build metadata independently confirms the compiler and settings above, with an empty diagnostic list. |
| `npx.cmd hardhat test` | Local chain ID 97. **46 passed**, exit 0. |
| `npx.cmd hardhat test --no-compile` with `OPENFOUR_LOCAL_CHAIN_ID=46630` | Local chain ID 46630. **46 passed**, exit 0. |
| Chain safeguards | Config rejected IDs 56 and 4663. The test runner rejected an external network before executing tests. The proposal helper rejected unsupported IDs before registry reads. |
| `node scripts/prepare-preset.js --help` | Lists the owned-fork, binding and full proposal inputs. The helper emits unsigned JSON. |
| `npm.cmd audit --omit=dev` | 0 advisories. The full development dependency audit returned 0 critical, 0 high, 3 moderate and 17 low. |

The compiler's runtime sizes and hashes below come from the final Hardhat artifacts. A forced rebuild after `npm ci` reproduced all four hashes, and both profiles again passed all 46 tests. Each hash is Keccak-256 of compiler creation bytecode **before** constructor arguments. The validator's deployed runtime also contains its per-fork immutable bindings.

| Contract | Runtime bytes | Creation bytecode Keccak-256 |
| --- | ---: | --- |
| `AgentMilestoneRoyaltyVault` | 11,140 | `0xa8e0f10b0d58797d2fc7780562663fab57d6700d559074721926e7583d0eff56` |
| `AgentGateCooldownTradeModule` | 7,570 | `0xeb278aef9ab3f7ba41ba2266c61be741e8f3ed40a8fdc535d3c5b37ee36d104e` |
| `AgentGateCustomDataModule` | 3,071 | `0x930f84e924b707c82b2661302213cdbe45bc07dd8531f8a9feefbcd3e43e6fb9` |
| `AgentGatePresetValidator` | 3,976 | `0xc2f3764f3bac3a09993f56b3e88650fc90f12c2ea0e5b79df32f72624a33ba2c` |

## Functional evidence

| Test group | Per environment | What was exercised |
| --- | ---: | --- |
| [Vault](test/AgentMilestoneRoyaltyVault.test.js) | 16 | Official wrapper behind a BeaconProxy, clone runtime identity, both payment modes, wrapped royalty, fee-on-transfer receipts, dust, expiry, failed and unauthorized claims, initializer locks and reentrancy. |
| [Trade and data](test/AgentGateModules.test.js) | 13 | Both trade directions, exact encoded rejection data, public opening, wallet cooldown and quote cap, tax fee tiers, typed dependency failures, bindings and Core-only writes. |
| [Preset and integrated settlement](test/support/preset-acceptance.js) | 6 | Base-validator delegation, constructor bindings, tax configuration, nested tuple errors, time-cliff invariants and a complete local ERC-20 fee-to-claim path. This group runs through the `AgentGateModules.test.js` entry point. |
| [Manifest and preparation](test/PresetPackaging.test.js) | 11 | Real ABI encoding of read responses and proposals, owner checks, preservation of the original tax implementation, unused preset IDs, effective fees and quote precision. |

Starting from a pre-fee quote of 1,000,000 base units and a 100 bps buy tax, the integration test moved 10,000 actual ERC-20 units through a local bound-token fixture and the official wrapper. The author received 600. The referrer, creator and treasury received 1,880, 4,700 and 2,820. The wrapper, bound token and clone ended at zero after claims. The native path independently measured the wrapped author royalty and native beneficiary balances.

The 16-unit wrapper receipt paid zero royalty, and a 17-unit receipt paid one unit. A separate integer cross-check examined 82 permitted share pairs over lifetime receipts from 0 through 10,000, totaling 820,082 cases. All preserved the total, monotonic entitlements and zero-weight buckets. This cross-check is additional to the 46 EVM and packaging tests.

## Scope of the evidence

The suite uses in-memory chain IDs 97 and 46630 with local quote tokens, Agent ID mappings, Core-authorized test callers and a validator callback witness. The wrapper body and clone creation use the pinned official code. Sourcify's deployed BSC registry match confirms that `handleOf` is a public address-to-string mapping. Robinhood's identity provider remains a deployment input. [BSC registry record](https://sourcify.dev/server/v2/contract/56/0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F?fields=abi,proxyResolution)

The supplied checkout contained the public reference source. A developer-owned `fork.json` and live transaction receipts were unavailable for this run. Public testnet registration, signed Core creation, live trading and migration, independent review and program submission are pending. The deployment guide identifies the fork inputs and the evidence for each of those steps. [Deployment guide](README.md#deploy-on-a-developer-owned-test-fork) · [Security audit](SECURITY_AUDIT.md)
