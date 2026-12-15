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

The current SDK README explicitly identifies:
- V2 Mainnet program ID: `LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8` — **not yet deployed**.
- V2 Devnet program ID: `57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv` — deployed for staging.
- V1 Mainnet program ID: `LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi` — the live, retiring deployment.
- The current SDK package source is `@lazorkit/sdk-legacy` 1.4.0 (V2 release-candidate line); its README says SDK 0.3.x targets V1 Mainnet today, while SDK 1.x (`next`) targets V2 Devnet staging. The separate `@lazorkit/sdk` Kit-based SDK is also a V2 release candidate (1.0.0-rc.6 in the current source tree). These are not wire-compatible with V1; V2 namespaces PDA seeds, so a V1 wallet address is not the V2 wallet address.

The current V2 deployment checklist still has the external audit of the V2 delta and Phase A Mainnet deployment unchecked. The audit brief describes the external audit as a deployment gate and says the fee layer has never been audited. The internal review records one HIGH and two MEDIUM findings in MigrateWallet and says they were fixed with regression tests; that is not the same as external audit sign-off. The SECURITY page's summary that findings were resolved does not override the explicit open deployment/audit checklist items. Therefore, **V2 is Devnet-only for QX integration at this time**. Do not use the V1 Mainnet program for automated trading, and do not mistake the older foundation repository's shared V1 program ID for the current V2 Mainnet ID.

Official source references:
- https://github.com/lazor-kit/lazorkit-protocol
- https://github.com/lazor-kit/lazorkit-protocol/blob/main/docs/audit/README.md
- https://github.com/lazor-kit/lazorkit-protocol/blob/main/docs/mainnet-deploy-checklist.md
- https://github.com/lazor-kit/lazorkit-protocol/blob/main/sdk/sdk-legacy/README.md
- https://github.com/lazor-kit/lazorkit-public-good-program

V2 supports PDA vaults, owner/admin/spender authorities, time-bound session keys, on-chain action policies, program allowlists, SOL/token spending limits, and deferred execution. These features are candidates for the Devnet proof only; QX must pin exact SDK/source revisions and verify deployed Devnet program data before use.

### ATA / wSOL integration constraints

The current SDK documentation says a swap output ATA can be created as a transaction instruction before LazorKit Execute, paid by the transaction fee payer, or the session policy must allow enough SOL for rent. This can remove the user's need to manually create an ATA, but it is not free: rent must be paid by a disclosed payer and the ATA must be derived for the vault owner.

This documented output-ATA path does **not** by itself prove the complete SOL-to-token input path, wSOL creation/sync/cleanup, Jupiter setup/cleanup CPI compatibility, or a safe no-manual-account-setup flow. Those must be implemented and tested on Devnet. Do not relax the existing manual-swap fail-closed account-creation guards to make the POC pass.

A program allowlist restricts program IDs; it does not by itself restrict every instruction discriminator or destination. The SDK requires explicit `Sol*` actions for SOL outflow and a `Token*` action for each mint that may leave the vault; a session with no actions is unrestricted and the SDK requires an explicit opt-in for that. The session policy and QX integration must still be tested against arbitrary System transfers, Token authority changes, token delegates, close authorities, malicious CPI routes, and any route that could spend vault SOL outside the intended swap. In particular, do not whitelist direct System Program instructions merely to collect the QX SOL fee: a program-ID allowlist alone does not bind the recipient. A direct System transfer whitelist would expose arbitrary destinations up to the SOL cap. QX therefore needs a dedicated fee-router program that receives the vault signer through LazorKit Execute, invokes only a constrained Jupiter swap, measures actual balance deltas, and pays 50 bps to a fixed QX recipient atomically. The router is not implemented or audited yet; its design and Devnet adversarial test matrix are specified in `SOLANA_QX_FEE_ROUTER_SPEC.md`.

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
10. Implement the QX fee router as a separate on-chain Rust program; the current QX repository has no Rust/Anchor program or Cargo workspace, so the router does not exist yet. Build and test it on Devnet before integrating it with the backend.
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
