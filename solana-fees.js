'use strict';

const BPS_DENOMINATOR = 10000n;
const FEE_ACCOUNT_LENGTH = 165;
const TOKEN_ACCOUNT_STATE_OFFSET = 108;

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('INVALID_BASE58');
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === '1') zeroes++;
  return Buffer.concat([Buffer.alloc(zeroes), body]);
}

function feeMatchesBps(feeAmount, baseAmount, bps) {
  if (typeof feeAmount !== 'string' || !/^[0-9]+$/.test(feeAmount) ||
      typeof baseAmount !== 'string' || !/^[1-9][0-9]*$/.test(baseAmount) ||
      !Number.isInteger(bps) || bps < 1 || bps > 10000) return false;
  const actual = BigInt(feeAmount) * BPS_DENOMINATOR;
  const expected = BigInt(baseAmount) * BigInt(bps);
  const difference = actual > expected ? actual - expected : expected - actual;
  return difference <= BPS_DENOMINATOR;
}

function inspectFeeTokenAccountData(data, expectedMint, expectedOwner) {
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  if (raw.length < FEE_ACCOUNT_LENGTH) return { valid: false, reason: 'FEE_TOKEN_ACCOUNT_DATA_INVALID' };
  let mintBytes;
  let ownerBytes;
  try {
    mintBytes = decodeBase58(expectedMint);
    ownerBytes = decodeBase58(expectedOwner);
  } catch (_) {
    return { valid: false, reason: 'INVALID_SOLANA_ADDRESS_BYTES' };
  }
  if (mintBytes.length !== 32 || ownerBytes.length !== 32) {
    return { valid: false, reason: 'INVALID_SOLANA_ADDRESS_BYTES' };
  }
  if (!raw.subarray(0, 32).equals(mintBytes)) return { valid: false, reason: 'FEE_TOKEN_ACCOUNT_MINT_MISMATCH' };
  if (!raw.subarray(32, 64).equals(ownerBytes)) return { valid: false, reason: 'FEE_TOKEN_ACCOUNT_OWNER_MISMATCH' };
  const state = raw[TOKEN_ACCOUNT_STATE_OFFSET];
  if (state !== 1) return { valid: false, reason: state === 2 ? 'FEE_TOKEN_ACCOUNT_FROZEN' : 'FEE_TOKEN_ACCOUNT_NOT_INITIALIZED' };
  return { valid: true, reason: null };
}

module.exports = { feeMatchesBps, inspectFeeTokenAccountData };
