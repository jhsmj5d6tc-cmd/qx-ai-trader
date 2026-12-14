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

## Current repository blockers

- Current `/api/ai/internal-dry-run` and `/api/solana/dry-run` record a dry-run intent only; they do not provide a complete virtual portfolio, fill simulator, positions, or P&L ledger.
- Current market scanner and AI analysis are advisory/discovery components. The internal analysis intentionally hides token identity from the browser.
- `migration-foundation.sql` is a review-only proposal for API budget/authorization/dry-run RPCs, not a demo portfolio ledger.
- `migration-reconciliation.sql` assumes execution queue/session tables already exist.
- No live Solana or BNB adapters are present. The execution worker remains fail-closed.
- Neither SQL proposal has been applied or validated against the live Supabase project.

## Environment prerequisites to verify (do not paste secrets into chat or Git)

- Dedicated QX AI Trader Supabase URL and service-role key in the server's private environment.
- OpenAI API key and an intentionally small monthly AI budget.
- Correct fee-wallet configuration only if the existing dry-run-intent audit route is retained; simulated ledger accounting should not transfer or collect a real fee.
- Hosting service configured to deploy the intended review branch only after the user approves the deployment workflow.
