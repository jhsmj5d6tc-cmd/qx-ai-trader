'use strict';

const assert = require('node:assert/strict');
const { solToLamports, validateFundingAmount, verifyFundingReceipt } = require('./solana-funding');

let passed = 0;
function test(fn) { fn(); passed++; }

test(() => assert.equal(solToLamports('1'), 1000000000n));
test(() => assert.equal(solToLamports('0.000000001'), 1n));
test(() => assert.equal(solToLamports('2.125'), 2125000000n));
test(() => assert.throws(() => solToLamports('0.0000000001'), { code: 'FUNDING_AMOUNT_INVALID' }));
test(() => assert.throws(() => solToLamports('-1'), { code: 'FUNDING_AMOUNT_INVALID' }));
test(() => assert.throws(() => solToLamports('1e-3'), { code: 'FUNDING_AMOUNT_INVALID' }));
test(() => assert.deepEqual(
  validateFundingAmount({ amountSol: '1.25', confirmedBalanceLamports: '2000000000', feeReserveLamports: '10000000' }),
  { lamports: '1250000000', maximumLamports: '1990000000' }
));
test(() => assert.throws(() => validateFundingAmount({ amountSol: '2', confirmedBalanceLamports: '2000000000', feeReserveLamports: '10000000' }), { code: 'FUNDING_AMOUNT_EXCEEDS_AVAILABLE_BALANCE' }));
test(() => assert.throws(() => validateFundingAmount({ amountSol: '1', confirmedBalanceLamports: '10000000', feeReserveLamports: '10000000' }), { code: 'FUNDING_INSUFFICIENT_NETWORK_FEE_RESERVE' }));

const tx = {
  slot: 123,
  transaction: {
    signatures: ['sig-test'],
    message: {
      accountKeys: [
        { pubkey: 'phantom-user', signer: true, writable: true },
        { pubkey: 'qx-wallet', signer: false, writable: true }
      ],
      instructions: [{
        program: 'system',
        parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'qx-wallet', lamports: 500000000 } }
      }]
    }
  },
  meta: { err: null }
};
const expected = {
  transaction: tx, signatureStatus: { confirmationStatus: 'finalized', err: null, slot: 123 }, expectedSignature: 'sig-test',
  expectedSender: 'phantom-user', expectedRecipient: 'qx-wallet', expectedLamports: '500000000'
};

test(() => assert.deepEqual(
  verifyFundingReceipt(expected),
  { verified: true, signature: 'sig-test', sender: 'phantom-user', recipient: 'qx-wallet', lamports: '500000000', slot: 123 }
));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, transaction: { ...tx, meta: { err: { InstructionError: [0, 'Custom'] } } } }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, expectedSignature: 'other' }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, expectedSender: 'attacker' }), { code: 'FUNDING_SENDER_NOT_FEE_PAYER_SIGNER' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, expectedRecipient: 'wrong-wallet' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, expectedLamports: '500000001' }), { code: 'FUNDING_TRANSFER_NOT_EXACTLY_MATCHED' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, signatureStatus: { confirmationStatus: 'confirmed', err: null, slot: 123 } }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }));
test(() => assert.throws(() => verifyFundingReceipt({
  ...expected,
  transaction: { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message, accountKeys: [{ pubkey: 'phantom-user', signer: false }, { pubkey: 'qx-wallet', signer: false }] } } }
}), { code: 'FUNDING_SENDER_NOT_FEE_PAYER_SIGNER' }));
test(() => assert.throws(() => verifyFundingReceipt({
  ...expected,
  transaction: { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message, instructions: [...tx.transaction.message.instructions, {
    program: 'system', parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'attacker', lamports: 1 } }
  }] } } }
}), { code: 'FUNDING_TRANSACTION_INSTRUCTIONS_INVALID' }));



test(() => assert.throws(() => verifyFundingReceipt({ ...expected, signatureStatus: { confirmationStatus: 'finalized', err: null, slot: 124 } }), { code: 'FUNDING_FINALIZED_SLOT_MISMATCH' }));
test(() => assert.throws(() => verifyFundingReceipt({ ...expected, signatureStatus: { confirmationStatus: 'finalized', err: { InstructionError: [0, 'Custom'] }, slot: 123 } }), { code: 'FUNDING_TRANSACTION_NOT_CONFIRMED' }));

test(() => assert.throws(() => verifyFundingReceipt({
  ...expected,
  transaction: { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message, instructions: [...tx.transaction.message.instructions, {
    program: 'spl-token', parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'attacker', amount: '1' } }
  }] } } }
}), { code: 'FUNDING_TRANSACTION_INSTRUCTIONS_INVALID' }));
test(() => assert.throws(() => verifyFundingReceipt({
  ...expected,
  transaction: { ...tx, meta: { ...tx.meta, innerInstructions: [{ index: 0, instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: 'phantom-user', destination: 'attacker', lamports: 1 } } }] }] } }
}), { code: 'FUNDING_TRANSACTION_INSTRUCTIONS_INVALID' }));

console.log('solana-funding tests passed:', passed);
