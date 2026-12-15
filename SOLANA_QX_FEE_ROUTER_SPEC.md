# QX Solana fee router — Devnet design specification

Status: DESIGN ONLY. No program is deployed, audited, or enabled. Do not use with user funds.

## Why this component is required

LazorKit V2 session actions constrain which assets may leave the vault and by how much, and its program allowlist constrains program IDs. The allowlist does not bind a System Program transfer to one destination. Whitelisting System Program for the 0.50% QX fee would therefore let a compromised session key send SOL to arbitrary destinations up to the configured SOL cap.

The QX fee must be collected by a separate on-chain QX router program with a fixed, compiled-in fee recipient, rather than by allowing the session key to issue arbitrary System transfers.

## Proposed transaction shape

The user's Owner-authorized LazorKit Session calls only the QX router program through LazorKit Execute. The router validates the vault signer, approved swap parameters, fee recipient, mints, and the exact Jupiter route, then performs the swap and fee settlement atomically.

1. The session key signs a transaction containing a QX router instruction.
2. LazorKit V2 verifies the session is active, not expired/revoked, and its immutable spending/action policy permits the required assets/program.
3. LazorKit invokes the QX router with the vault PDA signer privilege.
4. QX router validates all accounts and the approved Jupiter program ID; it does not accept an arbitrary fee destination or arbitrary program ID.
5. QX router prepares the vault-owned token accounts and native-SOL/wSOL path itself (or uses separately audited, constrained helpers).
6. QX router invokes only the supported Jupiter swap instruction.
7. QX router measures the actual input/output deltas and transfers exactly 50 bps of the agreed fee base to the fixed QX fee wallet.
8. The transaction is atomic: swap and fee either both finalize or both revert.

## Fee calculation rules

- SOL-input BUY: fee = floor(actual SOL input debited for the swap × 50 / 10,000), charged from the vault's SOL input as part of the same atomic route.
- SOL-output SELL: fee = floor(actual native SOL output received from the swap × 50 / 10,000), transferred after swap settlement in the same transaction.
- Token-to-token routes do not silently invent a SOL conversion basis. They must either be excluded from the initial release or have a separately approved, deterministic fee denomination and valuation method.
- The fixed recipient is the QX Solana fee wallet configured in audited program state or immutable program configuration. It must match the owner-confirmed public address before deployment.
- No client-provided destination may override the recipient.
- Fee rounding, minimum fee, rent, network fees, and any protocol fee must be disclosed before the owner funds the vault.

## Required instruction/account validation

- Fixed LazorKit V2 program ID and QX router program ID.
- Fixed Jupiter V2 program ID and explicitly supported instruction discriminator/version.
- Vault PDA is the signer and token-account authority; reject any other source owner.
- Validate input/output mint accounts and token program IDs (SPL Token / Token-2022 only where explicitly implemented).
- Validate source and destination token accounts are the canonical vault ATAs or tightly derived temporary accounts.
- Validate exact account metas, signer/writable flags, and all remaining accounts. Reject unknown accounts and unsupported route programs.
- No arbitrary System transfer instruction, arbitrary recipient, Token Approve, SetAuthority, CloseAccount to a third party, delegate creation, or arbitrary CPI.
- Create only the canonical vault ATA(s) required for the declared mints, with disclosed rent payer and exact derived addresses.
- For native SOL, use a tightly scoped temporary wSOL account: wrap/sync before a SOL-input swap and close/unwrap after a SOL-output swap. Verify the lamport and token deltas.
- The router must not accept a generic list of arbitrary instructions from the session signer. It constructs the exact CPI sequence from validated parameters.
- Enforce maximum input, minimum output, slippage, route expiry/slot bound, and replay protection.
- No hidden authority transfer or persistent delegate/close authority.

## Devnet test matrix — required before integration

1. Valid SOL-to-token swap: output ATA created by the disclosed payer; wSOL lifecycle correct; exact 50-bps fee receipt.
2. Valid token-to-SOL swap: native SOL received; exact 50-bps fee receipt.
3. Missing output ATA: canonical ATA creation succeeds, noncanonical destination rejected.
4. Wrong fee recipient, wrong fee mint, wrong QX program, wrong Jupiter program: reject before CPI.
5. Altered Jupiter discriminator, route accounts, token program, source owner, or vault PDA: reject.
6. Attempt direct System transfer to attacker: reject.
7. Attempt Token Approve, SetAuthority, CloseAccount to attacker, delegate, or authority change: reject.
8. Attempt unapproved CPI/route program, malicious remaining accounts, or writable-account substitution: reject.
9. Input/output below, at, and above caps; slippage breach; expired route; replayed request: reject or settle according to exact policy.
10. Transaction simulation and finalized Devnet transaction prove all expected account deltas and fee recipient balance increase.
11. Revoke/expire session and prove subsequent execution fails.
12. Withdraw/recover SOL and every supported token using Owner authority after session revocation.

## Audit and release gates

- Pin LazorKit SDK and program source commit; verify the deployed Devnet executable and program ID.
- Implement QX router in a separate program crate with deterministic instruction parsing and adversarial unit/integration tests.
- Independent security review of the QX router and its CPI boundary; no production use based only on unit tests.
- Verify exact QX fee recipient and fee math on Devnet with explorer/RPC proof.
- LazorKit V2 external audit and Mainnet deployment must be complete, and the deployed binary must match the audited source.
- Owner signs wallet creation, exact deposit amount, and session creation separately. The user chooses the amount; no automatic transfer.
- Mainnet controlled test must prove finalized swap, vault accounting, owner recovery, and exact QX fee receipt before any live gate opens.

## Explicit non-goals

- No owner private key or seed phrase on the server.
- No direct System Program whitelist for the session.
- No generic unrestricted session.
- No daily-loss limit.
- No user fund movement or production deployment during this design phase.

## Implementation progress — 2026-12-16

The Rust program now contains a **Devnet-only prototype implementation**, not a release-ready router:

- Accepts only Jupiter V2 `route_v2` with one `RaydiumV2` leg (enum variant 105), 10,000 bps, classic SPL Token, and SOL↔one SPL token.
- Rejects split/multi-hop routes, unsupported swap enum values, shared-account routes, Token-2022, token↔token, nonzero Jupiter platform/positive-slippage fees, extra signers, and unexpected account privileges.
- Derives the LazorKit V2 wallet/vault PDAs from the pinned Devnet program ID and owner seed; requires the vault signer to be forwarded by LazorKit Execute.
- Creates only canonical vault ATAs with idempotent ATA instructions, wraps SOL with System transfer + SyncNative, and closes the temporary wSOL ATA to unwrap.
- Charges SOL-input fee from gross input before wrapping (net amount is swapped); for SOL-output routes, measures wSOL output delta, unwraps, then charges 50 bps of the measured output.
- Sends fees only to the compiled-in QX fee wallet and verifies exact recipient lamport delta.
- Adds a per-vault nonce PDA to reject reused/stale swap requests; the vault pays one-time state rent.
- Validates exact input debit, net minimum output, route expiry, route hash, fixed program IDs, token-account ownership/state, and delegate/close-authority absence.

The current program ID is still the System Program placeholder and is explicitly **not deployable**. The program is pinned to the commercial LazorKit V2 Devnet ID and must be built/deployed under a new QX Devnet program keypair after CI passes. The router SBF build now passes and is retained as a prototype artifact in Actions run `49656551695`; the System Program placeholder ID makes that artifact non-deployable. The router has not passed Devnet CPI, Devnet fee settlement, or independent audit. The per-vault nonce and ATA rent also require explicit inclusion in the LazorKit session's bounded SOL policy. This prototype must not be used with real funds.

The QX instruction does not serialize or expose LazorKit's `userSeed`. It accepts the LazorKit wallet account and verifies the derived vault PDA plus the forwarded vault signer; this avoids putting the wallet-derivation seed into the transaction instruction data.

### External LazorKit release gate

The pinned commercial source commit builds reproducibly to the vendor's published Devnet release hash `d95e5c2b929168dc3165a83896d3097129092dc8aa68290c3ffc3afd4be9bfff` (152,864 bytes). The live Devnet ProgramData executable is different: 160,560 bytes, SHA-256 `0c6a178c562c13ea884b06d539d058749f292886b27e12efa55c418764621d6d`, ProgramData `4h931GQuq1kPGrmQrYqgv2qidoUJDLKaCP5YzkEm1qwz`, upgrade authority `hij78MKbJSSs15qvkHWTDCtnmba2c1W4r1V22g5sD8w`. The vendor must reconcile the deployed binary with the published source release.

The commercial V2 Mainnet program ID `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8` is not deployed on Mainnet at the latest read-only check. Mainnet release remains a LazorKit vendor dependency.
