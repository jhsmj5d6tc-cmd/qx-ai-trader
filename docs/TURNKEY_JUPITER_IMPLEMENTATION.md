# QX Turnkey + Jupiter Integration

## Decision

Use Turnkey as the managed Solana signing provider for QX-generated trading wallets, and Jupiter Swap API v2 for swaps. QX website is the only control panel. This is a separate trading wallet per QX user; it is not the user's Phantom wallet and requires the user to fund its public address.

Turnkey's documented Jupiter integration describes the exact backend flow QX needs: build an unsigned Jupiter transaction, submit it to Turnkey for policy-checked signing, broadcast it, and verify finality. Turnkey parses Solana transactions and supports policy checks for programs, token mints, transfer amounts, and fee limits.

## Wallet provisioning

- Authenticate the QX user with the existing wallet-signature session.
- Create one Solana Ed25519 wallet in Turnkey for that QX user.
- Persist only: QX user ID, Turnkey organization/sub-organization and wallet/key references, public Solana address, provider, status, timestamps.
- Never persist an exportable seed/private key. Never send private-key bytes to the QX API.
- Use an idempotency key for wallet creation; after ambiguous provider failures, look up the wallet before retrying to avoid creating duplicates.
- Do not expose a copyable deposit address or QR code. The QX public key is an internal transaction destination only.

## User funding from connected Phantom

1. Connect Phantom and read its SOL balance using the selected Solana RPC. Display the balance on the dashboard.
2. Let the user enter the exact SOL amount to allocate to QX. Compute the maximum transferable amount after reserving an explicit network-fee buffer; reject zero, negative, non-finite, or over-balance values.
3. Resolve the authenticated user's active QX wallet address from the server-side ownership binding. Never accept an arbitrary destination supplied by the browser.
4. Build a native SOL System Program transfer from the connected Phantom public key to that QX wallet address. Show the amount and destination identity in Phantom's signing prompt; require the user's explicit signature for every transfer.
5. Submit and confirm the signed transfer. Verify the finalized transaction on-chain: expected sender, exact QX recipient, exact lamports, and successful status. Only then refresh/credit the QX trading balance.
6. On rejection, timeout, or ambiguous confirmation, show a pending/failed state and reconcile by transaction signature; never optimistically credit funds or blindly submit a duplicate transfer.
7. Return the user to the trading dashboard after confirmed funding. No manual address entry, QR scan, or copy/paste step.

A Phantom connection is not blanket authorization: the user signs each funding transfer. QX never receives Phantom private-key material.

## Credential separation and agent scope

QX runs an autonomous trading worker, so the worker must never use Turnkey root credentials. Turnkey's provisioning guidance requires a dedicated non-root agent identity with default-deny permissions and a signing ALLOW policy scoped to the exact QX wallet (wallet ID or wallet account address). Root credentials are for a separate administrative provisioning process only; they must not be placed in the worker environment or used for autonomous signing.

Before creating any signing policy, present its exact `effect`, `consensus`, and `condition` for human review and obtain explicit approval. The policy must be narrow enough for the actual Jupiter route instructions, must exclude raw-payload signing unless separately justified, and must deny arbitrary transfers, unknown programs, authority changes, token approvals, closes, delegates, and withdrawals. A simple broad Jupiter-program allowlist is not sufficient. After policy creation, list the full active policy set and review the combined effect. Do not create a policy or Turnkey wallet from this repository until the QX Turnkey organization, scoped credentials, wallet model, and exact policy have been approved.

Suggested architecture: an isolated provisioning/admin process uses admin credentials to create or bind the user's wallet and a non-root signer identity; the worker receives only the scoped non-root credential and a wallet reference. The worker must not receive root API keys or any exportable wallet secret.

## Signing architecture

1. Backend obtains Jupiter Swap API v2 order/build transaction for the QX trading wallet.
2. Backend decodes and validates the unsigned transaction; reject unexpected signers, unexpected writable accounts, unsupported instructions, excessive compute/priority fees, and unapproved mints.
3. Add QX's 50 bps fee instruction to the transaction before signing. The fee must be part of the same signed transaction and must be verified from the finalized transaction.
4. Send the unsigned transaction to Turnkey's Solana signing API using the wallet reference/address.
5. Turnkey's Solana policy must deny by default and validate the parsed transaction, not just the API request fields.
6. Broadcast the signed transaction and wait for finalized status.
7. Verify swap effects and QX fee transfer on-chain before marking the trade complete or updating P&L.

## Turnkey policy requirements

Create a per-user or per-wallet signing policy. At minimum:
- allow only the required Jupiter swap program and strictly required Solana programs (System, Compute Budget, SPL Token / Token-2022, Associated Token Account only where needed);
- restrict source and destination token mints to the configured trading universe;
- enforce per-trade input caps and cumulative spend limits;
- cap priority fees and rent/lamport transfers;
- enforce that the wallet's owner-controlled assets can only be transferred as part of an approved swap;
- enforce QX fee destination and exact 50 bps fee calculation, with a maximum fee cap;
- reject arbitrary System Program transfers, authority changes, token approvals, closes, delegates, and unknown programs/instructions;
- reject transactions whose required signer set is not exactly the expected QX wallet signer plus any explicitly approved fee payer;
- log policy version and decision for every signing request.

A simple program allowlist alone is not sufficient to prove buy/sell-only semantics. Policies must inspect transfer instructions and account relationships. Jupiter routes vary; policy must validate stable transaction invariants rather than a fixed instruction sequence. Test real routes across supported DEX paths before enabling production.

## Start / Stop semantics

- START is accepted only after a wallet exists, provider signing is healthy, fee settlement is configured, and all trading readiness checks pass.
- Persist a bot session with owner ID, wallet ID, strategy limits, and an idempotency/session generation.
- STOP flips the server-side session to stopped before returning success. The worker must check the active generation immediately before every signer request. No new signer request may be submitted after STOP is committed.
- STOP does not silently liquidate positions or move funds. Open assets remain in the QX trading wallet and can be withdrawn by the user.
- Restarting a stopped bot requires a new explicit START.
- A withdrawal is a separate explicit user action, with destination, amount, network fee and confirmation displayed before signing. The strategy worker has no withdrawal permission.
- Funding is also a separate user action signed by Phantom. The trading worker cannot initiate or redirect funding transfers.

## Required secrets / configuration (server only)

- Turnkey API public key and private key (or the supported delegated-auth configuration)
- Turnkey organization ID
- Turnkey sub-organization mapping strategy
- Turnkey wallet/key references stored per user in database (references are not secrets)
- Jupiter API key
- Solana RPC endpoint

Never expose provider credentials or service-role credentials to the browser. Do not paste them into chat.

## Implementation gates

1. Create a Turnkey sandbox project and confirm the account plan supports Solana wallet creation, signing, and policy enforcement.
2. Create one test wallet and verify its public address is an Ed25519 Solana address.
3. Sign a harmless Devnet transaction and verify the signature on-chain.
4. Verify policy rejects an arbitrary transfer, unknown program, unapproved mint, excessive spend, and wrong fee destination.
5. Verify Jupiter transaction signing against a supported environment. Do not assume Jupiter's public Swap API routes to Devnet; if it does not, use a controlled mainnet low-value test only after all policy tests and explicit approval.
6. Verify buy, sell, 0.50% fee settlement, transaction finality, duplicate-request protection, STOP race behavior, and withdrawal.
7. Only after all gates pass may QX expose live START.

## Funding receipt validation code

The branch includes `solana-funding.js` with exact decimal-SOL-to-lamports conversion, amount validation after a fee reserve, and a receipt verifier. The verifier consumes a `getSignatureStatuses` result and requires `confirmationStatus === 'finalized'`, `err === null`, and a matching slot from `getTransaction`; it checks the expected transaction signature, requires the Phantom sender to be the fee-payer signer, and accepts exactly one matching top-level System Program transfer with no inner System Program transfers. The focused tests are in `test-solana-funding.js`. This helper is not yet wired to an API endpoint or website action; it is a tested building block, not a live funding implementation.

## Current status

- Architecture documented on branch feature/qx-managed-trading-wallets.
- Existing QX server currently has no Turnkey integration or Turnkey credentials.
- Existing live Solana execution remains disabled.
- No real QX trading wallets have been created.
- No production service, database, or live wallet has been changed by this branch.


## Funding UX constraint (2026-12-16)

The user requires a direct in-site Phantom funding flow, not a visible deposit address. Show the connected Phantom SOL balance, allow the user to choose the transfer amount, request a Phantom signature for a transfer to the internally bound QX trading wallet, confirm it on-chain, refresh balances, and return to the dashboard. Do not add deposit-address, QR, or copy-address UI.


## QX deposit and withdrawal charges (2026-12-16)

- Phantom → QX trading wallet: **QX deposit fee = $0**. The user still pays Solana's network fee for the Phantom-signed transaction.
- QX trading wallet → user's destination: **fixed QX withdrawal fee = $1.00 USD per withdrawal**, separate from the 0.50% per-swap trading fee. Convert the $1.00 to SOL using a trusted fresh SOL/USD quote at withdrawal confirmation, round up to lamports, and show the USD fee, SOL equivalent, network-fee estimate, gross amount, and net amount before signing.
- Bind a short-lived quote (target 30 seconds) to the authenticated user, QX wallet, destination, amount, fee wallet and quote ID. Recompute/revalidate before signing; fail closed on stale/missing price data. Fee destination is server-configured, never browser supplied. Persist an idempotent fee/withdrawal ledger and verify both the net transfer and fee settlement at finality. Never charge twice on retry.
- Withdrawal is user-initiated only; the trading worker has no withdrawal permission. Reject a withdrawal that cannot cover the fee and network costs.


## Implementation progress (2026-12-16)

- Added `turnkey-solana-signer.js` using the official `@turnkey/sdk-server` and `@turnkey/solana` packages. It loads only server-side API credentials, selects the exact Solana CAIP-2 network, and signs V0 transactions remotely against the configured QX wallet address.
- The signer helper rejects malformed configuration, unexpected fee payer/signer, non-versioned transactions, already-signed input, and invalid signed output.
- Added `test-turnkey-solana-signer.js` and included it in `npm run check` and `npm test`.
- This helper is not yet wired into the execution worker or a live Jupiter adapter. No API credentials have been placed in Render, no Turnkey policy has been created, and no live transaction can be signed through QX at this stage.
- Before worker integration: verify the service user's API key file field names and encoding locally without sharing its contents; create and review the exact narrow Solana signing policy; then add an adapter that validates Jupiter instructions and fee settlement before invoking this signer. Keep the worker idle unless all required adapters and readiness checks pass.


## Repository inspection and wallet registry proposal (2026-12-16)

- Added `migration-qx-managed-wallets.sql` as a **proposal only**. It creates a server-only `private.qx_managed_wallets` registry with one Solana wallet per authenticated QX user, Turnkey wallet/account references, public address, and lifecycle status. It stores no private key or API credential; browser roles receive no table access. This migration has not been applied.
- Inspection confirms there is currently no `adapters/solana.js` or `adapters/bsc.js` in this branch. The existing generic worker therefore has no executable chain adapter to load. It also still decrypts legacy session secrets; that legacy flow must not be reused for managed wallets.
- The Turnkey signer helper is a building block only. It does not yet implement the full transaction policy checks (programs, mints, source/destination accounts, amounts, fee recipient and fee amount), wallet provisioning, user-to-wallet binding, or the Jupiter execution adapter.
- The existing company wallet shown in the Turnkey dashboard is not yet verified as a per-user managed wallet and must not be assigned to users until its wallet/account identifiers and signer policy are verified.
- Tests and CI have not yet been run for the latest signer and migration commits. No Render settings, production database, or live trading flags have been changed.


## Per-user signer selection (2026-12-16)

- Updated `createTurnkeySolanaSigner({ walletAddress })` to accept the wallet address selected by trusted server-side code from the authenticated user's managed-wallet registry. The address is checked against the transaction fee payer and required signer before remote signing.
- The explicit `walletAddress` argument takes precedence over the legacy single-wallet environment fallback. Never pass a browser/request-body address directly; resolve the authenticated user and active wallet record server-side first.
- Added a focused test case for selecting and signing with a second wallet address without changing global environment configuration.
- This change only makes the signer helper multi-wallet capable. It does not provision wallets, verify Turnkey wallet ownership/policies, remove legacy session-secret decryption from worker.js, or implement Solana execution. It is not ready for deployment or live funds.
- GitHub Actions returned no workflow runs for the latest commit; tests have not been executed in this environment.

## Per-user signer regression fix (2026-12-16)

- A source review found that `getTurnkeyConfig` already accepted a wallet-address override, but `createTurnkeySolanaSigner` did not forward a `walletAddress` argument. This meant the per-user signer test path would still fall back to the global environment address.
- Updated `createTurnkeySolanaSigner({ env, walletAddress, ... })` to pass the explicit address into configuration. The address is documented as server-side registry data only, never a request-body value.
- The existing test includes a second-wallet signer scenario. The code change is committed, but the test has **not** been executed in a Node environment yet; do not treat this as a passing test.

## Dependency audit remediation (2026-12-16)

- GitHub Actions initially stopped at `npm audit` before running tests: the old `@turnkey/sdk-server@1.5.x` dependency tree included vulnerable `elliptic` and `next/postcss` packages.
- Updated the direct SDK dependency range to `@turnkey/sdk-server@^8.11.0`, which is the current maintained SDK line documented by Turnkey and no longer in the affected old 1.x/3.3.1 range.
- A fresh CI run is required to verify the resolved tree and then execute `npm test` and `npm run check`. Do not interpret the earlier CI failures as test failures: those steps were skipped because the audit step failed first.
- The Turnkey SDK's documented Solana signing call passes the wallet address to `signTransaction(transaction, solanaAddress)`; the integration retains per-user address selection.

## CI verification after SDK upgrade (2026-12-16)

- GitHub Actions run `49689851062` completed successfully on commit `7fd43cd3de08405ffe506672f693bf123938a4b5`.
- Dependency installation passed.
- `npm audit --audit-level=moderate` passed.
- GitHub Actions run `49694485549` also passed on commit `36ce4df40f71e36eeb9aee82d914f93329c9e2a0`, including the trusted-notional tests and syntax checks.
- `npm test` passed, including the Turnkey signer tests.
- `npm run check` passed.
- This verifies the repository checks for this commit; it does not by itself verify a live Turnkey organization, wallet policy, funding flow, or on-chain swap.

## Canonical Solana Devnet network identifier correction (2026-12-16)

- Corrected the Devnet CAIP-2 value to Turnkey's documented exact identifier: `solana:EtWTRABZaY6iMfeYKouRu166VU2qa1wcaWoxPkrZBG`.
- The prior literal contained two character substitutions and would have sent Devnet signing requests to an invalid chain identifier.
- Added a regression assertion against the literal documented by Turnkey, rather than only comparing the config result to the same exported constant.
- Official reference: Turnkey's Solana signing examples list the Mainnet and Devnet CAIP-2 values and require the wallet address on every `signTransaction` call.

## Managed-wallet worker execution path (2026-12-16)

- Added `managed-wallet-registry.js`: resolves exactly one active Solana Turnkey wallet by the trusted QX `userId` from a claimed job. It rejects mismatched ownership, provider, network, status, malformed addresses, ambiguous results, and signer/address substitution.
- Added a service-role-only `qx_managed_wallet_get_for_execution(uuid,text)` RPC to the proposed registry migration. It returns registry metadata only; it never returns key material.
- Added a worker branch for `executionMode: 'managed_wallet'`. It passes the resolved Turnkey signer to the Solana adapter and does not call `qx_execution_session_get_secret` or decrypt a legacy session secret for that job. The existing durable prepare → broadcast-marker → broadcast → confirm/reconcile sequence is retained.
- Worker startup now initializes the resolver only when the Turnkey service-user API credentials are configured. The session encryption key is optional for managed-only execution; transaction-at-rest encryption remains required.
- Added tests for registry ownership/status/provider/address checks and the managed worker path. The CI workflow was updated to include the new registry tests.
- Queue integration was subsequently added through `migration-managed-wallet-execution-queue-v3.sql`, `POST /api/managed-trading/jobs`, and `adapters/solana.js`. The producer takes the owner from the verified wallet session and requires an allowlisted mint. The automated AI strategy is not yet connected to this queue; a live portfolio/position ledger and signal-to-job bridge remain outstanding.

## Managed-wallet path CI verification (2026-12-16)

- GitHub Actions run `49690333948` completed successfully on commit `1dc30432b177f368dcb1822ae3f801cb4cdbb216`.
- `npm install`, `npm audit --audit-level=moderate`, `npm test`, and `npm run check` all passed.
- This includes the new managed-wallet registry tests and the worker test proving managed-wallet jobs do not call the legacy session-secret RPC.
- The verification is code/test-level. The registry and queue-v2 migrations remain unapplied; no deployed worker is consuming jobs and no live trades have been processed.

## Owner identity alignment with the current website authentication (2026-12-16)

- Reviewed `server.js`: the current website authenticates a connected Phantom wallet through a signed challenge and keeps the verified public address in `req.walletSession.address`; the current request flow does not establish a Supabase `auth.users.id`.
- Corrected the managed-wallet registry identity from a Supabase user UUID to the verified Phantom owner address. This makes the mapping consistent with the authentication mechanism already present in the app.
- The worker now expects `ownerWallet` on a claimed managed-wallet job, and the resolver calls the service-role RPC with `p_owner_wallet`. The Turnkey-managed address remains a separate address and is the one used for signing.
- The proposed migration validates both addresses as Solana base58 public keys and maintains one managed Solana wallet per verified owner address.
- No Phantom private key or seed phrase is used or stored.

## Turnkey Solana wallet creation contract

- The official Turnkey `createWallet` activity returns a `walletId` and derived `addresses`; the SDK method is `turnkey.apiClient().createWallet(...)`.
- The Solana account parameters are `curve: CURVE_ED25519`, `pathFormat: PATH_FORMAT_BIP32`, derivation path `m/44'/501'/0'/0'`, and `addressFormat: ADDRESS_FORMAT_SOLANA`.
- The proposed registry now exposes `qx_managed_wallet_register`, callable only by `service_role`. It maps the verified Phantom owner address to one unique Turnkey wallet ID and Solana address, and refuses attempts to rebind an owner to a different wallet. Registrations are serialized per owner.
- The next provisioner step must call Turnkey, verify a completed activity and a valid Solana address, then call this RPC. A repeated create call must not blindly create a second wallet after an ambiguous Turnkey timeout; recovery/idempotency must be designed before wiring automatic provisioning.

- Added `turnkey-solana-wallet-activity.js` to construct the deterministic per-owner wallet name and the exact Solana account derivation parameters, and to parse only a completed `ACTIVITY_TYPE_CREATE_WALLET` response from the expected Turnkey organization. It rejects pending activities, organization mismatch, multiple returned addresses, and invalid Solana addresses.
- The helper does not call Turnkey itself or create a wallet on import. The authenticated `POST /api/managed-wallet/provision` route derives the owner only from the verified Phantom session, obtains a durable provisioning claim, calls `apiClient().createWallet(params)`, and registers the returned wallet. The request body cannot choose or override the owner or target address.
- The route returns only the QX-managed public address and provisioning state; it never returns API key material or signing secrets. It requires the server-side Turnkey service-user API credentials and the proposed Supabase migration.
- The Turnkey service user must be explicitly permitted to create wallets under Turnkey's deny-by-default policy engine. This route does not grant transaction-signing permissions; signing policy remains a separate security review.

## Website wallet provisioning and Phantom funding path (2026-12-16)

- Added a QX Trading Wallet panel to `index.html`. It appears after a Solana wallet is authenticated and calls `POST /api/managed-wallet/provision`; it shows a shortened QX address and its native SOL balance, not a copyable deposit-address workflow.
- Added an amount field and Phantom approval action. The browser asks the API to build a single-purpose native SOL transfer. The API chooses the recipient from the server-side registry, checks the sender's confirmed balance and a configurable fee reserve (`QX_SOLANA_FUNDING_FEE_RESERVE_LAMPORTS`, default 10,000 lamports), and records a one-time funding request before returning the unsigned V0 transaction.
- Phantom signs and broadcasts the transaction. The API credits no off-chain balance: it only marks the funding request confirmed after fetching the finalized transaction and verifying the exact sender, fee payer, recipient, lamport amount, sole top-level System Program transfer, slot, signature, and absence of inner instructions.
- The funding records and service-role-only RPCs are included in the proposed managed-wallet SQL migration. They are not applied to Supabase yet.
- The UI can ask to re-check a pending confirmation without sending another transfer. Changing the connected Phantom owner clears the displayed wallet and pending browser state.
- This path is SOL-only. Phantom pays the Solana network fee; QX does not charge a deposit fee. The 0.50% platform trading fee is separate and applies only to completed trades.
- The Turnkey service-user API key must be configured server-side in Render for provisioning, and that service user needs an explicit Turnkey policy permitting wallet creation. No transaction-signing policy is granted by this provisioning route.

## Managed Solana execution queue proposal

- Added `migration-managed-wallet-execution-queue-v3.sql` as a separate, unapplied migration. It defines the managed-only queue, idempotent enqueue RPC, network-scoped lease claim, prepare metadata persistence, durable pre-broadcast marker, finish, and reconciliation RPCs.
- Queue creation requires an active QX managed wallet and a signed Solana trading authorization last renewed within the preceding 120 minutes. The QX trading fee is fixed at 50 bps in the database; clients cannot set it.
- The worker now claims only networks for which an adapter is loaded, and the managed queue poll is explicitly restricted to Solana. It persists adapter-provided fee metadata with the prepared transaction and passes that metadata to both immediate confirmation and later reconciliation.
- The queue migration is still an unapplied proposal. The managed Solana adapter and authenticated enqueue route are now present, but the automatic AI strategy is not yet wired to create managed buy/sell jobs. No background worker is deployed, so this work does not start trading.
- The current `max_open_positions` value is used only as a conservative cap on outstanding queue jobs in this schema; it is not yet a verified count of on-chain token positions. A proper position ledger and risk reconciliation must be added before relying on that setting as a position limit.

## Website bot controls and STOP semantics

- Added authenticated website routes `GET /api/managed-trading/status` and `POST /api/managed-trading/control`, keyed only by the verified Phantom session address.
- Added START/STOP controls to the QX wallet panel. The existing signed trading-limits authorization is presented only after a QX wallet exists, and for a managed wallet it is always signed on Solana.
- START is intentionally unavailable unless `QX_MANAGED_TRADING_CONTROL_ENABLED=true` is explicitly configured after the queue, audited adapter, worker service, and policy checks are complete. It is not enabled in this branch or production.
- STOP marks queued and unbroadcast processing jobs failed, and the database refuses the broadcast marker unless both the START state and the 120-minute authorization are still active. A transaction that already crossed the durable broadcast boundary may still settle; STOP does not liquidate existing positions.
- The managed execution queue migration remains an unapplied proposal. Its outstanding-job count is a conservative queue cap, not a full token-position ledger.

## Managed Solana Jupiter adapter and exact fee proof (2026-12-16)

- Added `adapters/solana.js` for managed-wallet jobs. It builds Jupiter V2 transactions for buy/sell, signs through the injected Turnkey signer, broadcasts only after the worker's durable marker, and waits for finalized confirmation.
- BUY uses Jupiter's native-SOL wrapping path. The managed build helper permits only idempotent Associated Token Account creation for the QX wallet's expected WSOL/output mints, one exact System Program transfer from the QX wallet to the temporary WSOL account, one SyncNative instruction, and a cleanup that closes only that temporary WSOL account back to the QX wallet. It refuses any pre-existing WSOL account so cleanup cannot close previously held WSOL.
- SELL requires the input token account to exist and routes native SOL output directly to the QX wallet. Arbitrary setup, cleanup, tip, and other instructions remain rejected. Only legacy SPL Token and Token-2022 mint programs are accepted.
- The 0.50% buy fee is calculated on exact SOL input. The 0.50% sell fee is calculated on the guaranteed minimum SOL output after slippage, not the optimistic quote, to avoid charging more than realized proceeds; this can be slightly below 0.50% of the final output if execution beats the minimum.
- The adapter returns a structured fee-settlement proof. The worker requires the fee proof to match the prepared fee amount, recipient, payer, and native SOL mint before marking a trade confirmed. The database finish/reconciliation RPCs independently compare the proof to the metadata stored with the signed transaction.
- Adapter loading requires `SOLANA_QX_FEE_SETTLEMENT_READY=true` and the Turnkey service-user environment credentials. The website START and enqueue flags remain false by default. No Render worker has been created or deployed, and the managed-wallet and queue-v3 SQL migration have not been applied to Supabase.
- GitHub Actions run `49694298980` passed dependency audit, all tests (including managed Jupiter setup, managed adapter, funding, registry, and queue checks), and `npm run check`.

- The manually created dashboard wallet `QX Trading Wallet` (address beginning `EqSZ…`) is not used as a shared trading wallet for all customers. The website provisioner creates one distinct Turnkey wallet for each authenticated Phantom owner and records the owner-to-wallet mapping; the dashboard wallet remains separate unless explicitly assigned through a reviewed migration.

## Live order notional and token allowlist checks

- Added `solana-notional.js` to independently calculate the actual USD notional from raw token units and a fresh Jupiter Price V3 response. It rejects stale timestamps, excessive slot lag, missing price data, and amounts above the authorized `max_trade_usd` or `budget_usd`.
- The claimed job carries the authorization limits from the database; the worker does not trust browser-provided limits. The price proof is stored with the prepared transaction for later audit.
- The website enqueue endpoint requires `QX_MANAGED_TRADE_ENQUEUE_ENABLED=true` and an explicit comma-separated `QX_SOLANA_ALLOWED_TOKEN_MINTS` allowlist. The default allowlist is empty. The database separately checks the active 120-minute authorization, max trade, budget, slippage, and outstanding-job cap.
- These gates are still disabled in the current environment; they are implementation safeguards, not permission to start live trading.

- Queue v3 adds an idempotent USD budget reservation ledger keyed to the signed authorization. Each queued job reserves its declared notional; actual notional is independently verified before signing and must not exceed the reservation, per-trade limit, or authorization budget. Confirmed trades settle the reservation to actual spend; failed or stopped unbroadcast jobs release it. Submitted or ambiguous jobs retain their reservation until chain reconciliation.

- Authorization expiry is measured from `updated_at`, which advances on each new signed authorization. Budget reservations are scoped to that authorization generation, so a renewal starts a fresh budget window. Unresolved jobs remain recorded against their original generation until reconciled.

- The queue v3 migration also replaces the trading-authorization revoke RPC for Solana: revoking authorization changes the managed control state to STOPPED, cancels queued and unbroadcast jobs, and releases their budget reservations. A transaction already past the broadcast marker remains in reconciliation and is never silently retried.

- Website START and trade enqueue now share a multi-flag readiness gate: `QX_MANAGED_EXECUTION_SCHEMA_READY`, `QX_MANAGED_EXECUTION_WORKER_READY`, `QX_MANAGED_TRADING_CONTROL_ENABLED`, `QX_MANAGED_TRADE_ENQUEUE_ENABLED`, `QX_SOLANA_EXECUTION_ENABLED`, and `SOLANA_QX_FEE_SETTLEMENT_READY`, `QX_MANAGED_PORTFOLIO_RISK_READY`, `QX_MANAGED_DAILY_LOSS_READY`, and `QX_MANAGED_STRATEGY_READY` must all be explicitly set to `true`. None are enabled by this code change. This prevents a partially configured API or worker from exposing a START control.

## Remaining portfolio-risk work before any live activation

- The authorization `budget_usd` is enforced through per-generation reservations and actual-notional settlement. `max_trade_usd` and `max_slippage_bps` are enforced per job.
- `max_open_positions` now counts tracked non-zero token positions plus pending buys, using token balance deltas from finalized QX trades. External token transfers into the managed wallet are not yet synchronized into this ledger; cost basis, realized/unrealized P&L, and `max_daily_loss_usd` enforcement are still required before enabling live trading. The configured daily-loss limit is signed and stored, but it is not yet enforced by the execution queue; the website labels this limitation explicitly.
- No strategy loop is yet allowed to create jobs autonomously. The website enqueue API is a gated server-side entry point; it is not the AI strategy or a production worker.

- Queue v3 returns the job's token mint, side, and raw amount to the reconciler. The Solana adapter verifies the owner's pre/post token balances from the finalized transaction, and the database updates the position ledger only when the token delta matches the expected buy/sell direction and amount.

- Each queued job stores the exact authorization renewal timestamp that created it. If the user renews authorization before an unbroadcast job is claimed or reaches the broadcast marker, that stale job is failed and its reservation released; a new authorization does not silently revive old orders.

- Sell orders are restricted to the tracked QX position balance. A token deposited directly into a managed wallet from outside QX is not sellable through the bot until a separately verified position-sync process is implemented; this prevents untracked balances from corrupting position accounting.

- Added a website `RUN AI DRY-RUN` control in the QX wallet panel. It runs one Solana-only AI assessment and may save a simulated intent to the dry-run ledger; it never builds, signs, broadcasts, or moves funds. This is separate from START/STOP and remains available for pipeline testing while live readiness gates are false.

- START and enqueue additionally call the database worker-health RPC. The worker writes a heartbeat only after loading a valid Solana adapter and before claiming jobs; the heartbeat expires after 60 seconds. The worker reconciler handles one pending transaction per loop so a long reconciliation batch cannot starve health updates.

- Added `docs/RENDER_WORKER_SETUP.md` with the dedicated worker command, required secret names, activation gates, and graceful-shutdown behavior. The `npm run worker` script is available for a separate Render Background Worker. The service has not been created or deployed.

- The paper engine now enforces its configured daily-loss threshold against marked equity: it blocks new buys at or below the loss limit while still allowing sells and full exits. This is paper-only; it does not imply that live execution enforces the same rule.
