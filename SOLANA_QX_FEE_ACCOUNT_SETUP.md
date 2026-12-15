# QX Solana fee-account setup (mainnet)

This is a one-time treasury setup prerequisite for the wallet-approved Jupiter V2 path. It does not enable trading.

## Required account

The current adapter charges the 50 bps platform fee in the **input mint**. The first required fee account is the QX-owned associated token account for wrapped SOL (wSOL):

- Network: Solana mainnet-beta
- Mint: `So11111111111111111111111111111111111111112`
- Token program: original SPL Token Program
- Token-account authority: the public address configured as `QX_FEE_WALLET_SOLANA`
- Account must be initialized, unfrozen, and owned by the QX fee wallet.

The account may start with a zero wSOL balance. It must exist before a swap is built. Do not use the QX wallet's system account address as the fee token-account address; use the associated token account address returned by the CLI.

## Create the associated token account

Run locally on a trusted machine with the Solana CLI and `spl-token` installed. Set the cluster explicitly:

```sh
solana config set --url mainnet-beta
solana config get
```

Use a local signer as the fee payer (it may be the QX fee wallet, or another wallet that pays the account-creation rent). Do not upload a keypair or seed phrase to ChatGPT, GitHub, Render, or the application.

Create the associated token account for the QX fee-wallet authority:

```sh
spl-token create-account --owner <QX_FEE_WALLET_SOLANA_PUBLIC_ADDRESS> So11111111111111111111111111111111111111112
```

Record the **Creating account** address printed by the CLI. Verify the account on mainnet:

```sh
spl-token --url mainnet-beta display <CREATED_TOKEN_ACCOUNT_ADDRESS>
```

Confirm the displayed mint is the wSOL mint above and the token-account owner/authority is the QX fee wallet. The API independently checks the account's on-chain program owner, mint, authority, and initialized/unfrozen state before each build.

## Render configuration (do not enable trading)

After the account has been created and independently checked, add these variables to the API service in the Render Dashboard:

- `JUPITER_API_KEY`: the Jupiter API key, entered directly in Render (never in chat or Git).
- `SOLANA_FEE_ACCOUNTS`: JSON mapping mint to token-account address, for example:

```json
{
  "So11111111111111111111111111111111111111112": "<CREATED_TOKEN_ACCOUNT_ADDRESS>"
}
```

Do not add `MANUAL_SOLANA_SWAP_ENABLED=true` yet. The source-code release gate remains hard-coded false and must stay closed until a controlled, explicitly approved mainnet test proves the finalized transaction delivers exactly the configured 50 bps to QX and all reconciliation checks pass.

## Current implementation limits

- Fee accounts are selected by input mint only. A wSOL fee account enables the buy path where wSOL is the input; it does not automatically enable sells where the input is another token.
- Each swap still requires the connected wallet to review and sign. The server never receives or stores the wallet private key.
- Creating the fee account is a one-time on-chain transaction and costs rent/transaction fees. No token deposit or SOL wrapping is required merely to initialize the empty wSOL fee account.
- This setup guide does not authorize merging PR #4, changing Render variables, deploying, or opening live execution.
