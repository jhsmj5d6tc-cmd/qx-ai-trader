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
- Do not display a deposit address until provider creation and database ownership binding are both confirmed.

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

## Current status

- Architecture documented on branch feature/qx-managed-trading-wallets.
- Existing QX server currently has no Turnkey integration or Turnkey credentials.
- Existing live Solana execution remains disabled.
- No real QX trading wallets have been created.
- No production service, database, or live wallet has been changed by this branch.
