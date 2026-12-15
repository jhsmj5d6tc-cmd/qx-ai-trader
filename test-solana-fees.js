'use strict';

const assert = require('node:assert/strict');
const { feeMatchesBps, inspectFeeTokenAccountData } = require('./solana-fees');

let passed = 0;
function test(fn, label) { fn(); passed++; console.log('PASS', label); }

const mint = 'So11111111111111111111111111111111111111112';
const owner = '11111111111111111111111111111111';
function decode(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const ch of value) n = n * 58n + BigInt(alphabet.indexOf(ch));
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros++;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}
function tokenData(state = 1) {
  const data = Buffer.alloc(165);
  decode(mint).copy(data, 0);
  decode(owner).copy(data, 32);
  data[108] = state;
  return data;
}

test(() => {
  assert.equal(feeMatchesBps('50', '10000', 50), true);
  assert.equal(feeMatchesBps('49', '10000', 50), true);
  assert.equal(feeMatchesBps('48', '10000', 50), false);
  assert.equal(feeMatchesBps('0', '10000', 50), false);
  assert.equal(feeMatchesBps('1', '0', 50), false);
}, '50 bps arithmetic uses integer precision and one-token-unit tolerance');

test(() => {
  assert.deepEqual(inspectFeeTokenAccountData(tokenData(), mint, owner), { valid: true, reason: null });
}, 'initialized token account validates mint and QX owner');

test(() => {
  assert.equal(inspectFeeTokenAccountData(tokenData(2), mint, owner).reason, 'FEE_TOKEN_ACCOUNT_FROZEN');
  assert.equal(inspectFeeTokenAccountData(tokenData(0), mint, owner).reason, 'FEE_TOKEN_ACCOUNT_NOT_INITIALIZED');
}, 'frozen and uninitialized fee accounts are rejected');

test(() => {
  assert.equal(inspectFeeTokenAccountData(tokenData(), owner, owner).reason, 'FEE_TOKEN_ACCOUNT_MINT_MISMATCH');
  assert.equal(inspectFeeTokenAccountData(tokenData(), mint, mint).reason, 'FEE_TOKEN_ACCOUNT_OWNER_MISMATCH');
  assert.equal(inspectFeeTokenAccountData(Buffer.alloc(20), mint, owner).reason, 'FEE_TOKEN_ACCOUNT_DATA_INVALID');
}, 'wrong mint, wrong owner, and truncated token accounts are rejected');

console.log('All ' + passed + ' Solana fee tests passed.');
