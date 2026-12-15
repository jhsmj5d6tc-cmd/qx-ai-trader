# QX Telegram Control — implementation plan

## Product flow

1. The user connects and authenticates their existing wallet in the private QX website.
2. The website creates a short-lived, single-use Telegram pairing code tied to that authenticated wallet.
3. The user opens the official QX Telegram bot using the generated deep link; Telegram delivers `/start CODE` to the webhook.
4. The API validates Telegram's webhook secret and atomically consumes the pairing code, storing the Telegram user/chat ID against the wallet.
5. Telegram offers `/status`, `/start`, and `/stop`. Commands are authorized against the linked Telegram user and wallet; chat IDs alone are not treated as wallet authorization.
6. `/stop` must revoke the active trading authorization and stop queued/new jobs. `/start` may only activate an already valid, bounded trading session; it must never create wallet authority or bypass wallet authorization.

## Security invariants

- Never ask for or store a wallet seed phrase or Phantom private key.
- Telegram bot token and webhook secret remain server-side environment variables.
- Pairing codes are random, single-use, short-lived, stored hashed, and consumed atomically.
- Bind both Telegram user ID and chat ID; reject group chats for account linking and trading control.
- Verify Telegram webhook secret token on every update.
- Do not accept wallet addresses, trade amounts, or arbitrary commands as proof of ownership.
- STOP is fail-safe: revoke authorization and prevent new jobs; report any open assets that could not be sold rather than moving them to a company wallet.
- A Telegram START command is not a signing mechanism. Automated swaps remain disabled until a scoped session signer and verified executor are actually integrated.
- Keep the existing private-site deployment; do not publish the site or merge into production as part of this work.

## Current repository facts

- Wallet login uses an in-memory session map; it is not itself a durable delegated trading authorization.
- Trading authorization is stored through Supabase RPC, but the API currently returns `tradingExecutionEnabled: false`.
- `/api/status` reports server-side signing, broadcast, and automated trading disabled.
- The worker has no production-ready Solana signer adapter and requires both Solana and BSC adapters before it claims jobs.
- Therefore this Telegram integration must initially be a secure control/linking layer only. It must not claim that START begins real trading until the signer, executor, fee settlement, and on-chain verification gates are complete.

## Acceptance checks before enabling trading commands

- Link code expires and cannot be reused.
- A different Telegram user cannot claim an existing code.
- A Telegram account cannot control a wallet it has not paired.
- STOP revokes authorization and stops job creation even if the user is offline.
- Expired/revoked session keys cannot sign or submit transactions.
- START is rejected when authorization or execution readiness is false.
- Bot replies never expose secrets, service-role credentials, or signing material.
