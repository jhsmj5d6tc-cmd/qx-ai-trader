'use strict';

const assert = require('node:assert/strict');
const { findExistingFeeTokenAccount, inspectExistingFeeTokenAccountInfo } = require('./solana-fee-account-discovery');

const mint = 'So11111111111111111111111111111111111111112';
const feeWallet = '5QC95swKERfFsRCj3pD7eqP3WqEcuq1L2kEZafJRhPtj';
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const tokenAccount = '11111111111111111111111111111111';
const tokenPrograms = new Set([tokenProgram]);

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) number = number * 58n + BigInt(alphabet.indexOf(char));
  let hex = number.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === '1') zeroes++;
  return Buffer.concat([Buffer.alloc(zeroes), body]);
}

function tokenData({ accountMint = mint, authority = feeWallet, state = 1 } = {}) {
  const data = Buffer.alloc(165);
  decodeBase58(accountMint).copy(data, 0);
  decodeBase58(authority).copy(data, 32);
  data[108] = state;
  return data.toString('base64');
}

function rpcWith(value) {
  return async (method, params) => {
    assert.equal(method, 'getTokenAccountsByOwner');
    assert.deepEqual(params, [feeWallet, { mint }, { encoding: 'base64', commitment: 'confirmed' }]);
    return value;
  };
}

async function run() {
  const valid = {
    pubkey: tokenAccount,
    account: { owner: tokenProgram, executable: false, data: [tokenData(), 'base64'] }
  };

  const verified = inspectExistingFeeTokenAccountInfo({
    accountAddress: tokenAccount,
    accountInfo: valid.account,
    expectedMint: mint,
    feeWallet,
    tokenPrograms
  });
  assert.deepEqual(verified, {
    account: tokenAccount, mint, owner: feeWallet, tokenProgram
  });
  console.log('PASS submit-time fee account inspection accepts a valid existing account');

  assert.throws(() => inspectExistingFeeTokenAccountInfo({
    accountAddress: tokenAccount,
    accountInfo: { ...valid.account, executable: true },
    expectedMint: mint, feeWallet, tokenPrograms
  }), error => error.code === 'FEE_TOKEN_ACCOUNT_DATA_INVALID');
  console.log('PASS submit-time inspection rejects executable account data');

  assert.throws(() => inspectExistingFeeTokenAccountInfo({
    accountAddress: tokenAccount,
    accountInfo: { ...valid.account, data: ['not-base64!', 'base64'] },
    expectedMint: mint, feeWallet, tokenPrograms
  }), error => error.code === 'FEE_TOKEN_ACCOUNT_DATA_INVALID');
  console.log('PASS submit-time inspection rejects malformed base64 account data');

  assert.throws(() => inspectExistingFeeTokenAccountInfo({
    accountAddress: tokenAccount,
    accountInfo: { ...valid.account, owner: '11111111111111111111111111111111' },
    expectedMint: mint, feeWallet, tokenPrograms
  }), error => error.code === 'FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT');
  console.log('PASS submit-time inspection rejects non-token program ownership');

  const found = await findExistingFeeTokenAccount({
    rpcRequest: rpcWith({ value: [valid] }),
    feeWallet, mint, tokenPrograms
  });
  assert.deepEqual(found, {
    account: tokenAccount, mint, owner: feeWallet, tokenProgram
  });
  console.log('PASS discovers a pre-existing initialized account owned by QX');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [] }), feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_NOT_FOUND'
  );
  console.log('PASS refuses to create or substitute an account when none exists');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [{
        ...valid,
        account: { owner: tokenProgram, executable: false, data: [tokenData({ state: 2 }), 'base64'] }
      }] }),
      feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_FROZEN'
  );
  console.log('PASS rejects frozen accounts');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [{
        ...valid,
        account: { owner: tokenProgram, executable: false, data: [tokenData({ authority: tokenAccount }), 'base64'] }
      }] }),
      feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_OWNER_MISMATCH'
  );
  console.log('PASS rejects token accounts not controlled by the QX fee wallet');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [valid] }),
      feeWallet, mint, tokenPrograms: new Set()
    }),
    error => error.code === 'FEE_ACCOUNT_DISCOVERY_INPUT_INVALID'
  );
  console.log('PASS validates discovery configuration');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [{
        ...valid,
        account: { owner: tokenProgram, executable: true, data: [tokenData(), 'base64'] }
      }] }),
      feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_DATA_INVALID'
  );
  console.log('PASS rejects executable accounts');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: rpcWith({ value: [{
        ...valid,
        account: { owner: tokenProgram, executable: false, data: [tokenData(), 'jsonParsed'] }
      }] }),
      feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_DATA_INVALID'
  );
  console.log('PASS rejects unexpected RPC account-data encodings');

  await assert.rejects(
    () => findExistingFeeTokenAccount({
      rpcRequest: async () => ({ value: [{
        pubkey: 'not-a-solana-address',
        account: { owner: tokenProgram, executable: false, data: [tokenData(), 'base64'] }
      }] }),
      feeWallet, mint, tokenPrograms
    }),
    error => error.code === 'FEE_TOKEN_ACCOUNT_DATA_INVALID'
  );
  console.log('PASS rejects malformed account addresses');

  console.log('All Solana fee-account discovery tests passed.');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
