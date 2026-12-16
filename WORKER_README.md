QX AI TRADER - EXECUTION WORKER

STATUS
This is a safety-first queue worker and reconciliation loop. It is NOT a live trading adapter.
It claims only jobs for networks whose adapter is loaded and enabled. A Turnkey-backed Solana adapter is now present, but it is DEVNET ONLY and is not production-ready: the execution queue/session RPC schema, trusted swap builder, and full instruction-policy validation are still required. BNB remains disabled.

FILES
- worker.js: Supabase queue consumer, AES-256-GCM secret/transaction encryption, durable broadcast boundary, no-blind-retry behavior, chain reconciliation.
- adapters/solana.js: TurnkeySigner-backed Solana transaction signer and RPC broadcaster, hard-limited to Devnet.
- test-solana-adapter.js: mocked signing, broadcast, confirmation, and wallet-mismatch tests.
- test-worker.js: local safety tests using mock RPC/adapters.
- package.json: API/worker scripts and declared runtime dependencies. Run `npm install` before starting the API; the worker's core loop uses Node built-ins.

ENVIRONMENT (set only in the worker's private environment)
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
QX_SESSION_ENCRYPTION_KEY_V1  (base64-encoded 32-byte key)
QX_TX_ENCRYPTION_KEY_V1       (base64-encoded 32-byte key)
QX_WORKER_ID                  (optional)
QX_WORKER_POLL_MS             (optional; default 1200)
QX_WORKER_LEASE_SECONDS       (optional; default 120)
QX_RPC_TIMEOUT_MS             (optional; default 12000)
TURNKEY_ORGANIZATION_ID
TURNKEY_API_PUBLIC_KEY
TURNKEY_API_PRIVATE_KEY
QX_SOLANA_CLUSTER=devnet (mainnet is hard-disabled in the adapter)
SOLANA_RPC_URL (optional; defaults to Solana Devnet)
QX_SOLANA_EXECUTION_ENABLED=true only after the queue RPCs, session records, trusted swap builder, and instruction-policy validation are installed and tested
QX_BSC_EXECUTION_ENABLED=true only after audited BNB adapter is installed

IMPORTANT
1. Never use the user's owner-wallet private key or seed phrase in this worker.
2. Session secrets must be generated for each user/network, encrypted before DB storage, and authorized on-chain by the owner.
3. Adapter prepareAndSign must validate the entire transaction against the stored session policy before signing. It must not permit arbitrary program/contract calls, arbitrary recipients, unlimited approvals, or withdrawals.
4. BNB adapter must verify chainId 56, the exact approved smart-account/session, exact AllowanceHolder target, decoded swap calldata, token/amount limits, and QX fee recipient/50 bps. It must not approve Settler or arbitrary spenders.
5. Solana adapter must verify the Swig wallet and active authority, program allowlist, token mints, spend limits, Jupiter route instructions, slippage, and QX fee recipient/5000 ppm. Never use programAll.
6. The adapter must return the locally computed transaction signature before broadcast. The worker persists the signed transaction and signature, then persists broadcast_started_at, and only then broadcasts.
7. If a failure occurs after broadcast_started_at, the worker does NOT mark the job failed and does NOT retry. It leaves the job for qx_execution_job_reap_stale and reconciliation.
8. Only a chain RPC proof that matches the exact stored signature can be submitted to qx_execution_job_reconcile. The worker marks confirmed only for confirmed/finalized chain status.
9. STOP must first stop enqueue/claiming and cancel pending jobs, then submit the on-chain revocation using the owner's authorized flow. Only after chain confirmation call qx_execution_session_confirm_revoked.
10. Do not deploy this worker with either execution flag enabled until adapters have passed devnet/testnet tests, a full audit of transaction decoding, and STOP/revoke tests.

RUN TESTS
npm install
npm test
npm run check

RUN LOCALLY
npm start

The worker currently remains disabled unless QX_SOLANA_EXECUTION_ENABLED=true and Turnkey credentials are present. The live Supabase project still has no qx_execution_* session/job tables or RPCs, so do not create or start a Render Background Worker yet.

SESSION RPC VERIFICATION CONTRACT
- qx_execution_session_activate now requires p_chain_verification JSON with chainVerified=true, verifiedTxSignature matching the authorization transaction, network matching the session, and confirmed/finalized status. For BNB, chainId must be "56".
- qx_execution_session_confirm_revoked requires the same matching chain verification evidence before it marks a session revoked and wipes the encrypted session key.
- These proof fields are assertions from the trusted service-role worker after independently checking the chain RPC; Postgres itself does not query the blockchain. Never expose these RPCs to a browser/client.

CI STATUS
- GitHub Actions currently runs the worker safety tests and JavaScript syntax checks on Node 20. A successful run does not validate live-chain adapters, Supabase schema compatibility, or real trading.

CURRENT INTEGRATION BLOCKERS (2026-12-14)
- No Swig Developer SDK credential or finalized SDK integration is configured in the current Render service. The current Swig TypeScript repository separates the hosted Developer SDK from the lower-level protocol SDK; select and pin the exact SDK/version and verify the authority model before implementing the adapter.
- No Biconomy Paymaster API key or production BNB Smart Chain bundler endpoint is configured. Biconomy's public documentation requires a Paymaster API key for session flows and says production mainnet bundler access is obtained by contacting Biconomy. Do not substitute a testnet bundler URL or use a public example key in production.
- The BNB session flow must also validate the exact 0x AllowanceHolder transaction target and decoded call arguments before signing.
