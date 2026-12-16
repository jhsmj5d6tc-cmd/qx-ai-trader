# Render background worker setup (not deployed)

The QX execution queue needs a long-running Render Background Worker. The API and UI are separate services; do not run `worker.js` inside the public API web process.

## Worker service

- Repository: `https://github.com/jhsmj5d6tc-cmd/qx-ai-trader`
- Branch: `feature/qx-managed-trading-wallets`
- Runtime: Node
- Build command: `npm install`
- Start command: `npm run worker`
- Region: keep it aligned with the existing QX API service (currently Oregon).
- Service type: Background Worker; no inbound HTTP port or public URL is required.
- Choose the plan in Render Dashboard after reviewing the current price. Do not assume the existing free web/static plans apply to workers.

## Required environment variables

Set these as Render secret environment variables on the worker. Never paste their values into chat or commit them to Git.

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `QX_TX_ENCRYPTION_KEY_V1`
- `TURNKEY_ORGANIZATION_ID`
- `TURNKEY_API_PUBLIC_KEY`
- `TURNKEY_API_PRIVATE_KEY`
- `SOLANA_RPC_URL`
- `JUPITER_API_KEY`
- `QX_FEE_WALLET_SOLANA`

Optional legacy-only variable:

- `QX_SESSION_ENCRYPTION_KEY_V1` is only needed for legacy session-secret jobs; managed-wallet jobs do not fetch or decrypt those secrets.

## Activation gates

Do not enable these yet. The database migration, Turnkey policy, portfolio P&L ledger, daily-loss enforcement, and autonomous strategy still need final verification.

- Keep `QX_SOLANA_EXECUTION_ENABLED=false`.
- Keep `SOLANA_QX_FEE_SETTLEMENT_READY=false`.
- Keep `QX_MANAGED_EXECUTION_WORKER_READY=false` on the API until the worker is deployed and its heartbeat is visible.
- Keep `QX_MANAGED_EXECUTION_SCHEMA_READY=false` until the reviewed SQL migrations are applied.
- Keep `QX_MANAGED_PORTFOLIO_RISK_READY=false`, `QX_MANAGED_DAILY_LOSS_READY=false`, and `QX_MANAGED_STRATEGY_READY=false` until those controls are implemented and tested.
- The API independently checks the worker heartbeat; setting the environment flag alone cannot make a missing worker ready.

The worker handles SIGTERM/SIGINT by stopping new claims and finishing the current reconciliation or job before exiting. It writes a database heartbeat only after a valid Solana adapter is loaded.

**This file is setup documentation only. No Render service was created, configured, or deployed by this change.**
