'use strict';

const assert = require('node:assert/strict');
const { waitForFinalizedTransaction } = require('./solana-confirmation');

let passed = 0;
async function test(fn, label) {
  await fn();
  passed++;
  console.log('PASS', label);
}
function clock() {
  let value = 0;
  return {
    now: () => value,
    sleep: async ms => { value += ms; }
  };
}
const signature = '1'.repeat(88);
const transaction = { transaction: { signatures: [signature] }, meta: { err: null } };

async function main() {
  await test(async () => {
    const time = clock();
    const connection = {
      getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', confirmations: null, err: null }] }),
      getTransaction: async (_signature, options) => {
        assert.equal(options.commitment, 'finalized');
        assert.equal(options.maxSupportedTransactionVersion, 0);
        return transaction;
      }
    };
    const result = await waitForFinalizedTransaction({
      connection, signature, timeoutMs: 10, pollIntervalMs: 1,
      sleep: time.sleep, now: time.now
    });
    assert.equal(result.state, 'finalized');
    assert.equal(result.transaction, transaction);
  }, 'only finalized transaction with matching signature is returned');

  await test(async () => {
    const time = clock();
    const connection = {
      getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', confirmations: null, err: { InstructionError: [0, 'Custom'] } }] }),
      getTransaction: async () => { throw new Error('must not fetch failed tx'); }
    };
    const result = await waitForFinalizedTransaction({
      connection, signature, timeoutMs: 10, pollIntervalMs: 1,
      sleep: time.sleep, now: time.now
    });
    assert.equal(result.state, 'failed');
  }, 'finalized on-chain error is reported as failed');

  await test(async () => {
    const time = clock();
    const connection = {
      getSignatureStatuses: async () => ({ value: [null] }),
      getTransaction: async () => null
    };
    const result = await waitForFinalizedTransaction({
      connection, signature, timeoutMs: 3, pollIntervalMs: 1,
      sleep: time.sleep, now: time.now
    });
    assert.deepEqual(result, { state: 'unknown', reason: 'FINALIZED_CONFIRMATION_TIMEOUT' });
  }, 'timeout becomes unknown and never implies a retry');

  await test(async () => {
    const time = clock();
    const connection = {
      getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', confirmations: null, err: null }] }),
      getTransaction: async () => ({ transaction: { signatures: ['2'.repeat(88)] }, meta: { err: null } })
    };
    const result = await waitForFinalizedTransaction({
      connection, signature, timeoutMs: 10, pollIntervalMs: 1,
      sleep: time.sleep, now: time.now
    });
    assert.equal(result.state, 'failed');
    assert.equal(result.error, 'FINALIZED_TRANSACTION_SIGNATURE_MISMATCH');
  }, 'a mismatched finalized transaction signature is rejected');

  await test(async () => {
    const time = clock();
    let calls = 0;
    const connection = {
      getSignatureStatuses: async () => {
        calls++;
        if (calls === 1) throw new Error('RPC unavailable');
        return { value: [{ confirmationStatus: 'finalized', confirmations: null, err: null }] };
      },
      getTransaction: async () => transaction
    };
    const result = await waitForFinalizedTransaction({
      connection, signature, timeoutMs: 10, pollIntervalMs: 1,
      sleep: time.sleep, now: time.now
    });
    assert.equal(result.state, 'finalized');
    assert.equal(calls, 2);
  }, 'temporary RPC failures are polled without resubmitting');

  console.log('All ' + passed + ' Solana confirmation tests passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
