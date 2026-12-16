# QX AI Trader — Demo-first delivery plan

## Product decision

Deliver a paper-trading/demo release first. Real-money execution remains out of scope and disabled until the demo release has passed its acceptance checks and a separate security review.

## Phase 1 — demo release

### User-facing scope
- Connect a wallet only to identify the demo account; never request a seed phrase or private key.
- Show a persistent DEMO / PAPER TRADING label wherever simulated activity is shown.
- Read-only public wallet balance may be displayed, but it is not demo capital and must never be represented as funds available to the simulator.
- Give each demo account a virtual USD starting balance, with a clear reset action and audit trail.
- Display live market snapshots with source and observation timestamp.
- Generate AI analysis as advice only. A BUY/HOLD result is not itself an order.
- Simulate buys and sells against a documented price snapshot/slippage model. No transaction construction, signing, broadcast, token approval, or chain spending.
- Persist simulated orders, fills, positions, fees, equity, realized/unrealized P&L, and daily drawdown.
- Enforce budget, per-trade cap, max open positions, stop-loss, take-profit, and daily-loss rules on the server, not only in browser code.
- Make duplicate requests idempotent and record why a simulated order was rejected.
- Provide a stop control that halts new simulated orders and preserves the ledger.

### Backend and database work
- Create a reviewed, versioned demo-ledger migration for accounts, settings, simulated orders/fills, positions, and daily risk snapshots.
- Scope every row and RPC to the authenticated wallet/session; use service-role-only database functions.
- Implement server-side quote/snapshot validation, stale-data rejection, price freshness checks, and deterministic fill calculations.
- Add API endpoints for demo account creation/reset, settings, status, order simulation, open positions, trade history, and stop/resume.
- Never reuse the execution-worker queue as a paper-trading ledger.

### Acceptance checks
- A demo buy/sell never calls a chain signing or broadcast method.
- The ledger remains correct after reload/restart and concurrent duplicate requests.
- P&L, fees, equity, open positions, and daily loss reconcile from recorded fills.
- Risk limits are enforced server-side and tested at boundary values.
- STOP prevents new simulated orders immediately.
- UI labels simulated balances and results as virtual/demo, never as real wallet funds.
- CI covers unit tests, API tests, SQL contract checks, and JavaScript syntax.

## Phase 2 — real trading (separate release)

Do not start this phase until Phase 1 acceptance checks pass. It requires pinned and audited Solana and BNB execution adapters, explicit chain-specific session authorization/revocation proofs, transaction decoding and policy enforcement, testnet/devnet integration tests, reconciliation and stale-job recovery tests, independent security review, production monitoring, and explicit owner approval.

## Implemented on the review branch

- Deterministic PAPER engine with virtual balances, simulated buy/sell fills, slippage, virtual fees, idempotency, positions, realized/unrealized P&L, risk caps, stop/resume, stop-loss/take-profit signals, and daily-loss halt.
- PAPER API and ledger migration are separate from the live execution queue. The paper ledger migration is review-only and has not been applied to Supabase.
- Optional AI filter for automated PAPER entries. It accepts only a matching Solana candidate with confidence at least 75 and non-HIGH risk when `QX_PAPER_AI_FILTER_ENABLED=true`. It never creates a live execution job.
- Website includes a one-shot Solana AI dry-run control. It stores a simulated intent only and explicitly reports that no signing, broadcast, or funds movement occurs.
- Per-user QX-managed Turnkey wallet provisioning, managed-wallet registry, website authorization/START/STOP controls, and a gated Solana job-enqueue API.
- Managed Solana adapter uses Jupiter Swap V2 `/build`, Turnkey remote signing, simulation, a 0.50% native-SOL QX fee, finalized transaction confirmation, and token-balance-delta proof. The Jupiter program and exact-in route discriminators are allowlisted; lookup tables are fetched from confirmed chain state before compiling.
- Queue v3 adds per-generation budget reservations, per-trade and slippage caps, maximum open positions, tracked-position sell limits, exact finalized position deltas, authorization-generation binding, stop/revocation gates, durable broadcast markers, reconciliation, and a live-worker heartbeat.
- CI has passed for multiple individual review-branch commits, including worker, paper, managed Solana adapter, queue, and lookup-table tests. Always check the latest branch run before treating the branch as green.

## Current repository blockers

- The autonomous live strategy loop is not connected to the managed job queue. The website enqueue API is only a gated server-side entry point, not an autonomous buy/sell strategy.
- The configured daily-loss, stop-loss, and take-profit values are signed and stored, but live P&L/cost-basis and automatic-exit enforcement are not complete. The website readiness gate keeps live START disabled until these protections are implemented and verified.
- The position ledger tracks QX-confirmed buys/sells only. External token deposits into a managed wallet are not synchronized and cannot be sold by the bot until a verified position-sync process exists.
- Jupiter route account metas and the upgradeable Jupiter program still require independent policy/security review. Adapter tests use mocked RPC/Jupiter responses; there has been no real Devnet integration or live-chain acceptance test.
- There is no BNB execution adapter.
- `migration-foundation.sql`, `migration-qx-managed-wallets.sql`, `migration-managed-wallet-execution-queue-v3.sql`, and `migration-paper-ledger.sql` are review-branch proposals. They have not been applied or validated against the live Supabase project.
- No Render background worker has been deployed for this queue. The API checks a database-backed heartbeat and will not enable START without a fresh worker heartbeat and all readiness gates.
- The review pull request remains draft. No production deploy, database migration, or real transaction has been performed.

## Environment prerequisites to verify (do not paste secrets into chat or Git)

- Dedicated QX AI Trader Supabase URL and service-role key in the server's private environment.
- OpenAI API key and an intentionally small monthly AI budget.
- Correct fee-wallet configuration only if the existing dry-run-intent audit route is retained; simulated ledger accounting should not transfer or collect a real fee.
- Hosting service configured to deploy the intended review branch only after the user approves the deployment workflow.
