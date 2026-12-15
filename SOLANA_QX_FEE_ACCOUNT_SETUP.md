# QX Solana native-SOL fee settlement (no QX account creation)

This describes the wallet-approved Jupiter V2 Router flow. It does not enable live trading.

## Fee recipient

- QX receives fees as native SOL through a System Program transfer to the existing `QX_FEE_WALLET_SOLANA` public address.
- A QX wSOL token account or any other QX ATA is not required.
- The server never stores the user's private key and never signs transactions.
- The user wallet reviews and signs the complete swap + fee transaction.
- No QX ATA, temporary QX token account, or fee setup transaction is created.

## Buy with SOL

- The trade input is the exact SOL-denominated amount in lamports.
- QX fee is calculated at 50 bps (0.50%) of that input and transferred in native SOL before the Jupiter swap instruction.
- The fee is additional to the quoted swap input and network fees.
- To avoid wrapping or creating accounts, the user's wallet must already have a valid wSOL token account. The API checks this read-only and rejects the build if it is absent.

## Sell for SOL

- Jupiter is asked to deliver native SOL to the connected wallet using `nativeDestinationAccount`.
- QX fee is 50 bps of Jupiter's `otherAmountThreshold`, the minimum output after the configured slippage tolerance.
- The native SOL fee transfer is placed after the swap instruction in the same atomic transaction.
- Because the basis is the guaranteed minimum output, the fee cannot exceed 0.50% of actual SOL proceeds. If execution receives more than the minimum, the effective fee rate is slightly below 0.50%; this avoids overcharging under slippage.

## Settlement verification

The submit path requires all of the following before recording success:
- Exact wallet signature over the stored original transaction.
- One-time atomic order claim and one broadcast attempt.
- Finalized transaction with no execution error.
- Exactly one matching System Program transfer instruction from the connected wallet to the configured QX fee wallet for the calculated lamport amount.
- The QX wallet's finalized native-lamport balance increase equals that exact fee amount.
- Fee metadata matches the 50 bps calculation.

## Account-creation policy and limitations

- Jupiter setup, cleanup, other, and tip instructions remain rejected.

- The Jupiter swap instruction is also rejected if its top-level program or any account meta references the System Program or Associated Token Program. This blocks the common direct and CPI account-creation paths before simulation; routes that require either program are intentionally rejected.
- This strict allow/deny check may reject otherwise valid routes. It is preferable to missing the no-account-creation requirement.
- No token account is created, wrapped, or closed by QX.
- SOL-input buys require an existing wSOL account in the connected user's wallet.
- Swaps that require Jupiter to create a missing token ATA are rejected before signing; no ATA is created.
- Sells use native SOL output directly and do not require a QX token account.
- A sell fee is calculated from minimum guaranteed output, not optimistic quoted output.

## Release gates

- `SOLANA_QX_FEE_SETTLEMENT_READY` remains hard-coded false.
- `MANUAL_SOLANA_SWAP_ENABLED` cannot bypass the source-code gate.
- Do not merge or deploy until a controlled, explicitly approved mainnet transaction proves the 50 bps native SOL transfer and all transaction signature, replay, simulation, and ambiguous-RPC checks pass.
