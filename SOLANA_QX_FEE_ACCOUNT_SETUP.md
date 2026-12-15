# QX Solana fee-account readiness (no account creation)

This guide describes the no-creation fee-account policy for the wallet-approved Jupiter V2 path. It does not enable trading.

## Wallet

- Network: Solana mainnet-beta
- QX fee wallet: the public address configured as `QX_FEE_WALLET_SOLANA`
- No private key is stored by the API.
- The API never creates an associated token account (ATA), wraps SOL, or submits a setup transaction. The same strict account-data checks are applied again when the signed order is submitted, including the account address, token-program owner, non-executable state, base64 data encoding, mint, and QX token authority. The transaction builder accepts only the Jupiter swap instruction and rejects all provider-supplied setup, cleanup, other, or tip instructions, preventing auxiliary account-creation or cleanup operations from entering the user's transaction.

## How fee-account discovery works

Before building a swap, the API asks Solana RPC for token accounts already owned by the QX fee wallet for the exact swap input mint. It accepts an account only when its token program, mint, token authority, initialized state, and unfrozen state all validate.

The selected existing token account is then passed to Jupiter as `feeAccount`. The fee account is rechecked before broadcast and the finalized transaction's token-balance delta must prove the 50 bps settlement.

If no matching account already exists, the swap is rejected before signing. The API does not create an ATA and does not silently execute a swap without the QX fee.

## Important limitations

- The current implementation collects fees in the input mint only.
- A pre-existing QX wSOL token account is needed for SOL-input buys.
- Sells whose input token has no pre-existing QX-owned token account remain unavailable.
- Finding an account for one mint does not enable other mints.
- This policy avoids creating new accounts, but it cannot guarantee fee collection for every token pair.

## Release gates

- `SOLANA_QX_FEE_SETTLEMENT_READY` remains hard-coded false.
- `MANUAL_SOLANA_SWAP_ENABLED` cannot bypass the source-code gate.
- Do not merge or deploy this path until a controlled, explicitly approved mainnet test proves that exactly 50 bps reaches the QX wallet on a finalized transaction and all signature, replay, and ambiguous-RPC tests pass.
- Each swap still requires the connected wallet to review and sign. No server-side wallet signing is used.
