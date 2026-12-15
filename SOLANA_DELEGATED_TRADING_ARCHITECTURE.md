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

## Smart-wallet candidate: LazorKit

Official LazorKit documentation (status dated 2026-10-02) says protocol v1 is on Mainnet, while v2 is on Devnet and its v2 Mainnet program is not deployed. V2 includes time-bound session keys, on-chain action permissions, spending caps, program allowlists, and a PDA vault. The vault is a separate address holding SOL/tokens, not the user's ordinary-wallet address.

LazorKit V2 SECURITY.md reports an Accretion audit and 17/17 issues resolved. This is useful evidence but does not replace verifying the exact audited source revision and deployed Mainnet binary. V1 Mainnet is not selected because project materials identify it as pre-audit/not production-ready.

Therefore V2 is a Devnet proof-of-concept candidate only until Mainnet deployment and binary/audit matching are independently verified. Do not deposit user funds into either version now.

## Implementation sequence

1. Pin SDK/program revisions; review audit report and remediation commits.
2. Independently verify Mainnet program ID and deployed executable hash. If V2 is not deployed, remain on Devnet.
3. Build a Devnet-only proof with current wallet as Owner and separate short-lived Session signer.
4. Create vault only after explicit owner signature; display derived vault address before funding.
5. Owner signs the exact deposit amount entered by the owner. Never auto-select or auto-transfer an amount.
6. Create a Delegate/Session with immutable policy: allowlist Jupiter and required token programs; explicit mints; per-tx and aggregate caps; expiry; no arbitrary System transfers, authority changes, approvals, or session management.
7. Test swaps, malicious CPI paths, unsupported instructions, excessive amounts, expiry/revocation, replay, transaction-size/deferred execution, ATA creation/rent, fee accounting, and withdrawal/recovery.
8. Verify atomic QX 0.50% fee routing and owner ability to revoke/recover.
9. Only after audited Mainnet deployment and independent review, perform a small owner-signed controlled Mainnet test. Keep live gate false until finalized settlement and exact fee receipt are proven.

## Acceptance criteria

- Mainnet program ID and deployed binary independently match audited source.
- Audit/remediation evidence matches exact deployed code.
- Owner-only creation, funding, policy changes, revocation, and withdrawal.
- On-chain expiry, revocation, replay protection, program allowlist, per-tx and aggregate caps.
- No arbitrary transfers, authority changes, unbounded approvals, or CPI policy bypass.
- Exact vault address, deposit amount, rent, network costs, and recovery path shown before signatures.
- Jupiter and token-account setup tested on Devnet, including adversarial cases.
- Controlled Mainnet swap proves settlement and exact QX fee receipt.

## Current safety posture

`SOLANA_QX_FEE_SETTLEMENT_READY=false` remains hard-coded.
`MANUAL_SOLANA_SWAP_ENABLED` remains false unless settlement gate is true.
Automated trading and server-side signing/broadcast remain disabled.
No funds moved; no vault created or funded; no Render deployment or production branch change authorized.
