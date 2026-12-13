# OpenFour AgentID Milestone & Royalty Vault

A launch can give Agent ID holders the first hour, open to the public automatically, and distribute founder tax without asking anyone to custody the proceeds. The token creator earns a share over time. A referrer and a community treasury can collect their shares from the first receipt.

## Boost Partner proposal

This mechanism addresses the OpenFour × GoPlus $500,000 launch-mechanism program's priorities for royalty distribution and Binance Agent ID integration. OpenFour describes a security review, a $2,000 payment at go-live and a fee share of up to 50% for selected mechanisms. The template author royalty below is a separate, contract-defined payment on founder tax. This package contains a local implementation and verification record. [Program announcement](https://x.com/OpenFour_dev/status/2114977125715554408) · [Build report](BUILD_REPORT.md)

## Architecture

```mermaid
flowchart LR
    Trader --> Core[OpenFour Core]
    Core -->|evaluate| Gate[AgentGate trade module]
    Gate -->|early window| ID[Agent ID registry]
    Gate -->|wallet history| Data[CustomData]
    Core -->|completed trade| Data
    Gate -->|tax tier payable to TaxToken| Core
    Core -->|fee settlement| Token[Bonding Tax V1 TaxToken]
    Token -->|founder tax| Wrapper[Official ForwardVault]
    Wrapper -->|6% rounded down| Author[bowen.ai]
    Wrapper -->|remainder| Vault[Milestone vault clone]
    Vault -->|immediate claim| Ref[Referrer]
    Vault -->|time cliffs| Creator[Initial creator]
    Vault -->|reserve and expired creator share| Treasury[Community treasury]
```

The preset reuses Bonding Tax V1's token implementation, token module, bonding vault, curve and migration module. The two new slots are `module.trade.agent_gate_cooldown` and `module.data.agent_gate`. The milestone vault occupies the TaxToken **founder payout** route. Creation goes through `AgentGatePresetValidator`, which checks the new configuration and forwards the inherited fields to the original Bonding Tax V1 validator. [Preset manifest](presets/agentid-milestone-launch.json)

## From a tax receipt to a claim

The wrapper computes `floor(receipt × 600 / 10000)` on each founder-tax receipt. Native royalty is paid in wrapped native currency. With an ERC-20 quote the author receives that token. The wrapper's `clonedVault()` exposes the instance, and `authorWallet()` on **that clone** returns the fixed builder wallet.

| Beneficiary | Gross receipt of 10,000 base units | When funds can be claimed |
| --- | ---: | --- |
| `bowen.ai` template author | 600 | The official wrapper transfers it on receipt |
| Referrer | 1,880 | Immediately using `claimReferrer()` |
| Initial token creator | 4,700 | In four time tranches using `claimCreator()` |
| Community treasury | 2,820 | Immediately using `claimTreasury()` |

The example uses the manifest's 20% referrer and 50% creator shares of the 9,400 received by the clone. The treasury receives the remaining 30%. The reserve is available for a community-directed buyback. Any execution of a buyback is a separate treasury decision.

- **Cliffs and expiry.** The first tranche opens one interval after clone initialization. At cliff `k`, the creator has vested `floor(lifetime creator allocation × k / trancheCount)`. Later deposits follow the same launch clock. At the exact final cliff plus `gracePeriod`, all unpaid creator credit and future creator allocations pass to the treasury.
- **Renunciation.** `renounceCreator()` stops the initial creator's claims immediately. The treasury can collect the unpaid share at the earlier of the original deadline and renunciation plus grace. The initial creator's `renounceOwnership()` has the same economic effect. Transferring Ownable ownership leaves the beneficiary addresses fixed.
- **Small receipts.** An official wrapper receipt below 17 base units produces zero author royalty. The clone computes entitlements on lifetime net receipts. Each base unit belongs to one bucket, even across many small payments or repeated claims. The audit gives the rounding formula.
- **Assets and recovery.** A trusted receipt locks the clone to native or its configured ERC-20 quote. ERC-20 credits use balance increases and payouts check the actual debit. After a mode is established, anyone can `sync()` a missed callback or an unaccounted deposit in that asset. If the very first ERC-20 callback fails, the next successful trusted callback reconciles the balance.

Read `allocations()` for gross lifetime entitlements, `claimableReferrer()`, `claimableCreator()` and `claimableTreasury()` for current withdrawable amounts, and `outstanding()` for total unpaid credit. `RevenueRecorded`, `Claimed` and `CreatorRenounced` identify receipts, beneficiaries, amounts and deadline changes. [Vault contract](contracts/AgentMilestoneRoyaltyVault.sol) · [Defensive review](SECURITY_AUDIT.md)

## Trading rules

| Manifest setting | Example | Effect |
| --- | --- | --- |
| `agentOnlyDuration` | 3,600 s | During this interval both buys and enabled sells require a nonempty `handleOf(trader)`. Zero opens immediately. |
| `cooldownSeconds` | 30 s | Each completed buy or sell starts the wallet's cooldown on both sides. The exact end timestamp is eligible. |
| `maxWalletQuote` | 1 quote unit | Lifetime sum of the wallet's executed buy `curveQuote`, before fees. Sales leave its purchased total intact. Zero disables the cap. |
| `sellEnabled` | `true` | Controls bonding-market sells. The registry's handle check ends at `agentOnlyUntil` for all wallets. |

OpenFour Core supplies the trader identity. The data hook ignores zero fills and records only Core-confirmed executions. Failed evaluations return `allowed = false` with ABI-encoded custom errors such as `AgentIdRequired`, `WalletCooldownActive`, `WalletBuyCapExceeded` and `SellNotEnabled`. Allowed trades return the bound TaxToken's buy or sell rate as a fee tier payable to that token. Public trading includes both EOAs and contract wallets. These gates apply during bonding. External DEX trading follows the migrated token and pool rules. [Trade module](contracts/AgentGateCooldownTradeModule.sol) · [Data module](contracts/AgentGateCustomDataModule.sol)

## Chain references

| Component | BNB Smart Chain · 56 | Robinhood Chain · 4663 |
| --- | --- | --- |
| Official ForwardVault implementation | `0xD3917AA849ec5122a4C0D48e054fa3B5514C47e4` | `0x65B41F0A5EB7d4e1847066352f46808FF6a49D3C` |
| Wrapped native | `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |
| Agent ID registry | `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` | Supply a verified local registry with the same ABI or choose a public-only launch. |
| Template author wallet | `0xB8d14e443d805465D5AB5043BD17796b47560914` | `0xB8d14e443d805465D5AB5043BD17796b47560914` |

The BSC registry's verified `HandleRegistry.sol` declares `mapping(address => string) public handleOf`. An unregistered address returns the empty string. The validator pins the chosen registry per deployment. A zero trusted registry supports public-only launches. The addresses above identify protocol components and the beneficiary. [OpenFour ForwardVault addresses and mechanism](https://github.com/four-meme-community/openfour-docs/blob/079a45e9c3358c9f357c84f336c7d915c9f0e9fc/docs/mechanisms/unverified-royalty.md) · [Verified BSC registry ABI](https://sourcify.dev/server/v2/contract/56/0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F?fields=abi,proxyResolution)

## Build and verify

Use Node.js 24 and npm from the project root. The default network is an in-memory BSC test profile. The second run exercises the published Robinhood testnet wrapped-native address on a separate in-memory EVM.

```powershell
npm.cmd ci
npx.cmd hardhat compile
npx.cmd hardhat test
$env:OPENFOUR_LOCAL_CHAIN_ID = '46630'
npx.cmd hardhat test --no-compile
Remove-Item Env:OPENFOUR_LOCAL_CHAIN_ID
```

The compiler is locked to solc-js 0.8.24, optimizer 200 runs, `viaIR: true`. The copied ForwardVault code resolves both testnet addresses by chain ID. The tests place a local wrapped-native ERC-20 fixture at the selected address and use the official wrapper behind an OpenZeppelin BeaconProxy to create the real EIP-1167 clone.

## Deploy on a developer-owned test fork

1. Start with your own OpenFour `fork-deployment.json` or `fork.json` containing `presets.bondingTaxV1`. Use chain ID **97** or **46630** with deployed protocol dependencies and wrapped native. Confirm the fork deployer controls its Registry and `Core.signer()`. OpenFour documents how to provision the BSC test fork. [Official fork toolkit](https://github.com/four-meme-community/openfour-docs/tree/079a45e9c3358c9f357c84f336c7d915c9f0e9fc/developer/fork-deploy)
2. Compile this package. With the fork developer's deployment wallet, deploy `AgentMilestoneRoyaltyVault`, `AgentGateCooldownTradeModule` and `AgentGateCustomDataModule` using the creation bytecode under `artifacts/contracts/`. Each takes zero constructor arguments. The protocol initializes per-token instances atomically.
3. Create a local `inputs.json` containing `expectedOwner`, `vaultTemplate` and `agentIdRegistry`. The last field is a trusted address on the **test fork**. Use the zero address and set `create.trade.agentOnlyDuration` to `0` for public-only mode. Print the validator constructor arguments from the fork snapshot.

   ```powershell
   node scripts/prepare-preset.js --rpc http://127.0.0.1:8545 --fork fork.json --inputs inputs.json --bindings
   ```

4. Deploy `AgentGatePresetValidator` using the returned `validatorArgs` in order. Add `validator`, `tradeModule`, `customDataModule`, an unused `presetId`, the `referrer` and `communityTreasury` addresses to `inputs.json`. `quoteAsset` defaults to the fork's wrapped native. Override economic settings under `create.trade`, `create.royalty` and `create.token` as needed. Explicit `maxWalletQuote` is in the quote's smallest units. The manifest's default scales to the quote's reported decimals.
5. Generate the full **unsigned** proposal. The command pins all reads to one block, checks ownership and existing module keys, uses the original **Bonding Tax V1** token implementation, checks effective fee limits, and calls `validate` on the exact proposed creation payload.

   ```powershell
   node scripts/prepare-preset.js --rpc http://127.0.0.1:8545 --fork fork.json --inputs inputs.json
   ```

6. On that same owned fork, verify the proposal against current state before signing its `actions` in order. Use the returned `initParams` with the official create-argument codec and the fork's authorized Core signer. After `TokenCreated`, check `founder()`, `clonedVault()` and the clone's `authorWallet()`. Exercise buy, sell if enabled, founder-tax dispatch and migration with the fork Workbench. Preserve the Registry address and transaction receipts for the platform review. [OpenFour lifecycle](https://github.com/four-meme-community/openfour-docs/blob/079a45e9c3358c9f357c84f336c7d915c9f0e9fc/developer/skills/openfour-developer/lifecycle.md)

The startup-style manifest declares all slots. The included preparation command resolves the tax preset's implementation instead of the generic starter's default `bondingV1` token implementation. It uses read-only RPC and emits calldata to stdout. [Preparation tool](scripts/prepare-preset.js) · [Preset validator](contracts/AgentGatePresetValidator.sol)

### Use the template independently

On a compatible OpenFour TaxToken create form, choose **Unverified Royalty** and supply a deployed template. The form reads its seven-field `moduleEncodeSchema()`. For programmatic creation, set the outer type ID to `keccak256("SafuSkill.ForwardVault.v1")` and encode the template and its arguments as one dynamic tuple.

```js
const inner = coder.encode(
  ["(address,address,uint16,uint16,uint16,uint32,uint32)"],
  [[referrer, communityTreasury, referrerBps, creatorBps, trancheCount, trancheInterval, gracePeriod]],
);
const taxVaultInitParams = coder.encode(["(address,bytes)"], [[template, inner]]);
```

The template works with the empty `roles` supplied by ForwardVault. The creator beneficiary is the initial `owner` OpenFour passes to the clone. The original Treasury and referrer addresses must be able to call their respective claim functions and accept the settlement asset.

## Source and licensing

The ten public OpenFour Solidity files under `contracts/openfour/` are byte-for-byte copies of commit `079a45e9c3358c9f357c84f336c7d915c9f0e9fc`. They retain their MIT SPDX notices. The base contract, interfaces, type definitions and official test wrapper come from that revision. The package pins both OpenZeppelin packages at 4.9.6. The original additions are MIT-licensed. [OpenFour source](https://github.com/four-meme-community/openfour-docs/tree/079a45e9c3358c9f357c84f336c7d915c9f0e9fc/contracts) · [License](LICENSE)
