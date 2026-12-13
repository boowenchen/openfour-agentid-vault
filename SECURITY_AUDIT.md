# Security audit

**Local integration passed.** The review found no unresolved critical or high contract issue within the scope below. This is the implementation team's defensive review for the OpenFour × GoPlus proposal. Independent platform review and developer-owned fork acceptance are separate milestones.

## Scope

The review covers `AgentMilestoneRoyaltyVault`, `AgentGateCooldownTradeModule`, `AgentGateCustomDataModule`, `AgentGatePresetValidator`, their parameter libraries, the manifest and its unsigned preparation tool. It also checks the public ForwardVault boundary, the author wallet and the ABI of every replaced slot against the pinned OpenFour revision. Closed protocol components are treated as external dependencies. [Build evidence](BUILD_REPORT.md) · [Source revision](https://github.com/four-meme-community/openfour-docs/tree/079a45e9c3358c9f357c84f336c7d915c9f0e9fc)

## Invariants

1. **Conservation.** The author receives the wrapper's 600 bps, rounded down per receipt. For lifetime net receipts `N`, the clone assigns `R = floor(N × referrerBps / 10000)`. Set `L = N − R` and `C = floor(L × creatorBps / (10000 − referrerBps))`, with `C = 0` for a 100% referrer. Treasury gets `T = L − C`. Every term is monotone in `N`. `R + C + T = N`, including zero-weight buckets and dust. `outstanding()` equals `N` less withdrawals from all three buckets.
2. **Asset backing.** A trusted notification selects a single settlement mode. An ERC-20 callback must name the configured quote. The increase in actual balance above unpaid liabilities determines the new revenue. Repeating a callback with the same balance adds zero. An outgoing ERC-20 transfer must debit the vault by exactly the claimed amount.
3. **Claims.** Each payout goes to its caller after the contract matches the caller to the immutable beneficiary for that bucket. The contract records the debit and holds its reentrancy lock during payment. A failed transfer rolls the debit back. Overlapping beneficiary addresses still have independent bucket balances.
4. **Schedule.** Before expiry, creator credit equals the vested fraction of lifetime creator allocation less paid creator claims. At expiry the eligible amount for treasury gains exactly `C − creatorClaimed`. Renunciation immediately closes creator claims and can only shorten the deadline. Later deposits follow the same launch schedule.
5. **Trade state.** An early trade requires a nonempty handle from the pinned registry. The end of the window is inclusive for public entry. The cooldown uses the chain timestamp of a successful nonzero fill. Only Core may record that fill for the bound token. Only buys increase lifetime pre-fee quote expenditure. The cap comparison subtracts from remaining room before comparing an order.
6. **Tax continuity.** Allowed trades use the bound TaxToken's directional tax rate and make it the fee recipient. Validation requires a positive founder weight, weights totaling 100, the official wrapper type, the intended template, valid tranche terms and a wallet cap compatible with the raise. The original Bonding Tax V1 validator still enforces the inherited creation fields.

## Threat model

| Boundary | Trusted input or assumption | Protection |
| --- | --- | --- |
| OpenFour → clones | A developer-owned or platform-reviewed deployment initializes proxies atomically. Core supplies the executed quote and trader. | Disabled implementation initializers, one-shot clone initialization, bound token and Core-only writes. |
| Identity registry → trade decision | The configured registry defines the meaning of a handle. On Robinhood the operator supplies a compatible registry. | The validator pins the registry. Bounded static reads check ABI response shape. An unavailable registry denies early trades with a typed error. The public window works independently of it. |
| Quote asset → balances | TaxToken supplies the declared quote. Standard ERC-20s and ordinary recipient-side transfer fees are supported. | `SafeERC20`, balance-delta crediting, a solvency check and exact per-claim debit. A negative rebase or sender surcharge prevents a payout from consuming another beneficiary's funds. |
| Beneficiary → payout | Recipient contracts may decline native currency. | Independent pull claims and atomic rollback preserve the other payouts. Address selection at creation determines each recipient's ability to claim. |
| Builder tooling → fork | The operator provides its owned fork record and the expected owner. | The proposal uses one block snapshot, verifies linked addresses and fee settings, rejects ID or module collisions, and issues only static reads. |

## Findings and fixes

| Review finding | Implemented control | Regression evidence |
| --- | --- | --- |
| Replacing the trade slot can disconnect the founder revenue stream. | Preserve the public tax-bonding fee tier on both sides and reuse the tax implementation ID. | The integrated test pays the returned fee to the bound token, dispatches through the official wrapper and verifies all four final balances. |
| Per-receipt truncation can redirect an otherwise valid share across many tiny payments. | Calculate exact lifetime entitlements, assign each remaining basic unit once and keep zero-weight buckets at zero. | Single versus fragmented receipts, below-17 dust, first positive royalty, zero and full-weight beneficiaries. |
| A nominal ERC-20 callback can exceed the actual deposit or be delivered twice. | Reconcile the actual balance against outstanding liabilities. Continued settlement and `sync()` can reconcile a missed callback. | Fee-on-transfer on both legs, repeated notifications, missed callbacks, balance deficit and sender-side fee rollback. |
| A receiver can decline payment or call into the vault while it is paying. | Pull payments apply effects first and guard the settlement and claim entry points. | A normal receiver observes its credit consumed and the guard active. A guarded accounting call is rejected, and declined payments leave the original credit intact. |
| Ownership transfer or deadline changes could alter economic beneficiaries. | Fix the creator and treasury at initialization. Ordinary Ownable transfers affect only ownership. Renunciation by the initial creator can only shorten its claim window. | Unauthorized claims, transfer and renunciation, exact cliff and deadline timestamps, receipts after expiry. |
| An unavailable identity or wallet-history dependency can make quote evaluation revert. | Validate bounded return data and encode typed denials. OpenFour can surface these through `TradeResult.revertData`. | Empty handles, unavailable or incompatible directories, missing custom data, invalid tax ABI, cap boundaries and registry-independent public opening. |
| A generic startup registration can reuse a plain token, overwrite a preset, or omit usable fee settings. | Read the owned fork's tax preset and verify its actual `token.tax` implementation, module keys, fee ceiling and available preset ID. | Encoded read-response tests cover a wrong owner, mismatched implementations, ID collisions, pagination and fee headroom. |
| The initial development lock included high-severity npm advisories. | Apply compatible Hardhat 2 and Ethers plugin updates, pin fixed transitive versions and rerun both EVM profiles under the locked compiler. | Full dependency audit reports zero critical and zero high entries. The production dependency audit reports zero entries. |

## Operational limits

- The official wrapper's ERC-20 notification is best effort. If the first callback fails, the transferred quote remains at the clone and awaits another successful trusted notification to establish its mode. Later missed receipts in an established mode can be reconciled by any caller using `sync()`. Tokens transferred in an unrelated asset are outside the claim ledger.
- A public chain address represents a wallet. The contract enforces a wallet cap and cooldown during bonding. It makes no unique-person assumption. The treasury controls how it spends funds after a claim. Milestones in this version are time cliffs enforced on-chain.
- Original OpenFour Core settlement, institutional ownership, registry upgrades and live chain deployment remain trust boundaries. A fork owner must verify the generated proposal against current state at signing time. The platform determines any listing or award.
- The build-time audit reports 3 moderate and 17 low npm entries. The moderate entries affect development-time file globbing and its dependents. The scoped production scan covers the two OpenZeppelin packages. [Reproduction commands and tool versions](BUILD_REPORT.md)

## Verdict

The four deployable contracts passed local checks on both supported test-chain profiles. The most important integration assertion settled 10,000 units of actual ERC-20 tax into 600 for the author, 1,880 for the referrer, 4,700 for the creator and 2,820 for treasury, with zero outstanding after all eligible claims. A separate native integration measured the author's wrapped-native balance and each beneficiary's native balance. The package is ready for developer-owned fork validation and independent review.
