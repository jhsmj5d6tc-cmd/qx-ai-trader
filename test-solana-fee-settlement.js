'use strict';

const assert = require('node:assert/strict');
const { verifyQxFeeSettlement } = require('./solana-fee-settlement');

let passed = 0;
function test(fn, label) {
  fn();
  passed++;
  console.log('PASS', label);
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
        accountIndex: 1,
        mint: feeMint,
        owner: feeWallet,
        uiTokenAmount: { amount: pre }
      }],
      postTokenBalances: [{
        accountIndex: 1,
        mint,
        owner,
        uiTokenAmount: { amount: post }
      }]
    }
  };
}

test(() => {
  const result = verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000', finalized: true, feeAccountOwnerVerified: true, feeBps: 50, finalized: true, feeAccountOwnerVerified: true
  });
  assert.deepEqual(result, {
    settled: true, feeAccount, feeMint, feeAmount: '50', baseAmount: '10000', feeBps: 50
  });
}, '50 bps transfer to QX fee account is confirmed from token balance deltas');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx({ post: '149' }), feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_AMOUNT_MISMATCH');
}, 'underpaid platform fee is rejected');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx({ owner: '11111111111111111111111111111112' }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_FEE_OWNER_MISMATCH');
}, 'fee balance not owned by QX is rejected');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_NO_POSITIVE_FEE_TRANSFER');
}, 'fee credited in a different mint is rejected');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx({ post: '99' }), feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_NO_POSITIVE_FEE_TRANSFER');
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx({ err: { InstructionError: [1, 'Custom'] } }),
    feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TRANSACTION_FAILED');
}, 'failed swaps and non-positive fee movements are rejected');

test(() => {
  const transaction = tx();
  transaction.meta.loadedAddresses = {
    writable: [feeAccount],
    readonly: []
  };
  transaction.transaction.message.accountKeys = [
    '11111111111111111111111111111111',
    'ComputeBudget111111111111111111111111111111'
  ];
  transaction.meta.preTokenBalances[0].accountIndex = 2;
  transaction.meta.postTokenBalances[0].accountIndex = 2;
  const result = verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  });
  assert.equal(result.settled, true);
}, 'fee account in v0 loaded addresses is resolved correctly');

test(() => {
  const transaction = tx();
  transaction.meta.postTokenBalances.push({ ...transaction.meta.postTokenBalances[0] });
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction, feeAccount, feeMint, feeWallet, baseAmount: '10000'
  }), error => error.code === 'FEE_SETTLEMENT_TOKEN_BALANCE_AMBIGUOUS');
}, 'ambiguous duplicate fee balance records are rejected');

test(() => {
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000',
    feeAccountOwnerVerified: true
  }), error => error.code === 'FEE_SETTLEMENT_NOT_FINALIZED');
  assert.throws(() => verifyQxFeeSettlement({ finalized: true, feeAccountOwnerVerified: true,
    transaction: tx(), feeAccount, feeMint, feeWallet, baseAmount: '10000',
    finalized: true
  }), error => error.code === 'FEE_SETTLEMENT_FEE_ACCOUNT_OWNER_UNVERIFIED');
}, 'unfinalized transactions and unverified fee accounts cannot unlock settlement');

console.log('All ' + passed + ' Solana settlement tests passed.');
