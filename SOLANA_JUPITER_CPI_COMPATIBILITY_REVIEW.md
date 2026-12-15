# Jupiter CPI compatibility review for QX fee router

Review date: 2026-12-16

## Decision

Do not copy the current `jup-ag/jupiter-cpi-swap-example` program into QX and do not enable a Jupiter CPI route from it without a versioned, route-specific compatibility proof.

The upstream example is useful as a historical CPI illustration, but it is not a safe drop-in implementation for the QX design based on Jupiter Swap API V2 `/build` and LazorKit V2.

## Evidence inspected

Upstream repository:
- https://github.com/jup-ag/jupiter-cpi-swap-example
- Reviewed upstream tree at commit `b9bdc5707555c62b2b1154ea36d0f46b905c8a41`.
- Program source: `cpi-swap-program/programs/cpi-swap-program/src/lib.rs`.
- IDL: `cpi-swap-program/idls/jupiter_aggregator.json`.
- Example pins Anchor `0.30.1`.

The sample:
- Targets Jupiter Aggregator V6 program ID `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`.
- Invokes a generic Jupiter instruction by accepting opaque `Vec<u8>` data and forwarding all `remaining_accounts`.
- Derives signer status by treating the sample's own vault PDA as signer.
- Uses the legacy IDL instruction family, including `shared_accounts_route` and related account layouts.

## Why this is not enough for QX

1. QX must accept only a narrowly validated Jupiter route, not arbitrary instruction bytes or arbitrary remaining accounts.
2. The example's generic remaining-account forwarding does not enforce QX's fixed input/output token accounts, exact mint pair, fixed fee recipient, writable/signer policy, or disallowed token authority operations.
3. Its Anchor dependency and IDL are not evidence that the currently returned Jupiter V2 `/build` instruction is compatible with this exact CPI interface.
4. Jupiter Swap API V2 has separate `/order + /execute` and `/build + /submit` flows. QX needs the composable `/build` path; it must not assume an order/execute transaction can be nested as CPI.
5. The QX design also has to reconcile LazorKit V2's session policy and vault signer semantics. The example's own PDA signer model is not proof that the LazorKit V2 vault can safely be substituted.

## Required compatibility proof before implementation

- Pin the exact Jupiter on-chain program ID, deployed program version, IDL hash, and source/release reference intended for Devnet.
- Capture real Jupiter V2 `/build` responses for the supported SOL-to-classic-SPL and classic-SPL-to-SOL routes.
- Decode the instruction discriminator, serialized args, account ordering, optional accounts, signer/writable flags, and address lookup table behavior from those real responses.
- Confirm the exact instruction is CPI-compatible and that all required accounts fit the Solana CPI account model; reject ALT-dependent or oversized routes.
- Implement a strict allowlist for the one supported instruction variant and account schema. Do not forward arbitrary remaining accounts.
- Verify the LazorKit V2 vault signer privilege reaches QX router and then Jupiter CPI exactly as expected on Devnet.
- Add adversarial tests for account substitution, signer escalation, arbitrary destination, wrong mint, Token-2022, delegate/authority changes, close-account, and unsupported instruction variants.
- Prove atomic 50 bps settlement from measured native SOL deltas, with the QX recipient hard-coded in program state and not supplied by the caller.

## Current status

- QX `execute_swap` remains intentionally fail-closed and returns `ExecutionNotImplemented`.
- No Jupiter CPI, ATA creation, wSOL wrapping, unwrapping, or fee transfer is implemented in the QX program.
- This review does not enable trading, deploy a program, create/fund a vault, or move funds.
- Mainnet execution remains blocked pending verified Devnet integration, independent security review, LazorKit V2 Mainnet readiness, and owner-approved controlled validation.
