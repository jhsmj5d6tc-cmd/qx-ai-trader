# Solana delegated trading — architecture and approval record

Status: APPROVED IN PRINCIPLE FOR A PDA VAULT DESIGN; NOT APPROVED FOR FUND MOVEMENT OR PRODUCTION EXECUTION.

## Product-owner approval

The product owner explicitly approved using a smart-wallet PDA vault and depositing a trading amount that the owner will choose. This is not authorization to move funds now, choose a deposit amount, create/fund a production wallet, or enable live trading.

Before any deposit:
- Show and verify the exact vault address and its derivation from the selected owner-controlled program.
- Show the exact SOL amount and all rent, protocol, and network costs, plus the recovery/withdrawal path.
- Require a separate owner signature for wallet creation, vault funding, session creation, and withdrawals.
- Never request/store a seed phrase or ordinary-wallet private key.
- The owner retains authority to revoke sessions and recover vault assets.
- No automatic transfer from the existing wallet.

## Current application state

The existing `/api/trading-authorization/*` flow verifies a wallet-signed message and records consent/limits. A signed message proves wallet control and records off-chain consent; it does not create a transaction signer or delegate future transaction authority.

The current manual swap path uses the ordinary wallet as Jupiter taker and requires its signature for each swap. The backend must not receive or store the user's private key.

## Product constraints

- Existing connected wallet remains owner/recovery authority.
- Delegation must be temporary, revocable, and enforced on-chain.
- Session limited to approved swap/token programs, exact mints, per-transaction and aggregate SOL/token caps, and expiry.
- Session cannot send arbitrary transfers, change token authorities, create unbounded delegates, or bypass policy through CPI.
- No daily-loss limit.
- QX fee remains 0.50%, included in the approved execution and verified on-chain.
- ATA creation/rent must be disclosed and explicitly approved; no manual ATA/wSOL setup if a safe atomic path is proven.
- No live execution until mainnet and security criteria pass.

## Current LazorKit V2 findings — checked 2026-12-16

The current official SDK repository is `lazor-kit/lazorkit-protocol`, not the older `lazor-kit/lazorkit-public-good-program` foundation build.

The current commercial SDK repository `lazor-kit/lazorkit-protocol` was checked at commit `78c85f397beaccdb0b2f0d3441972ca499b4722d`. Its `sdk/sdk-legacy/package.json` pins package version `@lazorkit/sdk-legacy@1.4.0`, and its README distinguishes:
- V2 Devnet (commercial SDK target): `57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv`.
- V2 Mainnet: `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8`, explicitly **not yet deployed**.
- V1 Mainnet (retiring): `LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi`.
- V1 Devnet (retiring): `4h3XoNReAgEcHVxcZ8sw2aufi9MTr7BbvYYjzjWDyDxS`.

The separate foundation repository `lazor-kit/program-v2` uses Devnet ID `FLb7fyAtkfA4TSa2uYcAT8QKHd2pkoMHgmqfnXFXo7ao`; the commercial SDK README explicitly distinguishes that build from the commercial protocol. QX must use the commercial Devnet ID when testing SDK 1.4.0. V1 and V2 are not wire-compatible and use different PDA seed namespaces.

The commercial source's embedded security notice states that Accretion Labs / Solana Foundation report A26SFR1 covers `program-v2 @ 79cfc6c3` only; the commercial fee layer and instructions added to the current deployed artifact since that report are explicitly **not covered**. Do not claim the commercial build is fully audited based on that report. An independent review of the exact commercial artifact and QX router is still required.

The vendor source describes the Vault as a separate, system-owned PDA with zero data, signed by the LazorKit program during Execute. Sessions have an absolute slot expiry and optional action policies; omitting actions creates an unrestricted session and is forbidden for QX. A session is limited to 16 actions. SOL outflow needs explicit `Sol*` actions; each token mint leaving the vault needs its own `Token*` action. A program allowlist checks program IDs, not all inner instruction discriminators or destinations. LazorKit's policy invariants are useful defense-in-depth, but do not replace QX router validation.

The vendor SDK docs allow an output ATA to be created in a top-level instruction paid by the transaction fee payer, or by a session whose SOL policy covers rent. QX's preferred no-manual-ATA path is to create canonical vault ATAs inside its constrained router, with disclosed rent paid from the vault under a bounded SOL action. This remains unimplemented and untested. Mainnet V2 is not available for QX production until the vendor deploys it and the deployed executable is independently verified.

Official source references:
- https://github.com/lazor-kit/lazorkit-protocol/tree/78c85f397beaccdb0b2f0d3441972ca499b4722d
- https://github.com/lazor-kit/lazorkit-protocol/blob/78c85f397beaccdb0b2f0d3441972ca499b4722d/sdk/sdk-legacy/README.md
- https://github.com/lazor-kit/lazorkit-protocol/blob/78c85f397beaccdb0b2f0d3441972ca499b4722d/docs/Architecture.md
- https://github.com/lazor-kit/program-v2
- https://github.com/jup-ag/jupiter-cpi-swap-example/tree/b9bdc5707555c62b2b1154ea36d0f46b905c8a41

### ATA / wSOL integration constraints

The current SDK documentation says a swap output ATA can be created as a transaction instruction before LazorKit Execute, paid by the transaction fee payer, or the session policy must allow enough SOL for rent. This can remove the user's need to manually create an ATA, but it is not free: rent must be paid by a disclosed payer and the ATA must be derived for the vault owner.

This documented output-ATA path did **not** originally prove the complete SOL-to-token input path. The separate QX router prototype now includes canonical ATA creation, native SOL/wSOL wrap/sync/cleanup, and a constrained Jupiter V2 RaydiumV2 CPI path. It has not yet passed a real LazorKit Execute → QX → Jupiter Devnet transaction. Do not relax the existing manual-swap fail-closed account-creation guards to make the POC pass.

A program allowlist restricts program IDs; it does not by itself restrict every instruction discriminator or destination. The SDK requires explicit `Sol*` actions for SOL outflow and a `Token*` action for each mint that may leave the vault; a session with no actions is unrestricted and the SDK requires an explicit opt-in for that. The session policy and QX integration must still be tested against arbitrary System transfers, Token authority changes, token delegates, close authorities, malicious CPI routes, and any route that could spend vault SOL outside the intended swap. In particular, do not whitelist direct System Program instructions merely to collect the QX SOL fee: a program-ID allowlist alone does not bind the recipient. A direct System transfer whitelist would expose arbitrary destinations up to the SOL cap. QX therefore uses a dedicated fee-router prototype that receives the vault signer through LazorKit Execute, invokes only a constrained Jupiter RaydiumV2 route, measures actual balance deltas, and pays 50 bps to a fixed QX recipient atomically. The prototype exists but is not yet SBF-deployed, Devnet-integrated, or independently audited; see `SOLANA_QX_FEE_ROUTER_SPEC.md`.

## Implementation sequence

1. Pin the current V2 SDK version and source commit; verify the Devnet program ID and deployed executable identity.
2. Review the Accretion audit report, the V2 delta audit scope, all unresolved checklist items, and exact source changes since the audited baseline.
3. Build a Devnet-only proof with the connected wallet as Owner and a separate short-lived Session signer.
4. Create the PDA wallet only after an explicit owner signature; show the derived vault address before any funding.
5. Owner signs the exact deposit amount entered by the owner. Never auto-select or auto-transfer an amount.
6. Create a Session with immutable policy: allowlist only required Jupiter/token programs; explicit token mints; per-transaction and aggregate caps; expiry; no arbitrary System transfers, authority changes, approvals, or session management.
7. Design session-key custody for automated execution: never store the owner's key; any ephemeral session signer must be short-lived, encrypted at rest, narrowly scoped, access-controlled, revocable, and excluded from logs/plaintext database fields.
8. Test output ATA creation and rent payer, native SOL input/wSOL account setup, Jupiter route execution, malicious CPI paths, unsupported instructions, excessive amounts, expiry/revocation, replay, transaction-size/deferred execution, fee accounting, and withdrawal/recovery.
9. Verify atomic QX 0.50% fee routing and owner ability to revoke/recover.
10. Complete the separate QX Rust fee-router prototype: pass SBF build, deploy it under a real QX Devnet program ID, integrate it with LazorKit Execute and the backend, then run end-to-end Devnet and adversarial tests before any production gate can open.
11. Only after V2 Mainnet deployment, external audit sign-off, and independent binary/source verification, perform a small owner-signed controlled Mainnet test. Keep live gates false until finalized settlement and exact fee receipt are proven.

## Acceptance criteria

- Current V2 Mainnet program is actually deployed; its program ID and executable hash independently match the audited source revision.
- External audit/remediation evidence covers the exact deployed code, including the V2 delta and fee layer where used.
- Owner-only creation, funding, policy changes, revocation, and withdrawal.
- On-chain expiry, revocation, replay protection, program allowlist, per-tx and aggregate caps.
- No arbitrary transfers, authority changes, unbounded approvals, or CPI policy bypass.
- Exact vault address, deposit amount, rent, network costs, and recovery path shown before signatures.
- Jupiter and token-account setup tested on Devnet, including adversarial cases and SOL/wSOL wrapping.
- QX fee-router program independently reviewed, deployed to Devnet, and shown to pay exact 50-bps fees only to the fixed QX recipient without arbitrary-transfer capability.
- Controlled Mainnet swap proves settlement and exact QX fee receipt.

## Current safety posture

`SOLANA_QX_FEE_SETTLEMENT_READY=false` remains hard-coded.
`MANUAL_SOLANA_SWAP_ENABLED` remains false unless settlement gate is true.
Automated trading and server-side signing/broadcast remain disabled.
No funds moved; no vault created or funded; no Render deployment or production branch change authorized.

### Read-only Devnet executable identity check

A new utility, `scripts/verify-lazorkit-v2-devnet.js`, queries only the commercial V2 Devnet program ID through a finalized Solana RPC connection. It verifies the Devnet genesis hash, upgradeable-loader ownership, Program → ProgramData linkage, deployment slot, upgrade-authority metadata, and SHA-256 of the deployed executable bytes.

It is deliberately fail-closed: inspection alone is not a source-verification pass. The operator must reproducibly build the pinned commercial source and supply that build's ELF SHA-256 as `LAZORKIT_EXPECTED_PROGRAMDATA_SHA256`. The utility exits nonzero if the hash is missing or mismatched. It does not deploy, upgrade, sign, or move funds.

Example (after reproducibly building the pinned vendor source):

```bash
SOLANA_DEVNET_RPC_URL=<Devnet RPC URL> \
LAZORKIT_EXPECTED_PROGRAMDATA_SHA256=<reproducible ELF SHA-256> \
node scripts/verify-lazorkit-v2-devnet.js
```

This utility establishes deployment identity only when the source-build hash is independently reproducible; it does not replace audit review or Devnet execution tests.

### Verifier parser and regression coverage

The loader-state parsing is isolated in `solana-lazorkit-verifier.js` and covered by `test-solana-lazorkit-verifier.js`. Tests cover Program → ProgramData linkage, executable/owner checks, loader-state tags, immutable and upgrade-authority ProgramData layouts, executable hashing, malformed option tags, truncation, and missing executable bytes. These are parser regression tests only; they do not claim that the commercial program is deployed or source-matched.

### QX router prototype status update — 2026-12-16

The Rust Devnet prototype now contains a narrow Jupiter V2 `route_v2` CPI path for one-hop RaydiumV2 SOL↔classic-SPL swaps, canonical vault ATA creation, native/wSOL wrapping and unwrapping, fixed-recipient 50-bps native-SOL settlement, exact balance-delta checks, and a per-vault nonce PDA. It remains unbuilt for SBF and undeployed. The current QX program ID is still the System Program placeholder; no user or Devnet vault has been created or funded. The one-time QX nonce-state rent and ATA rent must be included in the LazorKit session's bounded SOL policy before any Devnet execution.

### Reproducible LazorKit binary and Mainnet status — 2026-12-16

The vendor's own pinned release pipeline was reproduced on macOS arm64 using Agave v4.2.2, cargo-build-sbf v4.1.0, platform-tools v1.53, `--arch v0`, and the vendor's release environment. The pinned commercial source commit `78c85f397beaccdb0b2f0d3441972ca499b4722d` built to the vendor-published Devnet release hash `d95e5c2b929168dc3165a83896d3097129092dc8aa68290c3ffc3afd4be9bfff` (152,864 bytes).

The currently deployed commercial Devnet program does **not** match that release artifact. Finalized ProgramData inspection returned:
- Program ID: `57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv`
- ProgramData: `4h931GQuq1kPGrmQrYqgv2qidoUJDLKaCP5YzkEm1qwz`
- Deployment slot: `510645372`
- Upgrade authority: `hij78MKbJSSs15qvkHWTDCtnmba2c1W4r1V22g5sD8w`
- Deployed executable: 160,560 bytes, SHA-256 `0c6a178c562c13ea884b06d539d058749f292886b27e12efa55c418764621d6d`

The vendor must provide the exact source/build provenance for that deployed binary or update Devnet to the verified release. Until then, QX must not rely on this deployed commercial program.

The read-only Mainnet RPC check returned `NOT_DEPLOYED_VENDOR_DEPENDENCY` for commercial V2 program ID `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8`. Only LazorKit's deployment authority can publish/upgrade that vendor program; QX cannot deploy it.

### QX SBF build status

The QX router SBF build now passes with Agave v4.2.2, Rust 1.89.0, platform-tools v1.53 and SBPF v0. The artifact is retained in GitHub Actions run `49656551695` as `qx-fee-router-sbf-prototype`. It is **not deployable**: `declare_id!` remains the System Program placeholder. No QX program was deployed and no Devnet CPI transaction was executed.
