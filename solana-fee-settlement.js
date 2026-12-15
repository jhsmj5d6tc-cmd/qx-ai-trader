'use strict';

const { feeMatchesBps } = require('./solana-fees');

function reject(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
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

function transactionAccountKeys(transaction) {
  const message = transaction && transaction.transaction && transaction.transaction.message;
  const meta = transaction && transaction.meta;
  if (!message || !Array.isArray(message.accountKeys)) reject('FEE_SETTLEMENT_ACCOUNT_KEYS_MISSING');
  const keys = message.accountKeys.map(keyString);
  if (keys.some(key => !key)) reject('FEE_SETTLEMENT_ACCOUNT_KEYS_INVALID');
  const loaded = meta && meta.loadedAddresses;
  if (loaded) {
    if (!Array.isArray(loaded.writable) || !Array.isArray(loaded.readonly)) {
      reject('FEE_SETTLEMENT_LOADED_ADDRESSES_INVALID');
    }
    keys.push(...loaded.writable.map(keyString), ...loaded.readonly.map(keyString));
    if (keys.some(key => !key)) reject('FEE_SETTLEMENT_LOADED_ADDRESSES_INVALID');
  }
  return keys;
}

function tokenAmountForIndex(balances, accountIndex, mint, feeWallet, requireOwner, requirePresent) {
  const matches = (Array.isArray(balances) ? balances : []).filter(balance =>
    balance && balance.accountIndex === accountIndex && balance.mint === mint
  );
  if (matches.length > 1) reject('FEE_SETTLEMENT_TOKEN_BALANCE_AMBIGUOUS');
  if (matches.length === 0) {
    if (requirePresent) reject('FEE_SETTLEMENT_TOKEN_BALANCE_MISSING');
    return 0n;
  }
  const balance = matches[0];
  if (requireOwner && balance.owner !== feeWallet) {
    reject(balance.owner ? 'FEE_SETTLEMENT_FEE_OWNER_MISMATCH' : 'FEE_SETTLEMENT_FEE_OWNER_MISSING');
  }
  if (balance.owner && balance.owner !== feeWallet) reject('FEE_SETTLEMENT_FEE_OWNER_MISMATCH');
  const amount = balance.uiTokenAmount && balance.uiTokenAmount.amount;
  if (typeof amount !== 'string' || !/^(0|[1-9][0-9]*)$/.test(amount)) {
    reject('FEE_SETTLEMENT_TOKEN_AMOUNT_INVALID');
  }
  return BigInt(amount);
}

function verifyQxFeeSettlement({
  transaction,
  feeAccount,
  feeMint,
  feeWallet,
  baseAmount,
  feeBps = 50,
  finalized = false,
  feeAccountOwnerVerified = false
}) {
  if (!transaction || !transaction.meta || transaction.meta.err !== null) {
    reject('FEE_SETTLEMENT_TRANSACTION_FAILED');
  }
  if (typeof feeAccount !== 'string' || typeof feeMint !== 'string' ||
      typeof feeWallet !== 'string' || typeof baseAmount !== 'string' ||
      !/^[1-9][0-9]*$/.test(baseAmount) ||
      !Number.isInteger(feeBps) || feeBps < 1 || feeBps > 10000) {
    reject('FEE_SETTLEMENT_INPUT_INVALID');
  }
  if (finalized !== true) reject('FEE_SETTLEMENT_NOT_FINALIZED');
  if (feeAccountOwnerVerified !== true) reject('FEE_SETTLEMENT_FEE_ACCOUNT_OWNER_UNVERIFIED');
  const keys = transactionAccountKeys(transaction);
  const accountIndex = keys.indexOf(feeAccount);
  if (accountIndex < 0) reject('FEE_SETTLEMENT_FEE_ACCOUNT_NOT_IN_TRANSACTION');

  const pre = tokenAmountForIndex(
    transaction.meta.preTokenBalances, accountIndex, feeMint, feeWallet, true, true
  );
  const post = tokenAmountForIndex(
    transaction.meta.postTokenBalances, accountIndex, feeMint, feeWallet, true, true
  );
  if (post <= pre) reject('FEE_SETTLEMENT_NO_POSITIVE_FEE_TRANSFER');
  const received = (post - pre).toString();
  if (!feeMatchesBps(received, baseAmount, feeBps)) {
    reject('FEE_SETTLEMENT_AMOUNT_MISMATCH');
  }
  return {
    settled: true,
    feeAccount,
    feeMint,
    feeAmount: received,
    baseAmount,
    feeBps
  };
}

module.exports = { verifyQxFeeSettlement };
