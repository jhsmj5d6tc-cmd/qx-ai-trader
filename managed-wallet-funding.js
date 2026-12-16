'use strict';

const {
  PublicKey, SystemProgram, TransactionMessage, VersionedTransaction
} = require('@solana/web3.js');
const { validateFundingAmount } = require('./solana-funding');

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function buildManagedWalletFundingTransaction({
  ownerWallet,
  managedWalletAddress,
  amountSol,
  confirmedBalanceLamports,
  feeReserveLamports,
  recentBlockhash,
  lastValidBlockHeight
}) {
  let sender, recipient;
  try {
    sender = new PublicKey(ownerWallet);
    recipient = new PublicKey(managedWalletAddress);
  } catch (_) {
    fail('MANAGED_FUNDING_ADDRESS_INVALID');
  }
  if (sender.equals(recipient)) fail('MANAGED_FUNDING_SELF_TRANSFER');
  if (typeof recentBlockhash !== 'string' || !Number.isSafeInteger(lastValidBlockHeight) ||
      lastValidBlockHeight < 1) fail('MANAGED_FUNDING_BLOCKHASH_INVALID');
  try { new PublicKey(recentBlockhash); } catch (_) { fail('MANAGED_FUNDING_BLOCKHASH_INVALID'); }

  const validated = validateFundingAmount({
    amountSol,
    confirmedBalanceLamports,
    feeReserveLamports
  });
  const lamports = BigInt(validated.lamports);
  if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) fail('MANAGED_FUNDING_AMOUNT_TOO_LARGE');

  const instruction = SystemProgram.transfer({
    fromPubkey: sender,
    toPubkey: recipient,
    lamports: Number(lamports)
  });
  const message = new TransactionMessage({
    payerKey: sender,
    recentBlockhash,
    instructions: [instruction]
  }).compileToV0Message([]);
  if (message.header.numRequiredSignatures !== 1 ||
      message.staticAccountKeys[0].toBase58() !== sender.toBase58() ||
      message.compiledInstructions.length !== 1 ||
      message.compiledInstructions[0].programIdIndex >= message.staticAccountKeys.length) {
    fail('MANAGED_FUNDING_TRANSACTION_INVALID');
  }
  const transaction = new VersionedTransaction(message);
  return Object.freeze({
    transaction,
    serializedTransaction: Buffer.from(transaction.serialize()).toString('base64'),
    sender: sender.toBase58(),
    recipient: recipient.toBase58(),
    lamports: validated.lamports,
    maximumLamports: validated.maximumLamports,
    lastValidBlockHeight
  });
}

module.exports = { buildManagedWalletFundingTransaction };
