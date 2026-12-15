# QX Telegram bot setup

This integration links a private Telegram chat to a wallet already authenticated in QX. Telegram is a control and notification channel, not a wallet signer.

## Required Render API environment variables

Set these on the existing private QX API service:

- `TELEGRAM_BOT_TOKEN`: token created through Telegram's official @BotFather. Keep it server-side.
- `TELEGRAM_BOT_USERNAME`: bot username without the leading @.
- `TELEGRAM_WEBHOOK_SECRET`: random 32+ character secret using only letters, numbers, underscore, and hyphen.

Do not put any of these values in the browser, GitHub, a Telegram message, or logs.

## Configure the webhook

On API startup, QX automatically calls Telegram's official `setWebhook` method for:

`https://qx-ai-trader.onrender.com/api/telegram/webhook`

It supplies the server-side `TELEGRAM_WEBHOOK_SECRET` as Telegram's `secret_token`, accepts message updates only, and preserves pending updates. No bot token is exposed to the browser or required from the user during setup. Check the API startup logs for `Telegram webhook registration confirmed.`

## Pair a wallet

1. The user signs in to the private QX website and connects their wallet.
2. The website calls `POST /api/telegram/pairing` with the wallet session bearer token.
3. QX returns a one-time deep link and code. The code expires after five minutes.
4. The user opens the link in a private chat with the official QX bot.
5. Telegram sends `/start CODE`; the API consumes the hashed code atomically and binds the Telegram user and chat IDs to that wallet.

## Supported commands

- `/status`: show the linked wallet and execution readiness.
- `/start`: refuses to start live trading while signing, broadcast, and fee-settlement readiness are disabled.
- `/stop`: revoke the wallet's trading authorization and stop the corresponding bot session.

The bot rejects group chats. It validates Telegram's webhook secret header and never accepts a wallet address or trade limits from Telegram as proof of ownership.

## Current limitation

The current QX backend still has no production-ready delegated Solana signer or live executor. The Telegram layer is therefore linking/control plumbing only. Do not enable live trading until a scoped session signer, swap executor, 0.50% fee settlement, STOP/recovery behavior, and Devnet tests are complete.
