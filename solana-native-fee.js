'use strict';

const { PublicKey, SystemProgram } = require('@solana/web3.js');

const BPS_DENOMINATOR = 10000n;

function reject(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function publicKey(value, code) {
  try {
    if (typeof value !== 'string') reject(code);
    return new PublicKey(value);
  } catch (_) {
    reject(code);
  }
}

function calculateNativeSolFeeLamports(baseAmountLamports, feeBps = 50) {
  if (typeof baseAmountLamports !== 'string' ||
      !/^[1-9][0-9]{0,39}$/.test(baseAmountLamports) ||
      !Number.isInteger(feeBps) || feeBps < 1 || feeBps > 10000) {
    reject('NATIVE_SOL_FEE_INPUT_INVALID');
  }
  const base = BigInt(baseAmountLamports);
  // Round to the nearest lamport; sub-lamport fees are rejected rather than charged disproportionately.
  const fee = (base * BigInt(feeBps) + BPS_DENOMINATOR / 2n) / BPS_DENOMINATOR;
  if (fee < 1n || fee >= base) reject('NATIVE_SOL_FEE_AMOUNT_INVALID');
  return fee.toString();
}

function buildNativeSolFeeInstruction({
  taker,
  feeWallet,
  baseAmountLamports,
  feeBps = 50
}) {
  const fromPubkey = publicKey(taker, 'NATIVE_SOL_FEE_WALLET_INVALID');
  const toPubkey = publicKey(feeWallet, 'NATIVE_SOL_FEE_RECIPIENT_INVALID');
  if (fromPubkey.equals(toPubkey)) reject('NATIVE_SOL_FEE_SELF_TRANSFER');
  const feeLamports = calculateNativeSolFeeLamports(baseAmountLamports, feeBps);
  return Object.freeze({
    instruction: SystemProgram.transfer({
      fromPubkey,
      toPubkey,
      lamports: BigInt(feeLamports)
    }),
    feeLamports,
    feeBps,
    feeWallet: toPubkey.toBase58(),
    payer: fromPubkey.toBase58(),
    baseAmountLamports
  });
}

function keyString(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.pubkey === 'string') return value.pubkey;
  if (value && value.pubkey && typeof value.pubkey.toBase58 === 'function') {
    return value.pubkey.toBase58();
  }
  if (value && typeof value.toBase58 === 'function') return value.toBase58();
  return null;
}

function verifyNativeSolFeeSettlement({
  transaction,
  feeWallet,
  feeAmountLamports,
  feeBps = 50,
  finalized = false
}) {
  if (!transaction || !transaction.meta || transaction.meta.err !== null) {
    reject('NATIVE_SOL_FEE_TRANSACTION_FAILED');
  }
  if (finalized !== true) reject('NATIVE_SOL_FEE_NOT_FINALIZED');
  publicKey(feeWallet, 'NATIVE_SOL_FEE_RECIPIENT_INVALID');
  if (typeof feeAmountLamports !== 'string' ||
      !/^[1-9][0-9]{0,39}$/.test(feeAmountLamports) ||
      !Number.isInteger(feeBps) || feeBps < 1 || feeBps > 10000) {
    reject('NATIVE_SOL_FEE_INPUT_INVALID');
  }

  const message = transaction.transaction && transaction.transaction.message;
  if (!message || !Array.isArray(message.accountKeys)) {
    reject('NATIVE_SOL_FEE_ACCOUNT_KEYS_MISSING');
  }
  const keys = message.accountKeys.map(keyString);
  const loaded = transaction.meta.loadedAddresses;
  if (loaded) {
    if (!Array.isArray(loaded.writable) || !Array.isArray(loaded.readonly)) {
      reject('NATIVE_SOL_FEE_LOADED_ADDRESSES_INVALID');
    }
    keys.push(...loaded.writable.map(keyString), ...loaded.readonly.map(keyString));
  }
  if (keys.some(key => !key)) reject('NATIVE_SOL_FEE_ACCOUNT_KEYS_INVALID');
  const recipientIndexes = keys
    .map((key, index) => key === feeWallet ? index : -1)
    .filter(index => index >= 0);
  if (recipientIndexes.length !== 1) reject('NATIVE_SOL_FEE_RECIPIENT_NOT_UNIQUE');
  const index = recipientIndexes[0];
  const pre = transaction.meta.preBalances;
  const post = transaction.meta.postBalances;
  if (!Array.isArray(pre) || !Array.isArray(post) ||
      pre.length !== keys.length || post.length !== keys.length ||
      !Number.isSafeInteger(pre[index]) || pre[index] < 0 ||
      !Number.isSafeInteger(post[index]) || post[index] < 0) {
    reject('NATIVE_SOL_FEE_BALANCES_INVALID');
  }
  const delta = BigInt(post[index]) - BigInt(pre[index]);
  if (delta <= 0n) reject('NATIVE_SOL_FEE_NOT_RECEIVED');
  if (delta !== BigInt(feeAmountLamports)) reject('NATIVE_SOL_FEE_AMOUNT_MISMATCH');
  return Object.freeze({
    settled: true,
    feeWallet,
    feeAmountLamports: delta.toString(),
    feeBps
  });
}

module.exports = {
  buildNativeSolFeeInstruction,
  calculateNativeSolFeeLamports,
  verifyNativeSolFeeSettlement
};
