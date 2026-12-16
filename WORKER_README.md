# QX AI Trader — Managed Solana Execution Worker

## Current verified state

This branch contains a managed-wallet Solana execution path, but it is **not approved for live trading and is not deployed**.

- The queue schema is `migration-managed-wallet-execution-queue-v3.sql`. It is a proposal only and has **not** been applied to Supabase.
- The queue accepts Solana managed-wallet jobs only. It binds each job to the exact authorization renewal timestamp that created it, reserves budget, enforces the authorized maximum trade size and maximum open positions, and records confirmed token balances in a per-owner position ledger.
- `worker.js` implements durable claiming, encrypted signed-transaction persistence, a persisted broadcast boundary, no-blind-retry behavior, and finalized-transaction reconciliation.
- `adapters/solana.js` exists. It builds Jupiter Swap V2 transactions, signs with the user's QX-managed Turnkey wallet, simulates before broadcast, verifies the QX 0.50% SOL fee settlement, and checks the finalized token-balance delta.
- The managed build pins the swap instruction to Jupiter V6 and accepts only known exact-in route discriminators; its setup, WSOL wrapping, and cleanup instructions are separately constrained. Jupiter-provided address-lookup-table mappings are checked against confirmed on-chain table contents, and inactive or mismatched tables are rejected. The route account metas and upgradeable Jupiter program still require independent policy review. Adapter tests use mocked RPC/Jupiter responses; there has been no real Devnet integration or live-chain acceptance test.
- There is no BNB adapter.
- The website has a gated managed-job enqueue endpoint. **An autonomous live strategy loop is not connected to that endpoint yet.** Setting `QX_MANAGED_STRATEGY_READY=true` before that work is completed would be an unsafe operator assertion, not proof that the strategy exists.
- No queue migration has been applied, no Render worker has been deployed, and no live transaction has been sent.

A successful GitHub Actions run validates the repository tests and syntax only. It does not validate Supabase migration execution, Turnkey permissions, Jupiter mainnet behavior, or live trading.

## Main files

- `worker.js`: queue consumer, encrypted transaction persistence, broadcast boundary, reconciliation.
- `adapters/solana.js`: managed Solana transaction preparation, Turnkey signing, simulation, broadcast, and finalized receipt verification.
- `managed-wallet-registry.js`: maps the authenticated Phantom owner to that owner's QX-managed Turnkey wallet.
- `turnkey-solana-signer.js`: remote Turnkey signer; no plaintext private key is stored in the application database.
- `migration-managed-wallet-execution-queue-v3.sql`: queue, authorization-generation binding, budget reservations, open-position limits, and position ledger.
- `migration-foundation.sql` and `migration-qx-managed-wallets.sql`: authorization and managed-wallet foundation required by queue v3.
- `migration-paper-ledger.sql`: separate PAPER-only ledger and restart recovery.
- `test-worker.js`, `test-managed-solana-adapter.js`, and `test-managed-execution-queue-sql.js`: worker, adapter, and SQL contract tests.

## Environment

Keep all secrets in the private Render environment. Never paste keys, service-role tokens, or wallet secrets into chat, source files, logs, or the browser.

### API service

Required for the related managed-wallet/API paths:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `TURNKEY_ORGANIZATION_ID`
- `TURNKEY_API_PUBLIC_KEY`
- `TURNKEY_API_PRIVATE_KEY`
- `QX_SOLANA_ALLOWED_TOKEN_MINTS` (comma-separated mint allowlist; empty means no token is accepted)
- `QX_PAPER_AI_FILTER_ENABLED=true` (optional; API service only; requires `OPENAI_API_KEY` and gates paper buys on AI confidence/risk)
- `OPENAI_API_KEY` (optional; only required when the paper AI filter is enabled)

The API must keep all managed-execution gates false until each prerequisite is verified:

- `QX_MANAGED_EXECUTION_SCHEMA_READY`
- `QX_MANAGED_EXECUTION_WORKER_READY`
- `QX_MANAGED_TRADING_CONTROL_ENABLED`
- `QX_MANAGED_TRADE_ENQUEUE_ENABLED`
- `QX_SOLANA_EXECUTION_ENABLED`
- `SOLANA_QX_FEE_SETTLEMENT_READY`
- `QX_MANAGED_PORTFOLIO_RISK_READY`
- `QX_MANAGED_DAILY_LOSS_READY`
- `QX_MANAGED_STRATEGY_READY`

Keep `QX_MANAGED_DAILY_LOSS_READY=false` until realized/unrealized daily PnL is computed from verified position cost basis and enforced atomically by the queue. Keep `QX_MANAGED_STRATEGY_READY=false` until an autonomous strategy has been implemented, integrated with the per-user position/risk ledger, and tested. The current website enqueue route is not an autonomous strategy.

### Worker service

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `QX_TX_ENCRYPTION_KEY_V1` — base64-encoded 32-byte AES-256-GCM key.
- `TURNKEY_ORGANIZATION_ID`
- `TURNKEY_API_PUBLIC_KEY`
- `TURNKEY_API_PRIVATE_KEY`
- `SOLANA_RPC_URL` — use a trusted RPC provider.
- `JUPITER_API_KEY`
- `QX_FEE_WALLET_SOLANA`
- `QX_WORKER_ID` (optional)
- `QX_WORKER_POLL_MS` (optional; default 1200)
- `QX_WORKER_LEASE_SECONDS` (optional; default 120)
- `QX_RPC_TIMEOUT_MS` (optional; default 12000)

The worker loads the Solana adapter only when `QX_SOLANA_EXECUTION_ENABLED=true`. The adapter independently requires `SOLANA_QX_FEE_SETTLEMENT_READY=true` and Turnkey credentials. Do not enable these flags merely to make the worker claim jobs.

After a valid Solana adapter loads, the worker publishes a database heartbeat every 15 seconds. The website requires a heartbeat fresher than 60 seconds before enabling managed START or trade enqueue. `QX_MANAGED_EXECUTION_WORKER_READY=true` is an additional manual gate, not a substitute for the live heartbeat.

## Safety invariants

1. Never request, import, or store a user's Phantom seed phrase or private key. Phantom is the identity/funding wallet; the separate QX-managed Turnkey wallet is the trading wallet.
2. Never put Turnkey API private keys in source control, browser code, or a database row.
3. The managed adapter pins the main swap instruction to Jupiter V6 and known exact-in route discriminators, and validates setup/WSOL/cleanup instructions. This is not yet a complete independent audit of Jupiter route account metas or the upgradeable program. Do not loosen the program or instruction allowlist to make a quote work.
4. The adapter computes the transaction signature locally. The worker persists the signed transaction and signature, persists the broadcast marker, and only then broadcasts.
5. After the broadcast marker, ambiguous outcomes are reconciled against the exact stored signature. Never blindly submit the same or a replacement transaction after an uncertain broadcast.
6. A managed job is confirmed only with finalized chain evidence, the exact 50 bps QX fee transfer, and the expected owner/mint token-balance delta.
7. Authorization renewal does not revive queued jobs from an older authorization generation. Unbroadcast stale jobs are failed and their budget reservations released.
8. STOP cancels queued and pre-broadcast jobs. A transaction that crossed the broadcast boundary must be reconciled; STOP cannot reverse an already broadcast transaction.
9. Budget reservations, per-trade caps, max open positions, and position updates are enforced by the service-role SQL functions, not browser state.
10. Do not apply migrations, deploy the worker, or enable live execution until the owner explicitly approves those actions and the Devnet/security acceptance checks are complete.

## Test commands

```sh
npm install
npm test
npm run check
```

A green CI run is necessary but not sufficient for live readiness.
