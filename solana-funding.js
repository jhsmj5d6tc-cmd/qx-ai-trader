'use strict';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MAX_U64 = 18_446_744_073_709_551_615n;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

// Parse decimal SOL text without floating-point arithmetic or silent rounding.
function solToLamports(value) {
  if (typeof value !== 'string' || value.length > 32 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,9})?$/.test(value)) {
    fail('FUNDING_AMOUNT_INVALID');
  }
  const [whole, fraction = ''] = value.split('.');
  const lamports = BigInt(whole) * LAMPORTS_PER_SOL + BigInt((fraction + '000000000').slice(0, 9));
  if (lamports <= 0n || lamports > MAX_U64) fail('FUNDING_AMOUNT_OUT_OF_RANGE');
  return lamports;
}

function validateFundingAmount({ amountSol, confirmedBalanceLamports, feeReserveLamports }) {
  if (typeof confirmedBalanceLamports !== 'string' || !/^(0|[1-9][0-9]*)$/.test(confirmedBalanceLamports) ||
      typeof feeReserveLamports !== 'string' || !/^(0|[1-9][0-9]*)$/.test(feeReserveLamports)) {
    fail('FUNDING_BALANCE_INVALID');
  }
  const balance = BigInt(confirmedBalanceLamports);
  const reserve = BigInt(feeReserveLamports);
  if (reserve >= balance) fail('FUNDING_INSUFFICIENT_NETWORK_FEE_RESERVE');
  const amount = solToLamports(amountSol);
  const maximum = balance - reserve;
  if (amount > maximum) fail('FUNDING_AMOUNT_EXCEEDS_AVAILABLE_BALANCE');
  return { lamports: amount.toString(), maximumLamports: maximum.toString() };
}

// Input must be the confirmed getTransaction response (jsonParsed encoding).
// Requiring exactly one matching top-level System Program transfer avoids
// crediting a different transfer or guessing from wallet balance deltas.
function verifyFundingReceipt({ transaction, signatureStatus, expectedSignature, expectedSender, expectedRecipient, expectedLamports }) {
  if (!signatureStatus || signatureStatus.confirmationStatus !== 'finalized' || signatureStatus.err !== null ||
      !transaction || !transaction.meta || transaction.meta.err !== null ||
      !transaction.transaction || !transaction.transaction.message ||
      !Array.isArray(transaction.transaction.signatures) ||
      !transaction.transaction.signatures.includes(expectedSignature)) {
    fail('FUNDING_TRANSACTION_NOT_CONFIRMED');
  }
  if (!Number.isSafeInteger(signatureStatus.slot) || signatureStatus.slot !== transaction.slot) fail('FUNDING_FINALIZED_SLOT_MISMATCH');
  if (!/^(0|[1-9][0-9]*)$/.test(String(expectedLamports))) fail('FUNDING_EXPECTED_AMOUNT_INVALID');
  const message = transaction.transaction.message;
  const accountKeys = message.accountKeys;
  if (!Array.isArray(accountKeys) || !accountKeys.length) fail('FUNDING_TRANSACTION_ACCOUNT_KEYS_INVALID');
  const feePayer = accountKeys[0];
  const feePayerAddress = typeof feePayer === 'string' ? feePayer : feePayer && feePayer.pubkey;
  const senderAccount = accountKeys.find(key => (typeof key === 'string' ? key : key && key.pubkey) === expectedSender);
  if (feePayerAddress !== expectedSender || !senderAccount || typeof senderAccount === 'string' || senderAccount.signer !== true) {
    fail('FUNDING_SENDER_NOT_FEE_PAYER_SIGNER');
  }
  const instructions = message.instructions;
  if (!Array.isArray(instructions) || instructions.length !== 1) fail('FUNDING_TRANSACTION_INSTRUCTIONS_INVALID');
  const systemTransfers = instructions.filter(ix => ix && ix.program === 'system' && ix.parsed && ix.parsed.type === 'transfer');
  const inner = Array.isArray(transaction.meta.innerInstructions) ? transaction.meta.innerInstructions : [];
  // Funding must be a single-purpose transaction: no CPI/inner instructions.
  if (inner.length !== 0) fail('FUNDING_TRANSACTION_INSTRUCTIONS_INVALID');
  const innerSystemTransfers = [];
  const matches = systemTransfers.filter(ix =>
    ix.parsed.info && ix.parsed.info.source === expectedSender &&
    ix.parsed.info.destination === expectedRecipient &&
    String(ix.parsed.info.lamports) === String(expectedLamports)
  );
  if (systemTransfers.length !== 1 || innerSystemTransfers.length !== 0 || matches.length !== 1) {
    fail('FUNDING_TRANSFER_NOT_EXACTLY_MATCHED');
  }
  return {
    verified: true,
    signature: expectedSignature,
    sender: expectedSender,
    recipient: expectedRecipient,
    lamports: String(expectedLamports),
    slot: transaction.slot
  };
}

module.exports = { LAMPORTS_PER_SOL, solToLamports, validateFundingAmount, verifyFundingReceipt };
