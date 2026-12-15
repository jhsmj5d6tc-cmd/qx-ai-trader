'use strict';

const assert = require('node:assert/strict');
const { solToLamports, validateFundingAmount, verifyFundingReceipt } = require('./solana-funding');

let passed = 0;
function test(fn, label) { fn(); passed++; }

test(() => assert.equal(solToLamports('1'), 1000000000n), 'whole SOL conversion');
test(() => assert.equal(solToLamports('0.000000001'), 1n), 'one lamport conversion');
test(() => assert.equal(solToLamports('2.125'), 2125000000n), 'fractional SOL conversion');
test(() => assert.throws(() => solToLamports('0.0000000001'), { code: 'FUNDING_AMOUNT_INVALID' }), 'reject precision beyond lamports');
test(() => assert.throws(() => solToLamports('-1'), { code: 'FUNDING_AMOUNT_INVALID' }), 'reject negative amount');
test(() => assert.throws(() => solToLamports('1e-3'), { code: 'FUNDING_AMOUNT_INVALID' }), 'reject scientific notation');
test(() => assert.deepEqual(validateFundingAmount({ amountSol: '1.25', confirmedBalanceLamports: '2000000000', feeReserveLamports: '10000000' }), { lamports: '1250000000', maximumLamports: '1990000000' }), 'validate amount with network fee reserve');
test(() => assert.throws(() => validateFundingAmount({ amountSol: '2', confirmedBalanceLamports: '2000000000', feeReserveLamports: '10000000' }), { code: 'FUNDING_AMOUNT_EXCEEDS_AVAILABLE_BALANCE' }), 'reject amount exceeding available balance');
test(() => assert.throws(() => validateFundingAmount({ amountSol: '1', confirmedBalanceLamports: '10000000', feeReserveLamports: '10000000' }), { code: 'FUNDING_INSUFFICIENT_NETWORK_FEE_RESERVE' }), 'reject balance consumed by reserve');

const tx = {
  slot: 123,
  transaction: {
    signatures: ['sig-test'],
    message: { accountKeys: [{ pubkey: 'phantom-user', signer: true, writable: true }, { pubkey: 'qx-wallet', signer: false, writable: true }], instructions: [{
      program: 'system',
      parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'qx-wallet', lamports: 500000000 } }
    }] }
  },
  meta: { err: null }
};
test(() => assert.deepEqual(
  verifyFundingReceipt({ transaction: tx, finalized: true, finalized: true, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }),
  { verified: true, signature: 'sig-test', sender: 'phantom-user', recipient: 'qx-wallet', lamports: '500000000', slot: 123 }
), 'verify exact confirmed transfer');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: { ...tx, meta: { err: { InstructionError: [0, 'Custom'] } } }, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }), 'reject failed transaction');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: tx, expectedSignature: 'other', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }), 'reject signature mismatch');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: tx, expectedSignature: 'sig-test', expectedSender: 'attacker', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }), 'reject sender mismatch');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: tx, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'wrong-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }), 'reject recipient mismatch');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: tx, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000001' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }), 'reject amount mismatch');

test(() => assert.throws(() => verifyFundingReceipt({ transaction: { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message, instructions: [...tx.transaction.message.instructions, { program: 'system', parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'attacker', lamports: 1 } } }] } } }, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }), 'reject additional System Program transfer');

test(() => assert.throws(() => verifyFundingReceipt({ transaction: tx, finalized: false, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }), 'reject non-finalized transaction');
test(() => assert.throws(() => verifyFundingReceipt({ transaction: { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message, accountKeys: [{ pubkey: 'phantom-user', signer: false }, { pubkey: 'qx-wallet', signer: false }] } } }, finalized: true, expectedSignature: 'sig-test', expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000' }), { code: 'FUNDING_SENDER_NOT_FEE_PAYER_SIGNER' }), 'reject sender that did not sign as fee payer');
console.log('solana-funding tests passed:', passed);
