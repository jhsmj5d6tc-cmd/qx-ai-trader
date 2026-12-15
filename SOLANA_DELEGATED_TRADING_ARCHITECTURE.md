# Solana delegated trading architecture decision

Status: BLOCKED — no production delegation or live trading is enabled.

## Current application state

The existing `/api/trading-authorization/*` flow verifies a wallet-signed message and records trading consent and limits. A signed message proves wallet control and records off-chain consent; it does not create a transaction signer or delegate future transaction authority.

The application currently uses a normal user wallet as the swap taker and requires that wallet to sign each swap. The backend must not receive or store the user's private key.

## Required product constraints

- Keep the user's existing connected wallet as the owner and recovery authority.
- Never request, receive, or store the user's seed phrase or private key.
- Do not enable autonomous execution until a real on-chain delegation mechanism is verified.
- Delegation must be time-limited, revocable, and enforce explicit per-transaction and total spending limits on-chain.
- Do not add a daily-loss limit.
- Do not silently move funds into a vault, smart account, or other address.
- Do not silently create token accounts or incur rent. Any automatic ATA creation and its cost require explicit product consent.
- Preserve the QX 0.50% fee only when it is included in the signed transaction and independently verified as settled on-chain.
- Keep all live execution gates disabled until mainnet end-to-end verification.

## Architecture findings

### Message-signature authorization is not delegation

The current message-signature flow is authentication/consent only. It cannot authorize a backend to sign future transactions from the user's ordinary Ed25519 wallet.

### Generic Session Keys are not sufficient by themselves

A session key is useful only when the target on-chain program validates the session key and its scope on every execution. A generic session-key library does not add delegated authority to an ordinary wallet or to Jupiter by itself. A wallet/program execution layer must validate the session and invoke the swap instructions under a controlled PDA authority.

### Existing smart-wallet candidate is not currently production-eligible

LazorKit V2 documents session keys, action policies, spending caps, and a PDA vault. Its documentation states that V2 is deployed on Devnet while its V2 Mainnet deployment is pending. Its V1 Mainnet deployment is identified as unaudited / pre-audit in the project's public materials. Therefore neither version is approved for custody of QX user funds at this time.

The V2 smart-wallet model also uses a separate vault PDA that holds SOL and tokens. Funding that vault would move assets away from the user's ordinary wallet address. This is a material custody and user-experience change and must not happen without explicit informed approval and a production-ready audited Mainnet deployment.

### Direct ordinary-wallet delegation limitation

Solana transactions that spend native SOL from a normal wallet require that wallet's signature. SPL token delegate approvals do not grant authority over the wallet's native SOL and do not solve a fully automated SOL-funded buy flow. A delegated execution design therefore needs a supported on-chain smart-wallet/vault authority, or must retain per-transaction wallet signatures.

## Required decision before implementation

Do not implement or deploy a vault migration, smart-wallet onboarding, token-account creation, or rent-bearing setup until the product owner explicitly approves the exact funds flow and costs.

## Acceptance criteria for any future delegated execution

1. Mainnet program ID and deployed binary are independently verified.
2. Independent audit reports and all remediation evidence are reviewed for the exact deployed version.
3. Session creation is owner-authorized, short-lived, and revocable.
4. On-chain policy restricts allowed programs and swap paths, per-transaction spend, aggregate spend, token mints, and expiry.
5. Session cannot transfer assets to arbitrary recipients, change token authorities, approve unbounded delegates, or bypass limits through CPI.
6. The transaction fee payer and all fee transfers are explicit and bounded.
7. Jupiter swap execution is tested on Devnet with positive and adversarial cases, including oversized transactions and token-account setup behavior.
8. A controlled Mainnet test is signed by the owner and verifies actual swap settlement and exact QX fee receipt.
9. The QX live gate remains false until all criteria pass.

## Current safety posture

`SOLANA_QX_FEE_SETTLEMENT_READY` remains false.
`MANUAL_SOLANA_SWAP_ENABLED` remains false unless the settlement gate is true.
Automated trading and server-side signing/broadcast remain disabled.
No Render deployment or production branch change is authorized by this decision record.
