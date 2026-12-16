# QX Managed Trading Wallets — Implementation Plan

## Product decision

QX uses the website as the only trading control panel. Telegram is not required for wallet creation, funding, starting, stopping, or status.

Each user receives a dedicated Solana trading wallet generated for that user. The wallet is separate from the user's existing Phantom wallet. The user connects Phantom, sees the live SOL balance, chooses how much SOL to allocate to QX, and approves a direct on-chain transfer in Phantom to the QX trading wallet. QX must not show a copyable deposit address, QR code, or manual-address funding workflow. The QX wallet address remains an internal transfer destination and is never hidden from the transaction being signed. The user can later withdraw assets to an address they control.

## Non-negotiable security boundary

- Never request, import, or store the user's Phantom seed phrase or private key.
- Never store QX wallet private keys in plaintext, application logs, browser storage, or ordinary database columns.
- Do not generate production wallets until a managed signer/KMS provider is selected and configured with non-exportable keys, per-wallet isolation, access policies, audit logs, and recovery procedures.
- The API must call the signer by wallet/key reference; it must not receive exportable private key material.
- User balances and trade records must be scoped to the authenticated QX user, not merely a client-supplied wallet address.
- Withdrawals require explicit user confirmation and destination-address validation. The bot must not withdraw user funds.
- STOP blocks new entries immediately, cancels pending strategy work, and leaves user assets withdrawable. It must not silently liquidate positions.
- No production trading until live swap, sell, fee settlement, replay/idempotency, and emergency-stop tests pass.

## User flow

1. User connects Phantom. The site reads and displays the connected wallet's current SOL balance; this connection does not authorize QX to sign from Phantom.
2. Backend provisions the user's dedicated QX trading wallet through the managed signer and binds its public key to the authenticated QX user.
3. Website shows the Phantom balance and a SOL amount field for **Transfer to QX Trading Wallet**. It does not show a deposit address, QR code, or copy-address control.
4. When the user confirms, the browser builds a System Program SOL transfer from the connected Phantom wallet to the internally stored QX trading-wallet public key. Phantom displays the transaction and the user explicitly signs it. The site reserves enough SOL for the network fee and never requests the Phantom seed phrase or private key.
5. Website waits for on-chain confirmation, refreshes both balances, and returns the user to the QX trading dashboard. Failed, rejected, or unconfirmed transfers must not increase the QX trading balance.
6. Website shows QX trading-wallet balances and a clear fee disclosure: QX fee is 0.50% per completed swap.
6. User configures strategy limits and presses **START**. The backend validates wallet ownership, available balance, signer policy, fee wallet, and execution readiness.
7. **STOP** immediately disables new trade execution and invalidates the active bot session.
8. User can withdraw to a verified destination address from the website. Withdrawal is a separate user-initiated flow and is never performed by the strategy engine.

## Website controls

- Connected Phantom address and live SOL balance
- QX trading-wallet SOL and token balances
- User-entered SOL amount and **Transfer to QX** action (Phantom signature required)
- No displayed deposit address, QR code, or copy-address funding flow
- Create wallet (one per user initially)
- Start / Stop / Status
- Open positions, executed trades, realized P&L
- Fee history showing the 0.50% fee actually settled on-chain
- Withdraw flow with explicit destination and amount confirmation

## API and data model (proposed)

'qx_trading_wallets'
- 'id' UUID primary key
- 'user_id' authenticated owner
- 'network' constrained to 'solana'
- 'public_address' unique
- 'signer_provider' and 'signer_key_ref' (reference only; never secret material)
- 'status' ('provisioning', 'active', 'disabled', 'recovery_required')
- timestamps

'qx_bot_sessions'
- 'wallet_id', 'user_id', 'status', strategy configuration, started/stopped timestamps
- server-enforced trade caps and idempotency keys

'qx_trading_transactions'
- 'wallet_id', 'user_id', signature, side, token mint, amounts, fee amount, finality/status
- unique transaction signature and idempotency key

All tables require RLS. Browser clients cannot read signer references or write bot state directly. Only server-side service role may access signer references. Authenticated user reads are owner-scoped.

## Required signer provider capability

The provider must support:
- Solana Ed25519 signing for transactions
- Non-exportable key generation
- Signing policy restrictions (program allowlist and transaction validation where available)
- Per-user key isolation and key revocation/disable
- Audit logs and rate limits
- A documented account recovery / migration process

Do not select a provider solely because it can generate a Solana key. Confirm support for versioned transactions and the instructions used by Jupiter Swap API v2.

## Implementation order

1. Select and configure the managed signer/KMS provider. No wallet generation before this.
2. Add migrations and server-side wallet provisioning using provider key references.
3. Add Phantom balance display and an explicit, user-signed SOL transfer flow to the internally held QX trading-wallet address. Do not expose the destination address as a manual deposit instruction.
4. Add QX wallet balances and withdrawal views.
4. Integrate signer-backed Jupiter swaps and QX 0.50% fee settlement.
5. Add website START/STOP and persistent worker/session lifecycle.
6. Test on a safe environment; only then consider controlled production activation.

## Current repository facts

- Existing Phantom connection/authentication is dashboard authentication only; it is not a trading signer.
- Existing Solana swap code is wallet-approved and live execution is locked.
- Telegram integration is not required for this product direction and must not be deployed as a dependency.
- No managed signer provider has yet been configured. Therefore this branch must not create real wallets, sign transactions, or enable live trading yet.


## Repository integration finding

The existing execution worker is not yet compatible with this design: worker.js currently retrieves an encrypted session secret from Supabase, decrypts it in the worker process, and passes it to the chain adapter. That is explicitly not acceptable for the QX managed-wallet path. The Turnkey implementation must replace this with a signer reference lookup and a remote signing call; no wallet secret should be fetched or decrypted by the worker. Keep the existing worker path disabled for QX managed wallets until this refactor and tests are complete.

The existing Solana Jupiter build module already assembles/simulates versioned transactions and supports adding a native SOL QX fee instruction. However, its current guard rejects account setup instructions and ATA creation. The first managed-wallet release must either use already-created token accounts and retain this restriction, or separately design and audit safe account setup; do not silently relax it.

Turnkey's official Jupiter integration describes policy-checked signing of unsigned Jupiter transactions and transaction parsing, including program, token-mint, transfer-amount, and fee constraints. This validates the technical direction, but it does not mean QX's specific policies are already authored or tested.


## Updated funding UX decision (2026-12-16)

The user explicitly rejected a visible/manual deposit-address workflow. Funding is an in-app Phantom transfer: connect Phantom, fetch its SOL balance, let the user choose the SOL amount, construct a transfer to the user's internally bound QX trading-wallet public key, request the Phantom signature, confirm the transaction on Solana, refresh balances, then return to the dashboard. The destination public key is required on-chain but must not be presented as a copy/paste deposit address or QR. Validate the amount against confirmed balance minus a network-fee reserve; bind the transfer destination to the authenticated user's active QX wallet on the server; verify the finalized transaction's sender, recipient, and lamports before crediting the QX trading balance. A wallet connection alone is not transfer consent; each funding transfer requires an explicit Phantom signature.


## Funding and withdrawal fee policy (2026-12-16)

- Incoming Phantom-to-QX trading-wallet funding carries **no QX deposit fee**. The sender still pays the normal Solana network transaction fee in Phantom; do not describe network fees as free.
- Outgoing QX trading-wallet-to-user withdrawals carry a **fixed USD 1.00 QX withdrawal fee per withdrawal**. This is separate from the 0.50% trading fee and is not charged on deposits.
- Because the transfer is on Solana, quote the USD 1.00 fee as its SOL equivalent using a trusted, timestamped SOL/USD price immediately before confirmation. Round the fee up to the next lamport so QX does not under-collect. Show the gross withdrawal amount, USD 1.00 fee and its SOL equivalent, estimated network fee (separate), and exact net SOL received before the user confirms.
- The withdrawal quote must expire quickly (target 30 seconds), be bound to the user, wallet, destination, gross amount, fee amount, and quote ID, and be revalidated server-side before signing. If the price source is unavailable, stale, or inconsistent, fail closed and do not submit.
- The QX fee destination must be a configured, audited company fee wallet, never a browser-supplied address. Record the gross amount, fee, network fee, net amount, quote/source/time, signature, and finality. Do not deduct the fee twice on retries.
- The user explicitly confirms each withdrawal. The strategy worker cannot initiate withdrawals. If the withdrawal amount cannot cover the USD 1.00 fee plus network costs and any required reserve, reject it with a clear explanation.
