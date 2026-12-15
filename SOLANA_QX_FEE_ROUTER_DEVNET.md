# QX fee router — implementation scaffold

**Status: NOT READY FOR DEPLOYMENT.** This is a Rust/Anchor workspace scaffold only. It is not a functioning swap router, has no CPI implementation, and must not be funded or deployed.

## Added in this branch

- Isolated Anchor program crate at `programs/qx-fee-router`.
- Anchor toolchain and crate pinned to 1.2.1.
- Integer-only 50-basis-point fee calculation with floor rounding.
- Unit tests for normal values, rounding boundaries, and maximum `u64`.
- The on-chain `execute_swap` entrypoint always returns `ExecutionNotImplemented`. It performs no CPI, transfer, ATA creation, wrapping, or account mutation.
- Placeholder program ID is the System Program address and is explicitly not a deployable QX program ID.

## Required before implementation can be considered functional

1. Verify exact LazorKit V2 Devnet Execute account/instruction contract against the pinned deployed source and SDK.
2. Confirm vault PDA signer propagation into the QX router CPI; do not assume it.
3. Pin the exact Jupiter V2 program ID, instruction discriminator/version, account schema, and supported route set.
4. Implement strict account-meta validation and a fixed QX fee recipient; no caller-supplied recipient or arbitrary CPI.
5. Implement constrained native SOL/wSOL lifecycle and canonical ATA creation with explicit payer/rent handling.
6. Measure actual input/output deltas and settle 50 bps atomically.
7. Add adversarial program-test/LiteSVM tests for destination substitution, arbitrary CPI, token authority/delegate/close attempts, replay, expiry, caps, slippage, and owner recovery.
8. Run reproducible SBF build and Devnet integration tests; independently review the CPI boundary.
9. Replace the placeholder program ID only after key generation, source review, and release gates are approved.

## Safety

- No user funds moved.
- No vault created or funded.
- No deployment attempted.
- Existing Node API live-trading gates remain unchanged and closed.
- No owner private key or seed phrase is requested or stored.
- No daily-loss limit is introduced.

## LazorKit V2 integration facts checked against upstream source

Source reviewed: `lazor-kit/lazorkit-protocol`, commit
`78c85f397beaccdb0b2f0d3441972ca499b4722d` (2026-12-16 review).

- V2 `Execute` is a top-level instruction and explicitly rejects CPI entry.
  QX router must therefore be an inner instruction invoked by LazorKit Execute,
  not a wrapper that calls LazorKit Execute itself.
- The V2 Execute account order is payer signer, Wallet PDA, Authority/Session
  PDA, Vault PDA, then inner-instruction accounts. The vault PDA is the signer
  for the CPI loop; the upstream program derives it using the V2 vault seeds
  and `invoke_signed`.
- For a session, the session key must sign and the session must be unexpired.
  Programmatic agent execution uses an Ed25519 session key; the owner/passkey
  is not the server's recurring transaction signer.
- A policy-bearing session checks the target CPI program IDs before execution
  and then checks vault SOL/token outflows after the CPI loop. Program allowlist
  is not a substitute for QX router validation of instruction data, account
  metas, destinations, and fee math.
- The V2 source snapshots vault-owned token-account authority fields and
  verifies them after CPI. QX router still must avoid any token authority,
  delegate, or close-authority operation and independently test the combined
  router + LazorKit path.
- Use the pinned V2 SDK and its instruction packers for Execute/deferred
  payload construction. Do not hand-roll the V2 wire format or derive a vault
  from a V1 seed. V2 uses the `lk2:` seed namespace.

Upstream references:
- `program/src/processor/execute/immediate.rs`
- `program/src/processor/execute/actions.rs`
- `docs/Architecture.md`
- `docs/integrator-wire-format-v2.md`
- `docs/mainnet-deploy-checklist.md`

The upstream mainnet checklist still has the V2 external audit gate unchecked,
including the fee layer, and Phase A deployment is not a QX release approval.
Keep this integration Devnet-only.


## Session policy shape for the first SOL-denominated release

For the intended nesting (LazorKit Execute -> QX router -> Jupiter), the
LazorKit session's program allowlist should name **the QX router only**:
Jupiter is invoked by the router, not as a direct compact instruction in the
LazorKit Execute payload. The router must hard-code/validate the Jupiter program
ID and its exact supported CPI format itself.

The session also needs narrowly bounded asset actions for every asset that may
leave the vault:
- SOL-input route: a SOL spending action with per-transaction and total/window
  caps appropriate to the owner's selected budget.
- Token-input route: Token spending actions naming that exact input mint, with
  per-transaction and total/window caps.
- SOL-output route: no token-output spending permission should be granted
  merely because the swap receives SOL; only the input asset needs outflow
  permission. The router validates the output mint and measures actual output.
- Token-to-token routes remain excluded from the initial release until their
  fee denomination is explicitly specified.

No policy action is a substitute for router validation. The program allowlist
does not validate CPI instruction bytes, account order, fee recipient, or route
destination. Never grant an unrestricted session or whitelist System Program
to collect the QX fee.


## Jupiter V2 /build compatibility constraints (checked against Jupiter's current docs)

- The API endpoint is Swap API V2 `/build`; the on-chain swap program in the official CPI example is still Jupiter Aggregator V6 (`JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`). Do not confuse the API version with a new on-chain program ID.
- `/build` returns raw instructions and is the supported path when a caller needs CPI composition. Its transactions cannot be submitted through `/execute`.
- CPI cannot use Address Lookup Tables. The off-chain builder must constrain route size with `maxAccounts` (and/or `maxBytes`) and the on-chain router must reject an account list that exceeds its fixed cap.
- `/build` may return setup, cleanup, other, and tip instructions in addition to the swap instruction. The router must not blindly forward these. It must create only canonical vault ATAs itself, wrap/unwrap native SOL itself, and reject any unrecognised setup/cleanup/tip instruction until separately implemented and validated.
- The initial route scope is only SOL↔SPL-token (classic SPL Token). Token-2022 and token↔token routes stay disabled until extension behavior and fee denomination are explicitly handled.
- After CPI, read the actual source/destination token-account amounts, require exact input debit and minimum output, and calculate the QX fee from actual native-SOL input/output. Quote values are not settlement proof.

## Corrected session spend-policy requirement

A SOL-output SELL still sends the QX fee from the vault to the fixed QX fee wallet. Therefore its LazorKit session needs both:
- a token spending action for the exact input mint and authorised input cap; and
- a narrowly bounded SOL spending action for the maximum possible 50 bps fee (plus any explicitly budgeted account rent, if applicable).

Do not omit the SOL action merely because SOL is the swap output. Conversely, do not grant a broad/unlimited SOL allowance. The owner must be able to revoke the session and withdraw the vault at all times.
