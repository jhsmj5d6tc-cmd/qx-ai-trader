'use strict';

const assert = require('node:assert/strict');
const { calculateOneDollarWithdrawalFeeLamports } = require('./qx-withdrawal-fee');

const now = 1_800_000_000_000;
const atPrice100 = calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '100000000', // $100.00 per SOL
  observedAtMs: now,
  nowMs: now
});
assert.deepEqual(atPrice100, {
  feeUsdCents: '100',
  solUsdPriceMicros: '100000000',
  feeLamports: '10000000',
  observedAtMs: now,
  ageMs: 0
});

const atPrice150 = calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '150000000',
  observedAtMs: now - 1_000,
  nowMs: now
});
assert.equal(atPrice150.feeLamports, '6666667'); // ceil, never under-collect

assert.throws(() => calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '0', observedAtMs: now, nowMs: now
}), { code: 'WITHDRAWAL_PRICE_INVALID' });
assert.throws(() => calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '100000000', observedAtMs: now - 30_001, nowMs: now
}), { code: 'WITHDRAWAL_PRICE_STALE' });
assert.throws(() => calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '100000000', observedAtMs: now + 5_001, nowMs: now
}), { code: 'WITHDRAWAL_PRICE_STALE' });
assert.throws(() => calculateOneDollarWithdrawalFeeLamports({
  solUsdPriceMicros: '100000000', observedAtMs: now, nowMs: now, maxAgeMs: 0
}), { code: 'WITHDRAWAL_PRICE_TIMESTAMP_INVALID' });

console.log('qx-withdrawal-fee tests passed');
