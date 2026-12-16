'use strict';
const assert = require('node:assert/strict');
const { decimalToScaled, verifyJobNotional } = require('./solana-notional');
const mint = 'So11111111111111111111111111111111111111112';
const now = Date.parse('2026-12-16T02:00:00.000Z');
const job = { amountRaw: '1000000000', notionalUsd: '200', maxTradeUsd: '200', budgetUsd: '500' };
const connection = { getSlot: async () => 5000 };
function fetchPrice(price = {}) {
  return async (url, options) => {
    assert.ok(url.includes(encodeURIComponent(mint)));
    assert.equal(options.headers['x-api-key'], 'test-key');
    return { ok: true, json: async () => ({
      [mint]: {
        usdPrice: 150, decimals: 9, blockId: 4990,
        createdAt: new Date(now - 1000).toISOString(), ...price
      }
    }) };
  };
}
async function main() {
  assert.equal(decimalToScaled('12.345'), 1234500000n);
  const result = await verifyJobNotional({
    job, inputMint: mint, connection, fetchImpl: fetchPrice(),
    apiKey: 'test-key', now: () => now
  });
  assert.equal(result.actualNotionalUsd, '150.00000000');
  await assert.rejects(() => verifyJobNotional({
    job: { ...job, notionalUsd: '100' }, inputMint: mint, connection,
    fetchImpl: fetchPrice(), apiKey: 'test-key', now: () => now
  }), e => e.code === 'SOLANA_NOTIONAL_EXCEEDS_REQUESTED_NOTIONAL');
  await assert.rejects(() => verifyJobNotional({
    job: { ...job, maxTradeUsd: '100' }, inputMint: mint, connection,
    fetchImpl: fetchPrice(), apiKey: 'test-key', now: () => now
  }), e => e.code === 'SOLANA_NOTIONAL_EXCEEDS_AUTHORIZED_LIMIT');
  await assert.rejects(() => verifyJobNotional({
    job, inputMint: mint, connection,
    fetchImpl: fetchPrice({ createdAt: new Date(now - 60_000).toISOString() }),
    apiKey: 'test-key', now: () => now
  }), e => e.code === 'SOLANA_NOTIONAL_PRICE_STALE');
  await assert.rejects(() => verifyJobNotional({
    job, inputMint: mint, connection: { getSlot: async () => 6000 },
    fetchImpl: fetchPrice(), apiKey: 'test-key', now: () => now
  }), e => e.code === 'SOLANA_NOTIONAL_PRICE_SLOT_STALE');
  await assert.rejects(() => verifyJobNotional({
    job, inputMint: mint, connection,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    apiKey: 'test-key', now: () => now
  }), e => e.code === 'SOLANA_NOTIONAL_PRICE_INVALID');
  console.log('Solana notional tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
