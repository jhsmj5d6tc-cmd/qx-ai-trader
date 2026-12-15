'use strict';

const assert = require('node:assert/strict');
const { Keypair, SystemProgram } = require('@solana/web3.js');
const {
  buildNativeSolFeeInstruction,
  calculateNativeSolFeeLamports,
  verifyNativeSolFeeSettlement
} = require('./solana-native-fee');

let passed = 0;
function test(fn, label) {
  fn();
  passed++;
  console.log('PASS', label);
}

const taker = Keypair.generate().publicKey.toBase58();
const feeWallet = Keypair.generate().publicKey.toBase58();

test(() => {
  assert.equal(calculateNativeSolFeeLamports('1000000000', 50), '5000000');
  assert.equal(calculateNativeSolFeeLamports('200', 50), '1');
  assert.throws(() => calculateNativeSolFeeLamports('1', 50), e => e.code === 'NATIVE_SOL_FEE_AMOUNT_INVALID');
}, 'native SOL fee is calculated in integer lamports and rounded up');

test(() => {
  assert.throws(() => calculateNativeSolFeeLamports('0'), e => e.code === 'NATIVE_SOL_FEE_INPUT_INVALID');
  assert.throws(() => calculateNativeSolFeeLamports('100', 0), e => e.code === 'NATIVE_SOL_FEE_INPUT_INVALID');
  assert.throws(() => calculateNativeSolFeeLamports('100', 10000), e => e.code === 'NATIVE_SOL_FEE_AMOUNT_INVALID');
}, 'invalid or fee-consuming base amounts are rejected');

test(() => {
  const result = buildNativeSolFeeInstruction({
    taker, feeWallet, baseAmountLamports: '1000000000'
  });
  assert.equal(result.feeLamports, '5000000');
  assert.equal(result.instruction.programId.toBase58(), SystemProgram.programId.toBase58());
  assert.equal(result.instruction.keys[0].pubkey.toBase58(), taker);
  assert.equal(result.instruction.keys[1].pubkey.toBase58(), feeWallet);
  assert.equal(result.instruction.data.readBigUInt64LE(4), 5000000n);
}, 'fee instruction is a native System Program transfer from the connected wallet to QX');

test(() => {
  assert.throws(() => buildNativeSolFeeInstruction({
    taker, feeWallet: taker, baseAmountLamports: '1000000000'
  }), e => e.code === 'NATIVE_SOL_FEE_SELF_TRANSFER');
}, 'self-directed fee transfer is rejected');

function transaction({ before = 1000, after = 1005, err = null } = {}) {
  return {
    transaction: { message: { accountKeys: [taker, feeWallet] } },
    meta: { err, preBalances: [5000, before], postBalances: [4000, after] }
  };
}

test(() => {
  const result = verifyNativeSolFeeSettlement({
    transaction: transaction(),
    feeWallet,
    feeAmountLamports: '5',
    finalized: true
  });
  assert.deepEqual(result, {
    settled: true, feeWallet, feeAmountLamports: '5', feeBps: 50
  });
}, 'finalized native SOL balance delta proves the exact QX wallet receipt');

test(() => {
  assert.throws(() => verifyNativeSolFeeSettlement({
    transaction: transaction({ after: 1004 }),
    feeWallet, feeAmountLamports: '5', finalized: true
  }), e => e.code === 'NATIVE_SOL_FEE_AMOUNT_MISMATCH');
  assert.throws(() => verifyNativeSolFeeSettlement({
    transaction: transaction({ after: 1000 }),
    feeWallet, feeAmountLamports: '5', finalized: true
  }), e => e.code === 'NATIVE_SOL_FEE_NOT_RECEIVED');
}, 'missing or underpaid native SOL transfer cannot pass settlement');

test(() => {
  assert.throws(() => verifyNativeSolFeeSettlement({
    transaction: transaction({ err: { InstructionError: [0, 'Custom'] } }),
    feeWallet, feeAmountLamports: '5', finalized: true
  }), e => e.code === 'NATIVE_SOL_FEE_TRANSACTION_FAILED');
  assert.throws(() => verifyNativeSolFeeSettlement({
    transaction: transaction(), feeWallet, feeAmountLamports: '5', finalized: false
  }), e => e.code === 'NATIVE_SOL_FEE_NOT_FINALIZED');
}, 'failed or non-finalized transactions cannot pass settlement');

test(() => {
  const tx = transaction();
  tx.meta.loadedAddresses = { writable: [feeWallet], readonly: [] };
  tx.transaction.message.accountKeys = [taker];
  tx.meta.preBalances = [5000, 1000];
  tx.meta.postBalances = [4000, 1005];
  assert.equal(verifyNativeSolFeeSettlement({
    transaction: tx, feeWallet, feeAmountLamports: '5', finalized: true
  }).settled, true);
}, 'fee wallet in v0 loaded writable addresses is resolved');

console.log('All ' + passed + ' native SOL fee tests passed.');
