# QX Vault PDA — implementation contract

Status: architecture approved by the product owner; partial scaffold only. SOL vault deposits/withdrawals, trading-session state, separate recovery permission state, and per-mint recovery allowlist management are present in source. Swap execution, token custody, recovery execution, fee settlement, UI/worker integration, deployment, and audit are NOT complete.
Target branch: `feature/qx-vault-pda`.

## Product flow and single-page UX

1. User connects Phantom and proves wallet ownership with a wallet signature.
2. On the same QX trading page, display the connected Phantom SOL balance and a SOL amount slider with a numeric amount field. Slider maximum is the currently spendable Phantom SOL minus a clearly displayed network-fee reserve; it must never permit spending the whole wallet balance.
3. The user chooses the exact SOL deposit amount. Show a pre-confirmation summary: deposit amount, estimated network/rent costs, destination QX vault address, and that deposited funds are held in the QX program vault while trading (not in Phantom's ordinary spendable balance). Connecting alone never moves funds.
4. User explicitly signs the vault initialization/deposit transaction in Phantom. After on-chain confirmation, remain on the same QX page and refresh both balances: Phantom available SOL and QX vault SOL. Show the transaction link/status.
5. User explicitly signs a separate session-authorization transaction. The session public key is generated for this user and its private key is held by a managed KMS/HSM signer; never request or store the Phantom seed phrase/private key.
6. The worker can submit only bounded QX-router instructions. QX's program validates the session and signs for the vault authority PDA with `invoke_signed`.
7. On STOP, immediately stop the strategy loop and reject all new buy/open-position instructions. Revoke the trading session. Then attempt to sell every token position held in this user's QX vault into SOL, not merely positions opened by the current bot run, subject to supported-mint, liquidity, route, and slippage checks. Do NOT transfer tokens or SOL to any QX-company wallet, do NOT create a company custody/claim ledger, and do NOT automatically withdraw to Phantom.
8. If any token cannot be sold, it remains in the same user's QX vault under that user's vault authority. Notify the user and show the mint, amount, and failure reason. A separate recovery worker continues bounded sell-only retries after STOP and while the user is offline; this worker is independent of the strategy bot. To make this possible without leaving buy/trading authority active, the owner must explicitly authorize a separate, narrowly scoped recovery permission in Phantom: sell-only, limited to the user's existing vault token balances, supported mints/routes only, strict slippage ceiling, no deposits, no buys, no arbitrary transfers, no withdrawal, and a finite expiry. The recovery worker may convert those remaining tokens only into SOL inside the same user's QX vault. If permission expires or is revoked, stop retries and leave assets safely in that vault. Do not mark a token sold until its on-chain swap is confirmed.
9. SOL proceeds remain in the user's QX vault. The user chooses the exact SOL amount to withdraw with the same-page slider/numeric input and explicitly approves the withdrawal in Phantom. No automatic payout, company wallet, or third-party custody is used. Refresh Phantom and QX vault balances only after confirmed transactions.
10. UI stays on the same QX page throughout; Phantom may open its signing/approval sheet and return to QX after approval. Show Phantom SOL, the user's QX vault SOL/token balances, pending-liquidation count and details, separate trading/recovery permission status and expiry, liquidation status, fee history, selected withdrawal amount, and withdrawal destination.
11. If a transaction fails or its confirmation is ambiguous, show pending/failed state and reconcile its signature before retrying; never silently repeat a deposit, liquidation, or payout. Recovery retries must be idempotent and bounded, with backoff and explicit reasons for tokens that remain unsold.

## On-chain account model

- `VaultState`: program-owned PDA derived from `[b"qx-vault", owner]`; stores owner, vault-authority bump, active session, nonce, and initialization/version fields.
- `VaultAuthority`: deterministic PDA derived from `[b"qx-vault-authority", owner]`; signs token-program/Jupiter CPIs. It is not a user keypair.
- Token accounts: canonical ATAs owned by `VaultAuthority`; only explicitly supported token programs and mints are accepted.
- Native SOL: held by the authority PDA as a System Program-owned, zero-data PDA account, with creation and transfer paths explicitly tested. Do not confuse the program-owned state PDA with the SOL custody account.
- Trading session and recovery permission are distinct authorities. Revoking the trading session on STOP must not implicitly revoke an owner-approved recovery permission.
- Recovery permission stores a separate recovery signer, finite expiry, strict maximum slippage, and active/revoked state in the user's vault state. Each allowed mint is separately owner-approved in a PDA derived from [b"qx-recovery-mint", owner, mint]; revocation closes that allowlist entry back to the owner.
- A unique nonce or monotonic sequence is checked and incremented for each successful trading execution to prevent replay. Recovery executions must also use idempotent request IDs and bounded retry policy.

Every PDA must be re-derived and checked on-chain using canonical bumps. Never trust a caller-supplied PDA address or bump. Only the QX program may sign for its vault authority PDA.

## Required instructions

- `initialize_vault`: owner signer; initializes vault state and authority account.
- `deposit_sol` / `deposit_token`: owner signer; explicit amount; destination must be this owner's vault authority/ATA.
- `create_session`: owner signer; sets a session public key and all bounded policy fields. Reject zero/overly broad limits, unsupported mints/programs, and unreasonable expiry.
- `revoke_session`: owner signer; immediate on-chain invalidation.
- `configure_recovery` / `revoke_recovery`: owner signer; configure or immediately revoke a separate recovery signer, expiry, and maximum slippage (hard-capped at 500 bps in the current scaffold).
- `allow_recovery_mint` / `revoke_recovery_mint`: owner signer; add/remove exact mint addresses from the recovery allowlist.
- `execute_swap`: session signer; verify vault owner binding, session active and unexpired, nonce, allowed mints, per-trade and aggregate input caps, slippage ceiling, Jupiter program ID, route data/account metas, and all token-account authorities. Invoke the pinned Jupiter program only through QX and sign with the validated vault-authority PDA.
- `execute_recovery_sell` (NOT IMPLEMENTED): recovery signer only; must sell an existing vault token balance into SOL only, enforce the separate recovery permission and exact mint allowlist, reject buy/withdraw/transfer instructions, enforce the slippage ceiling, and keep all proceeds in the same user's vault.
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
