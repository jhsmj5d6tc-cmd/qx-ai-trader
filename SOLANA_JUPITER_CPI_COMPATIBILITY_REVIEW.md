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


## Forward progress: reproducible read-only instruction capture

Added `scripts/capture-jupiter-v2-cpi.js` on this branch. It:

- Calls the current Swap API V2 `GET /swap/v2/build` Router endpoint for SOL→USDC and USDC→SOL.
- Uses a newly generated, unfunded taker public key; its secret key is never written or printed.
- Requests transaction version `1` and a constrained `maxAccounts=30` so the capture does not depend on address lookup tables.
- Saves the exact returned swap instruction, setup/cleanup/other/tip instructions, compute-budget instructions, route amounts, and account signer/writable flags under `artifacts/jupiter-cpi-captures/`.
- Never signs, submits, or broadcasts a transaction.

Run with Node 18+:

```bash
node scripts/capture-jupiter-v2-cpi.js
```

A Jupiter API key may be supplied through `JUPITER_API_KEY`; the script also supports the documented keyless prototyping tier and deliberately spaces the two requests. The key is sent only as an HTTP header and is never written into the capture file.

This utility advances evidence collection; it does not implement CPI or establish that the captured instructions are safe. The generated taker is unfunded and is not the LazorKit vault. Before router implementation, repeat the capture using a real derived Devnet vault address where the routing environment supports it, compare the actual instruction bytes/account metas, and validate the deployed Jupiter program ID and version. A production API capture is schema evidence only, not Devnet execution evidence.

### Capture with a supplied vault PDA

The capture utility also accepts `JUPITER_TAKER` as a **public Solana address only**. Set it to the derived Devnet vault PDA when that address is available:

```bash
JUPITER_TAKER=<derived-vault-pda> node scripts/capture-jupiter-v2-cpi.js
```

The script validates canonical base58 public-key encoding and records whether the taker came from `JUPITER_TAKER` or from its generated unfunded fallback. It accepts no secret key and still does not sign, submit, or broadcast. Note that the current utility calls Jupiter's production API; a supplied Devnet PDA therefore tests API instruction construction for that address, **not Devnet execution**. The actual router proof still requires validating the resulting accounts against the intended cluster and executing the constrained CPI flow on Devnet.

## Captured Jupiter V2 route evidence — 2026-12-16

A read-only GitHub Actions capture was run against the production Jupiter V2 `/build` API using a deterministic, **uncreated** LazorKit V2 Devnet vault PDA fixture. No transaction was signed or submitted. The capture artifact is retained in Actions run `49653629856` (artifact `jupiter-v2-cpi-captures`).

The unrestricted capture returned a SOL→USDC multi-hop route whose route plan included a swap enum value `210` and a Whirlpool leg. That route is outside the pinned IDL's known enum set and is rejected by the QX prototype. This is why the capture was repeated with the official `dexes=Raydium` restriction.

The Raydium-restricted capture returned both directions with:
- Jupiter program: `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`.
- Instruction discriminator: `bb64facc31c4af14` (`route_v2`).
- Exactly 19 instruction accounts: 10 fixed Jupiter V2 accounts plus 9 Raydium accounts.
- Exactly one route-plan leg, 10,000 bps, input index 0, output index 1.
- Route-plan swap enum variant `105`, `RaydiumV2`, matching the pinned official Jupiter IDL.
- The first remaining account is Raydium AMM V4 program `675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8`; the second is classic SPL Token Program.
- SOL→USDC build: input 9,950,000 lamports (net after a 50-bps fee on a 10,000,000-lamport gross budget), quote output 553,356 USDC base units, 50-bps slippage, four setup instructions, one SPL Token cleanup instruction.
- USDC→SOL build: input 1,000,000 USDC base units, quote output 17,891,388 lamports, 50-bps slippage, one setup instruction, one SPL Token cleanup instruction.

The prototype now accepts **only** this observed single-hop `route_v2` / `RaydiumV2` form. It rejects multi-hop, split routes, other DEX variants, shared-account routes, Token-2022, token↔token, optional destination accounts, extra signers, unexpected writable privileges, and any Jupiter platform/positive-slippage fee. It constructs the CPI metas itself, binds the first 10 accounts to the vault's canonical ATAs/mints/programs, validates the 9-account Raydium tail, and checks the exact route hash.

### Important evidence limits

- The PDA in the capture is a deterministic test fixture derived from LazorKit V2 Devnet seeds and program ID. It is not a created/funded LazorKit wallet.
- The request went to Jupiter's production API, not a Devnet Jupiter API. A mainnet API build with a Devnet PDA is instruction-schema evidence only.
- The official IDL is pinned from `jup-ag/rfq-v2-sdk` commit `f3f30ff2af48f63c11f326a486b8b0eb9611714f` at `vendor/jupiter/aggregator-idl.json`. The capture's `RaydiumV2` enum variant matches this IDL; the unsupported enum 210 in the unrestricted route does not.
- No QX SBF deployment, LazorKit Execute → QX → Jupiter CPI, ATA rent, wSOL lifecycle, atomic fee receipt, session policy, or Devnet transaction has yet been proven. Do not enable the live gate.

The latest capture request uses 9,950,000 lamports for the SOL→USDC Jupiter build, representing a 10,000,000-lamport gross budget after the 50-bps QX fee is deducted before wrapping. The captured route_v2 data encodes exactly 9,950,000 lamports as its input amount, matching the router's net-input accounting.

## LazorKit binary and Mainnet verification results — 2026-12-16

The commercial V2 source commit `78c85f397beaccdb0b2f0d3441972ca499b4722d` was built with the vendor-pinned release pipeline (Agave v4.2.2, cargo-build-sbf v4.1.0, platform-tools v1.53, SBPF v0, macOS arm64, release environment). The resulting ELF matches the vendor's published Devnet release hash: `d95e5c2b929168dc3165a83896d3097129092dc8aa68290c3ffc3afd4be9bfff`, 152,864 bytes.

The deployed Devnet commercial V2 ProgramData does not match this release artifact:
- ProgramData: `4h931GQuq1kPGrmQrYqgv2qidoUJDLKaCP5YzkEm1qwz`
- Deployment slot: `510645372`
- Upgrade authority: `hij78MKbJSSs15qvkHWTDCtnmba2c1W4r1V22g5sD8w`
- Deployed executable: 160,560 bytes, SHA-256 `0c6a178c562c13ea884b06d539d058749f292886b27e12efa55c418764621d6d`

This is a verified release-binary mismatch, not a successful source identity check. The vendor must provide the exact source/build provenance for the deployed binary or upgrade Devnet to the published release before QX integration can trust it.

A read-only Mainnet RPC check found no deployed account for commercial V2 program ID `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8`. Mainnet deployment is controlled by LazorKit and remains an external prerequisite.
