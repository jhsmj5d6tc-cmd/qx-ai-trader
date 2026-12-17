# QX AI TRADER

QX AI Trader is a development-stage trading dashboard and API for market analysis, wallet authentication, risk configuration, and paper-trading workflows across Solana and BNB Chain.

## Current implementation status

- Wallet ownership authentication uses one-time challenges and wallet signatures.
- Trading authorization is separate from basic wallet authentication and is stored through Supabase RPCs.
- AI budget reservations and settlement are stored through Supabase RPCs.
- The server now exposes authenticated paper-account, quote, simulated-order, order-history, stop, and resume endpoints. The paper ledger is persisted through a versioned Supabase RPC migration.
- The paper engine simulates fills, slippage, virtual fees, positions, cash, realized/unrealized P&L, idempotency, per-trade limits, open-position limits, stop-loss/take-profit signals, and a daily-loss halt.
- The dashboard includes a separate PAPER / DEMO panel. Live-trading authorization controls are hidden during the demo phase.
- The execution worker includes encrypted session/transaction handling, a durable pre-broadcast marker, and reconciliation guards.
- GitHub Actions runs the worker safety tests and JavaScript syntax checks.

## Important: live trading is not enabled

This repository does **not** currently contain audited Solana or BNB Chain execution adapters. The worker intentionally refuses to claim jobs unless both adapters are present and pass its interface checks. The server also reports server-side signing and broadcasting as disabled.

Do not treat a successful CI run, wallet connection, or trading authorization as evidence that a real trade can execute. No production trade should be enabled until:
1. The Supabase schema and all RPC migrations have been reviewed and applied to the dedicated QX AI Trader project.
2. Queue/session schema and worker RPCs are complete and integration-tested.
3. Solana and BNB adapters are implemented against pinned SDK versions and reviewed for transaction-level policy enforcement.
4. Devnet/testnet, revocation, stale-job, duplicate-submit, and reconciliation tests pass.
5. An independent security review is complete.

## Supabase migrations

- `migration-foundation.sql` is a **review-only proposal** for the current API's budget, authorization, and dry-run RPCs.
- `migration-reconciliation.sql` is a **review-only proposal** for selected execution reconciliation and session proof RPCs. It assumes execution tables already exist.
- `migration-paper-ledger.sql` is a **review-only proposal** for the persistent demo ledger and versioned compare-and-swap RPCs. It has not been applied or integration-tested.
- No migration file has been applied or validated against the live Supabase schema. The worker queue/session tables and all worker RPCs are not yet provisioned by these files.
- Apply nothing until the SQL has been reviewed against the dedicated project's live schema and a backup/rollback plan is ready.

## Environment

Configure secrets only in the relevant private hosting environment. Never paste service-role keys, API keys, wallet private keys, or seed phrases into chat or commit them to Git.

The API requires its configured Supabase and AI-provider environment variables. The worker additionally expects:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `QX_SESSION_ENCRYPTION_KEY_V1` (base64-encoded 32-byte key)
- `QX_TX_ENCRYPTION_KEY_V1` (base64-encoded 32-byte key)
- `QX_WORKER_ID` (optional)
- `QX_WORKER_POLL_MS` (optional; default 1200)
- `QX_WORKER_LEASE_SECONDS` (optional; default 120)
- `QX_RPC_TIMEOUT_MS` (optional; default 12000)

Execution enable flags must remain unset/false until the corresponding audited adapters and their integration tests are complete.

## Local checks

```sh
npm install
npm test
npm run check
npm start
```

Run the worker only after its database schema and audited adapters have been installed and reviewed:

```sh
npm run worker
```

## Project direction

The agreed delivery order is **demo/paper trading first, real trading later**. See [`DEMO_READINESS.md`](./DEMO_READINESS.md) for the demo scope, acceptance checks, and remaining blockers. The paper-trading engine and authenticated API/UI are implemented on the review branch, but they remain unavailable until the paper-ledger migration is reviewed and applied to the dedicated Supabase project and a deployed API version is verified. Demo quote/fill behavior still needs integration testing and acceptance testing. The current branch is not a production-ready live trading release.
