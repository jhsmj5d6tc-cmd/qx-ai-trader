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
