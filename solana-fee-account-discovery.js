'use strict';

const { inspectFeeTokenAccountData } = require('./solana-fees');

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

function reject(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

// Discover an already-existing QX-owned token account for this exact mint.
// This function never creates an ATA or submits a transaction.
async function findExistingFeeTokenAccount({
  rpcRequest,
  feeWallet,
  mint,
  tokenPrograms,
  commitment = 'confirmed'
}) {
  if (typeof rpcRequest !== 'function' ||
      typeof feeWallet !== 'string' || feeWallet.length < 32 ||
      typeof mint !== 'string' || mint.length < 32 ||
      !(tokenPrograms instanceof Set) || tokenPrograms.size === 0) {
    reject('FEE_ACCOUNT_DISCOVERY_INPUT_INVALID');
  }

  const result = await rpcRequest('getTokenAccountsByOwner', [
    feeWallet,
    { mint },
    { encoding: 'base64', commitment }
  ]);
  if (!result || !Array.isArray(result.value)) {
    reject('FEE_TOKEN_ACCOUNT_RESPONSE_INVALID');
  }
  if (result.value.length === 0) reject('FEE_TOKEN_ACCOUNT_NOT_FOUND');

  const accounts = [...result.value].sort((a, b) =>
    String(a && a.pubkey || '').localeCompare(String(b && b.pubkey || ''))
  );
  let lastReason = 'FEE_TOKEN_ACCOUNT_NOT_FOUND';

  for (const entry of accounts) {
    const account = entry && entry.account;
    if (!entry || typeof entry.pubkey !== 'string' ||
        !account || typeof account.owner !== 'string' ||
        !Array.isArray(account.data) || typeof account.data[0] !== 'string' ||
        account.data[1] !== 'base64' || account.executable !== false) {
      lastReason = 'FEE_TOKEN_ACCOUNT_DATA_INVALID';
      continue;
    }
    try {
      if (decodeBase58(entry.pubkey).length !== 32) {
        lastReason = 'FEE_TOKEN_ACCOUNT_DATA_INVALID';
        continue;
      }
    } catch (_) {
      lastReason = 'FEE_TOKEN_ACCOUNT_DATA_INVALID';
      continue;
    }
    if (!tokenPrograms.has(account.owner)) {
      lastReason = 'FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT';
      continue;
    }
    const inspection = inspectFeeTokenAccountData(
      Buffer.from(account.data[0], 'base64'),
      mint,
      feeWallet
    );
    if (!inspection.valid) {
      lastReason = inspection.reason;
      continue;
    }
    return Object.freeze({
      account: entry.pubkey,
      mint,
      owner: feeWallet,
      tokenProgram: account.owner
    });
  }

  reject(lastReason);
}

module.exports = { findExistingFeeTokenAccount };
