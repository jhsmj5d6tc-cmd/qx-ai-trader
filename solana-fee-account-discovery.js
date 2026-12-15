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

function inspectExistingFeeTokenAccountInfo({
  accountAddress,
  accountInfo,
  expectedMint,
  feeWallet,
  tokenPrograms
}) {
  if (typeof accountAddress !== 'string' ||
      typeof expectedMint !== 'string' ||
      typeof feeWallet !== 'string' ||
      !(tokenPrograms instanceof Set) || tokenPrograms.size === 0 ||
      !accountInfo || accountInfo.executable !== false ||
      typeof accountInfo.owner !== 'string' ||
      !Array.isArray(accountInfo.data) ||
      typeof accountInfo.data[0] !== 'string' ||
      accountInfo.data[1] !== 'base64' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(accountInfo.data[0])) {
    reject('FEE_TOKEN_ACCOUNT_DATA_INVALID');
  }
  let addressBytes;
  try { addressBytes = decodeBase58(accountAddress); }
  catch (_) { reject('FEE_TOKEN_ACCOUNT_DATA_INVALID'); }
  if (addressBytes.length !== 32) reject('FEE_TOKEN_ACCOUNT_DATA_INVALID');
  if (!tokenPrograms.has(accountInfo.owner)) reject('FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT');
  const raw = Buffer.from(accountInfo.data[0], 'base64');
  if (raw.toString('base64') !== accountInfo.data[0]) reject('FEE_TOKEN_ACCOUNT_DATA_INVALID');
  const inspection = inspectFeeTokenAccountData(raw, expectedMint, feeWallet);
  if (!inspection.valid) reject(inspection.reason);
  return Object.freeze({
    account: accountAddress,
    mint: expectedMint,
    owner: feeWallet,
    tokenProgram: accountInfo.owner
  });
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
    try {
      return inspectExistingFeeTokenAccountInfo({
        accountAddress: entry && entry.pubkey,
        accountInfo: entry && entry.account,
        expectedMint: mint,
        feeWallet,
        tokenPrograms
      });
    } catch (error) {
      lastReason = error.code || 'FEE_TOKEN_ACCOUNT_DATA_INVALID';
    }
  }

  reject(lastReason);
}

module.exports = { findExistingFeeTokenAccount, inspectExistingFeeTokenAccountInfo };
