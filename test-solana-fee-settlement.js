'use strict';

const assert = require('node:assert/strict');
const { verifyQxFeeSettlement } = require('./solana-fee-settlement');

let passed = 0;
function test(fn, label) {
  fn();
  passed++;
  console.log('PASS', label);
}
function verify(args) {
  return verifyQxFeeSettlement({
    finalized: true,
    feeAccountOwnerVerified: true,
    ...args
  });
}

const feeAccount = 'FeeAccount111111111111111111111111111111';
const feeMint = 'So11111111111111111111111111111111111111112';
const feeWallet = '11111111111111111111111111111111';

function tx({ pre = '100', post = '150', owner = feeWallet, mint = feeMint, err = null } = {}) {
  return {
    transaction: {
      message: {
        accountKeys: [
          '11111111111111111111111111111111',
          feeAccount,
          'ComputeBudget111111111111111111111111111111'
        ]
      }
    },
    meta: {
      err,
      preTokenBalances: [{
        accountIndex: 1, mint: feeMint, owner: feeWallet,
        uiTokenAmount: { amount: pre }
      }],
      postTokenBalances: [{
        accountIndex: 1, mint, owner,
        uiTokenAmount: { amount: post }
      }]
    }
  };
}

test(() => {
  const result = verify({
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000', feeBps: 50
  });
  assert.deepEqual(result, {
    settled: true, feeAccount, feeMint, feeAmount: '50', baseAmount: '10000', feeBps: 50
  });
}, '50 bps transfer to QX fee account is confirmed from token balance deltas');

test(() => {
  assert.throws(() => verify({
    transaction: tx({ post: '148' }), feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_AMOUNT_MISMATCH');
}, 'underpaid platform fee is rejected');

test(() => {
  assert.throws(() => verify({
    transaction: tx({ owner: '11111111111111111111111111111112' }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_FEE_OWNER_MISMATCH');
}, 'fee balance not owned by QX is rejected');

test(() => {
  const transaction = tx();
  delete transaction.meta.postTokenBalances[0].owner;
  assert.throws(() => verify({
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_FEE_OWNER_MISSING');
}, 'post-transaction balance without an explicit owner is rejected');

test(() => {
  const transaction = tx();
  delete transaction.meta.preTokenBalances[0].owner;
  assert.throws(() => verify({
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_FEE_OWNER_MISSING');
}, 'pre-transaction balance without an explicit owner is rejected');

test(() => {
  assert.throws(() => verify({
    transaction: tx({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TOKEN_BALANCE_MISSING');
}, 'fee credited in a different mint is rejected');

test(() => {
  assert.throws(() => verify({
    transaction: tx({ post: '99' }), feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_NO_POSITIVE_FEE_TRANSFER');
  assert.throws(() => verify({
    transaction: tx({ err: { InstructionError: [1, 'Custom'] } }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TRANSACTION_FAILED');
}, 'failed swaps and non-positive fee movements are rejected');

test(() => {
  const transaction = tx();
  transaction.meta.loadedAddresses = { writable: [feeAccount], readonly: [] };
  transaction.transaction.message.accountKeys = [
    '11111111111111111111111111111111',
    'ComputeBudget111111111111111111111111111111'
  ];
  transaction.meta.preTokenBalances[0].accountIndex = 2;
  transaction.meta.postTokenBalances[0].accountIndex = 2;
  assert.equal(verify({
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }).settled, true);
}, 'fee account in v0 loaded addresses is resolved correctly');

test(() => {
  const transaction = tx();
  transaction.meta.preTokenBalances = [];
  assert.throws(() => verify({
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TOKEN_BALANCE_MISSING');
}, 'missing pre-transaction fee balance cannot be mistaken for a new fee');

test(() => {
  const transaction = tx();
  transaction.meta.postTokenBalances.push({ ...transaction.meta.postTokenBalances[0] });
  assert.throws(() => verify({
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TOKEN_BALANCE_AMBIGUOUS');
}, 'ambiguous duplicate fee balance records are rejected');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000',
    finalized: false, feeAccountOwnerVerified: true
  }), error => error.code === 'FEE_SETTLEMENT_NOT_FINALIZED');
  assert.throws(() => verifyQxFeeSettlement({
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000',
    finalized: true, feeAccountOwnerVerified: false
  }), error => error.code === 'FEE_SETTLEMENT_FEE_ACCOUNT_OWNER_UNVERIFIED');
}, 'unfinalized transactions and unverified fee accounts cannot unlock settlement');

console.log('All ' + passed + ' Solana settlement tests passed.');
