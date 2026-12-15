# QX Vault PDA — implementation contract

Status: architecture approved by the product owner; implementation and deployment are NOT complete.
Target branch: `feature/qx-vault-pda`.

## Product flow and single-page UX

1. User connects Phantom and proves wallet ownership with a wallet signature.
2. On the same QX trading page, display the connected Phantom SOL balance and a SOL amount slider with a numeric amount field. Slider maximum is the currently spendable Phantom SOL minus a clearly displayed network-fee reserve; it must never permit spending the whole wallet balance.
3. The user chooses the exact SOL deposit amount. Show a pre-confirmation summary: deposit amount, estimated network/rent costs, destination QX vault address, and that deposited funds are held in the QX program vault while trading (not in Phantom's ordinary spendable balance). Connecting alone never moves funds.
4. User explicitly signs the vault initialization/deposit transaction in Phantom. After on-chain confirmation, remain on the same QX page and refresh both balances: Phantom available SOL and QX vault SOL. Show the transaction link/status.
5. User explicitly signs a separate session-authorization transaction. The session public key is generated for this user and its private key is held by a managed KMS/HSM signer; never request or store the Phantom seed phrase/private key.
6. The worker can submit only bounded QX-router instructions. QX's program validates the session and signs for the vault authority PDA with `invoke_signed`.
7. On STOP, halt new worker dispatch immediately and revoke the on-chain session before any further trade can execute. Then attempt to sell every token position held in this user's QX vault into SOL, not merely positions opened by the current bot run, subject to supported-mint and safe-route checks. Do NOT automatically withdraw or transfer funds to Phantom. Show each token's amount and liquidation result.
8. If any token cannot be sold (no safe route, temporary liquidity/RPC failure, unsupported mint, or other execution error), the default is to leave it safely in the user's QX vault and record it in a per-owner pending-liquidation ledger keyed to the connected wallet's public key. The product may offer an optional recovery path that transfers such unsold tokens to a dedicated QX-owned recovery wallet, but ONLY after the user has explicitly approved that custody transfer in Phantom and has been shown the exact token, amount, destination address, and recovery terms. Never silently transfer user assets to a QX-controlled wallet. The recovery wallet must maintain segregated per-owner accounting (no commingling in the ledger), immutable deposit/withdrawal/sale records, and a claim payable to the original recorded wallet. When QX later sells recovered tokens, credit the net realized SOL to that owner's claim balance and allow withdrawal only to the original wallet or a newly verified owner-approved destination. If the user does not opt in to the recovery transfer, the tokens remain in the user's vault and appear as pending when that same wallet reconnects. Never mark an unsold position as liquidated or a claim as paid before on-chain confirmation.
9. After liquidation attempts, keep SOL proceeds in the user's QX vault until the user chooses the exact SOL amount to withdraw using a slider/numeric field on the same page and explicitly approves the withdrawal transaction in Phantom. The withdrawable maximum is confirmed spendable vault SOL minus required network/rent reserve. The user may withdraw all or part; any remainder stays in the QX vault. Separately show any proceeds from the optional QX recovery wallet as a claim balance, and let the user withdraw that claim only to the original recorded wallet (or a newly verified owner-approved destination) after QX has actually sold the recovered tokens. Refresh balances only after the relevant on-chain transaction is confirmed.
10. UI stays on the same QX page throughout; Phantom may open its signing/approval sheet and return to QX after approval. Show Phantom SOL, user's QX vault SOL/token balances, pending-liquidation count and details, optional QX recovery-wallet claim balance, session status, liquidation status, fee history, selected withdrawal amount, and withdrawal destination.
11. If a transaction fails or its confirmation is ambiguous, show pending/failed state and reconcile its signature before retrying; never silently repeat a deposit, liquidation, or withdrawal.

## On-chain account model

- `VaultState`: program-owned PDA derived from `[b"qx-vault", owner]`; stores owner, vault-authority bump, active session, nonce, and initialization/version fields.
- `VaultAuthority`: deterministic PDA derived from `[b"qx-vault-authority", owner]`; signs token-program/Jupiter CPIs. It is not a user keypair.
- Token accounts: canonical ATAs owned by `VaultAuthority`; only explicitly supported token programs and mints are accepted.
- Native SOL: held by the authority PDA as a System Program-owned, zero-data PDA account, with creation and transfer paths explicitly tested. Do not confuse the program-owned state PDA with the SOL custody account.
- `SessionState`: program-owned PDA tied to the vault; stores session pubkey, expiry slot, allowed router/program scope, allowed input/output mints, per-trade input ceiling, aggregate input ceiling/counter, max slippage, and active/revoked state.
- A unique nonce or monotonic sequence is checked and incremented for each successful execution to prevent replay.

Every PDA must be re-derived and checked on-chain using canonical bumps. Never trust a caller-supplied PDA address or bump. Only the QX program may sign for its vault authority PDA.

## Required instructions

- `initialize_vault`: owner signer; initializes vault state and authority account.
- `deposit_sol` / `deposit_token`: owner signer; explicit amount; destination must be this owner's vault authority/ATA.
- `create_session`: owner signer; sets a session public key and all bounded policy fields. Reject zero/overly broad limits, unsupported mints/programs, and unreasonable expiry.
- `revoke_session`: owner signer; immediate on-chain invalidation.
- `execute_swap`: session signer; verify vault owner binding, session active and unexpired, nonce, allowed mints, per-trade and aggregate input caps, slippage ceiling, Jupiter program ID, route data/account metas, and all token-account authorities. Invoke the pinned Jupiter program only through QX and sign with the validated vault-authority PDA.
- `withdraw_sol` / `withdraw_token`: owner signer only; destination must equal the recorded owner wallet or an explicitly owner-approved destination. No session key may withdraw or change destination.
- Optional `close_vault`: owner signer only, after session revocation and zero balances.

## Fee and execution rules

- QX fee is fixed at 50 bps (0.50%) and settled atomically in the same successful swap transaction.
- Fee base is the actual input amount for input-side charging, or actual measured output delta for output-side charging; never charge pre-existing balances.
- Fee recipient is fixed to `5QC95swKERfFsRCj3pD7eqP3WqEcuq1L2kEZafJRhPtj` in program constants/config controlled by the program authority; caller cannot override it.
- Failed swaps must roll back fee and token movements atomically.
- No daily-loss limit is introduced. Session expiry, per-trade input ceiling, and aggregate authorized-spend ceiling are authority boundaries, not a daily loss cap.
- ATA creation is programmatic/idempotent where supported. Its rent payer and refund destination must be explicit and bounded; do not let a session drain the vault through repeated account creation.
- Start with classic SPL Token and a narrow audited Jupiter route set. Token-2022, arbitrary route programs, arbitrary CPI, arbitrary SOL transfers, and unlimited approvals are out of scope until separately reviewed.

## Security and release gates

- Generate a real QX program keypair and replace the System Program placeholder only after the program source/interface stabilizes. The placeholder `11111111111111111111111111111111` is not deployable as QX.
- Add unit tests for PDA derivation, owner isolation, session expiry/revocation, nonce replay, per-trade and aggregate caps, mint/program allowlists, fee arithmetic/settlement, deposits/withdrawals, ATA rent handling, and adversarial account substitution.
- Add local validator integration tests for complete SOL/token swaps, failed CPI rollback, STOP/revoke, withdrawal, and multiple users.
- Add Devnet deployment and independent on-chain balance/fee verification.
- Obtain an independent security audit of the complete custody/session/CPI/fee implementation before Mainnet.
- Keep all server-side signing, worker execution, and UI live-trading flags disabled until deployment, integration tests, audit, and production configuration are verified.
- Never claim live trading is ready based only on compilation or CI.
