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
  } catch (_) { reject(code); }
}
function calculateNativeSolFeeLamports(baseAmountLamports, feeBps = 50) {
  if (typeof baseAmountLamports !== 'string' ||
      !/^[1-9][0-9]{0,39}$/.test(baseAmountLamports) ||
      !Number.isInteger(feeBps) || feeBps < 1 || feeBps > 10000) {
    reject('NATIVE_SOL_FEE_INPUT_INVALID');
  }
  const base = BigInt(baseAmountLamports);
  const fee = (base * BigInt(feeBps) + BPS_DENOMINATOR / 2n) / BPS_DENOMINATOR;
  if (fee < 1n || fee >= base) reject('NATIVE_SOL_FEE_AMOUNT_INVALID');
  return fee.toString();
}
function buildNativeSolFeeInstruction({ taker, feeWallet, baseAmountLamports, feeBps = 50 }) {
  const fromPubkey = publicKey(taker, 'NATIVE_SOL_FEE_WALLET_INVALID');
  const toPubkey = publicKey(feeWallet, 'NATIVE_SOL_FEE_RECIPIENT_INVALID');
  if (fromPubkey.equals(toPubkey)) reject('NATIVE_SOL_FEE_SELF_TRANSFER');
  const feeLamports = calculateNativeSolFeeLamports(baseAmountLamports, feeBps);
  return Object.freeze({
    instruction: SystemProgram.transfer({ fromPubkey, toPubkey, lamports: BigInt(feeLamports) }),
    feeLamports, feeBps, feeWallet: toPubkey.toBase58(),
    payer: fromPubkey.toBase58(), baseAmountLamports
  });
}
function keyString(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.pubkey === 'string') return value.pubkey;
  if (value && value.pubkey && typeof value.pubkey.toBase58 === 'function') return value.pubkey.toBase58();
  if (value && typeof value.toBase58 === 'function') return value.toBase58();
  return null;
}
function decodeBase58(value) {
  if (typeof value !== 'string' || !value.length) reject('NATIVE_SOL_FEE_INSTRUCTION_INVALID');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) reject('NATIVE_SOL_FEE_INSTRUCTION_INVALID');
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === '1') zeroes++;
  return Buffer.concat([Buffer.alloc(zeroes), body]);
}
function verifyNativeTransferInstruction(message, loadedAddresses, payer, feeWallet, feeAmountLamports) {
  const staticKeys = message.staticAccountKeys || message.accountKeys;
  const rawInstructions = message.compiledInstructions || message.instructions;
  if (!Array.isArray(staticKeys) || !Array.isArray(rawInstructions)) reject('NATIVE_SOL_FEE_INSTRUCTION_MISSING');
  const keys = staticKeys.map(keyString);
  if (loadedAddresses) {
    if (!Array.isArray(loadedAddresses.writable) || !Array.isArray(loadedAddresses.readonly)) {
      reject('NATIVE_SOL_FEE_LOADED_ADDRESSES_INVALID');
    }
    keys.push(...loadedAddresses.writable.map(keyString), ...loadedAddresses.readonly.map(keyString));
  }
  if (keys.some(key => !key)) reject('NATIVE_SOL_FEE_ACCOUNT_KEYS_INVALID');
  let matches = 0;
  for (const ix of rawInstructions) {
    if (!ix || !Number.isInteger(ix.programIdIndex)) continue;
    const rawIndexes = ix.accountKeyIndexes || ix.accounts;
    if (!rawIndexes || typeof rawIndexes.length !== 'number') continue;
    const indexes = Array.from(rawIndexes);
    const program = keys[ix.programIdIndex];
    if (program !== SystemProgram.programId.toBase58()) continue;
    const data = Buffer.isBuffer(ix.data) || ix.data instanceof Uint8Array
      ? Buffer.from(ix.data)
      : decodeBase58(ix.data);
    if (indexes.length === 2 && data.length === 12 &&
        data.readUInt32LE(0) === 2 &&
        keys[indexes[0]] === payer &&
        keys[indexes[1]] === feeWallet &&
        data.readBigUInt64LE(4) === BigInt(feeAmountLamports)) {
      matches++;
    }
  }
  if (matches !== 1) reject('NATIVE_SOL_FEE_INSTRUCTION_MISSING_OR_AMBIGUOUS');
}
function verifyNativeSolFeeSettlement({
  transaction, feeWallet, feePayer, baseAmountLamports,
  feeAmountLamports, feeBps = 50, finalized = false
}) {
  if (!transaction || !transaction.meta || transaction.meta.err !== null) reject('NATIVE_SOL_FEE_TRANSACTION_FAILED');
  if (finalized !== true) reject('NATIVE_SOL_FEE_NOT_FINALIZED');
  publicKey(feeWallet, 'NATIVE_SOL_FEE_RECIPIENT_INVALID');
  publicKey(feePayer, 'NATIVE_SOL_FEE_WALLET_INVALID');
  if (typeof feeAmountLamports !== 'string' || !/^[1-9][0-9]{0,39}$/.test(feeAmountLamports)) {
    reject('NATIVE_SOL_FEE_INPUT_INVALID');
  }
  const expectedFee = calculateNativeSolFeeLamports(baseAmountLamports, feeBps);
  if (expectedFee !== feeAmountLamports) reject('NATIVE_SOL_FEE_AMOUNT_MISMATCH');
  const message = transaction.transaction && transaction.transaction.message;
  if (!message) reject('NATIVE_SOL_FEE_ACCOUNT_KEYS_MISSING');
  verifyNativeTransferInstruction(message, transaction.meta.loadedAddresses, feePayer, feeWallet, feeAmountLamports);

  const staticKeys = message.staticAccountKeys || message.accountKeys;
  const keys = staticKeys.map(keyString);
  if (transaction.meta.loadedAddresses) {
    keys.push(...transaction.meta.loadedAddresses.writable.map(keyString),
      ...transaction.meta.loadedAddresses.readonly.map(keyString));
  }
  const recipientIndexes = keys.map((key, index) => key === feeWallet ? index : -1).filter(index => index >= 0);
  if (recipientIndexes.length !== 1) reject('NATIVE_SOL_FEE_RECIPIENT_NOT_UNIQUE');
  const index = recipientIndexes[0];
  const pre = transaction.meta.preBalances, post = transaction.meta.postBalances;
  if (!Array.isArray(pre) || !Array.isArray(post) || pre.length !== keys.length ||
      post.length !== keys.length || !Number.isSafeInteger(pre[index]) || pre[index] < 0 ||
      !Number.isSafeInteger(post[index]) || post[index] < 0) reject('NATIVE_SOL_FEE_BALANCES_INVALID');
  const delta = BigInt(post[index]) - BigInt(pre[index]);
  if (delta <= 0n) reject('NATIVE_SOL_FEE_NOT_RECEIVED');
  if (delta !== BigInt(feeAmountLamports)) reject('NATIVE_SOL_FEE_AMOUNT_MISMATCH');
  return Object.freeze({
    settled: true, feeWallet, feePayer,
    feeAmountLamports: delta.toString(), baseAmountLamports, feeBps
  });
}
module.exports = { buildNativeSolFeeInstruction, calculateNativeSolFeeLamports, verifyNativeSolFeeSettlement };
