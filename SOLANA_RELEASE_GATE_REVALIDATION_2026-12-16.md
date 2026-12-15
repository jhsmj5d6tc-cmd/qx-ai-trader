# Solana release-gate revalidation — 2026-12-16

Status: BLOCKED for live funds. The exact commercial LazorKit V2 Devnet target is now identified from the vendor's current source and SDK README. Mainnet V2 is explicitly not deployed. Jupiter CPI still requires a captured, pinned /build instruction compatibility proof.

## LazorKit V2 — corrected target selection

Primary source of truth for the QX commercial integration:
- Repository: https://github.com/lazor-kit/lazorkit-protocol
- Reviewed current main commit: `78c85f397beaccdb0b2f0d3441972ca499b4722d`
- Exact SDK package at that commit: `@lazorkit/sdk-legacy@1.4.0`
- SDK README states 1.x is Protocol V2 and works on Devnet staging; 0.3.x is Protocol V1 for current Mainnet. V1 and V2 are not wire-compatible.
- Commercial V2 Devnet program ID: `57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv`
- Commercial V2 Mainnet program ID: `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8`, explicitly marked **not yet deployed** by the vendor's current README.
- V1 Mainnet program ID: `LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi`; this is not the selected QX V2 target.
- V1 Devnet program ID: `4h3XoNReAgEcHVxcZ8sw2aufi9MTr7BbvYYjzjWDyDxS`; this is not the selected QX V2 target.

There is a separate foundation repository/build, `lazor-kit/program-v2`, with its own Devnet ID `FLb7fyAtkfA4TSa2uYcAT8QKHd2pkoMHgmqfnXFXo7ao`. The commercial SDK README explicitly distinguishes this foundation deployment from the commercial `lazorkit-protocol` deployment. QX must use the commercial Devnet ID above when testing the commercial SDK, not the foundation ID.

### Required on-chain verification still outstanding

Before Devnet integration, query Solana Devnet RPC for the commercial V2 ID and verify:
1. Program account exists and is executable.
2. ProgramData/deployed binary identity is consistent with the vendor's deployment record.
3. The SDK's `PROGRAM_ID_DEVNET` constant at the pinned 1.4.0 release equals the expected ID.
4. The program config, protocol fee accounts, and all required PDA derivations match the SDK.
5. The exact source revision/build artifact is documented.

Do not infer deployment proof from a README alone. Mainnet V2 is not available for production use until the vendor deploys it and the deployed artifact is verified.

### Important audit-scope warning

The current commercial program source embeds an audit notice: Accretion Labs / Solana Foundation report A26SFR1 covers `program-v2 @ 79cfc6c3` only. The commercial fee layer and instructions added to the currently deployed artifact since that report are explicitly **not covered** by that audit. QX must not describe the commercial build as fully audited based on that report. Obtain an independent review of the exact deployed commercial artifact and the QX CPI router.

### Relevant LazorKit V2 behavior verified from vendor source

- Wallet PDA and Vault PDA are separate. The Vault holds SOL/tokens and is system-owned with zero data; LazorKit signs for it during Execute.
- Session PDA is an ephemeral signer with absolute slot expiry and optional spending actions.
- Program V2 uses `lk2:` PDA seed namespace; do not use V1 seeds.
- A session with actions is restricted to the named SOL/mints and program allowlist. Omitting actions creates an unrestricted session and is forbidden for QX.
- Max 16 actions per session/policy. A SOL spend action is needed to cover SOL outflow and any vault-funded ATA rent; token input requires an action for that exact mint.
- ProgramWhitelist checks program IDs, not inner instruction discriminators. QX must whitelist only its router and strictly validate the Jupiter instruction itself.
- LazorKit policy invariants constrain vault SOL and writable vault-owned token accounts, but do not replace QX router destination/account validation.
- For a new output ATA, vendor docs describe either a top-level create paid by the transaction fee payer before Execute, or rent funded by a bounded SOL action. QX's intended no-manual-ATA design is to create canonical ATAs inside its router only after validating payer, rent amount, mint, token program, and associated-token derivation. This is not implemented yet.

## Jupiter Swap API V2 — confirmed Router path

Official current docs:
- https://developers.jup.ag/docs/swap/build

The Router path `/build` returns raw instructions for custom transaction composition/CPI. The API response includes `setupInstructions`, `swapInstruction`, optional `cleanupInstruction`, `otherInstructions`, optional `tipInstruction`, compute budget instructions, and ALT data. V2 docs also describe transaction version 1 with inlined accounts and no ALT table. The /build response schema alone does not prove a given instruction is valid for CPI.

The Meta-Aggregator `/order + /execute` flow is not the composable QX CPI path. QX must not treat an /order transaction as a router CPI instruction.

The public Jupiter CPI example reviewed at `b9bdc5707555c62b2b1154ea36d0f46b905c8a41` is an Anchor 0.30.1 sample using Jupiter Aggregator V6 and a generic remaining-account forwarding pattern. Its IDL shows legacy route discriminators/account layouts, but this is not proof that current /build responses are safe or compatible with QX. Do not copy its arbitrary remaining-account forwarding.

### Required compatibility proof

1. Capture real /build responses for SOL→classic-SPL and classic-SPL→SOL with the vault PDA as taker, using the exact intended API version.
2. Record exact Jupiter program ID, discriminator, instruction data, account order, optional-account encoding, signer/writable flags, and all remaining accounts.
3. Confirm the returned instruction is CPI-compatible and the complete route fits account/compute limits.
4. Reject unsupported variants, Token-2022, token-to-token, ALT-dependent routes, tips, unknown setup/cleanup, and unknown programs until explicitly reviewed.
5. Pin a generated interface/IDL or exact source revision; do not hand-serialize guessed route bytes.
6. Test the full LazorKit Execute → QX router → Jupiter CPI path on Devnet.

## QX implementation status

- Rust `execute_swap` still returns `ExecutionNotImplemented`.
- No Jupiter CPI, canonical ATA creation, wSOL wrap/sync/unwrap, or QX fee transfer is implemented.
- No on-chain Devnet verification or swap/fee settlement has been performed.
- No vault has been created/funded by QX; no funds moved; all live gates remain false.

## Remaining release gates

1. Verify the commercial LazorKit V2 Devnet executable and SDK/program ID match on-chain.
2. Capture and pin actual Jupiter /build instruction data/account schema for the two supported SOL↔classic-SPL directions.
3. Implement a constrained router with canonical ATA lifecycle, isolated wSOL handling, exact measured balance deltas, fixed QX fee recipient, rent caps, and replay/expiry bounds.
4. Create owner-authorized wallet/session on Devnet; prove session restrictions, revoke/expiry, and owner withdrawal.
5. Complete adversarial tests and independent review of the exact QX router and LazorKit commercial build.
6. Only after LazorKit V2 Mainnet deployment and verification, perform a separately owner-signed controlled Mainnet test and verify the exact 50 bps fee receipt.

No user funds are to be moved while any gate remains open. No daily-loss limit is introduced.
