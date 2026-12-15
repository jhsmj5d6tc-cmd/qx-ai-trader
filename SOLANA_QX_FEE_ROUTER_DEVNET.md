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
