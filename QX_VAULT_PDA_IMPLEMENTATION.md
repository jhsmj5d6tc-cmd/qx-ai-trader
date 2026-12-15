# QX Vault PDA — implementation contract

Status: architecture approved by the product owner; implementation and deployment are NOT complete.
Target branch: `feature/qx-vault-pda`.

## Product flow

1. User connects Phantom and proves wallet ownership with a wallet signature.
2. UI derives and displays the user's deterministic QX vault address and explains that assets deposited there are held by the QX on-chain program, not in the Phantom wallet's ordinary spendable balance.
3. User explicitly signs a transaction to initialize the vault and deposit a user-selected amount. No deposit is triggered by connecting a wallet.
4. User explicitly signs a separate session-authorization transaction. The session public key is generated for this user and its private key is held by a managed KMS/HSM signer; never request or store the Phantom seed phrase/private key.
5. The worker can submit only bounded QX-router instructions. QX's program validates the session and signs for the vault authority PDA with `invoke_signed`.
6. STOP first disables worker dispatch and revokes the on-chain session. Withdrawals go only to the recorded owner wallet. Any automatic liquidation on STOP must be a separately specified, bounded action; it must not be silently assumed.
7. UI shows the on-chain vault SOL and supported token balances, session status, fee history, and withdrawal destination.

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
