'use strict';

const assert = require('node:assert/strict');
const { buildRaydiumDevnetSwap, DEVNET_HOST } = require('./adapters/raydium-devnet');

const wallet = '11111111111111111111111111111111';
const inputMint = 'So11111111111111111111111111111111111111112';
const outputMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const transaction = Buffer.from('raydium-devnet-unsigned-transaction-fixture').toString('base64');

class FakeVersionedTransaction {
  static deserialize() {
    return { message: { staticAccountKeys: [{ toBase58: () => wallet }] } };
  }
}

async function main() {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/compute/')) {
      return { ok: true, json: async () => ({
        success: true,
        data: {
          swapType: 'BaseIn', inputMint, outputMint, inputAmount: '1000000',
          outputAmount: '2000000', otherAmountThreshold: '1980000',
          slippageBps: 100, priceImpactPct: 0.001,
          routePlan: [{ poolId: wallet, inputMint, outputMint, feeMint: inputMint, feeAmount: '1000' }]
        }
      }) };
    }
    return { ok: true, json: async () => ({
      success: true, data: [{ transaction }]
    }) };
  };
  const result = await buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '1000000', slippageBps: 100
  }, { fetch, VersionedTransaction: FakeVersionedTransaction });
  assert.equal(result.cluster, 'devnet');
  assert.equal(result.provider, 'raydium');
  assert.equal(result.unsignedTransaction, transaction);
  assert.equal(result.quoteMetadata.wallet, wallet);
  assert.equal(result.quoteMetadata.inputMint, inputMint);
  assert.equal(result.quoteMetadata.outputMint, outputMint);
  assert.equal(result.quoteMetadata.inputAmount, '1000000');
  assert.equal(result.quoteMetadata.minimumOutputAmount, '1980000');
  assert.equal(result.quoteMetadata.routePlan[0].poolId, wallet);
  assert.ok(Date.parse(result.quoteMetadata.expiresAt) > Date.now());
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url.startsWith(DEVNET_HOST)));
  assert.equal(JSON.parse(calls[1].options.body).wallet, wallet);

  await assert.rejects(() => buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '0'
  }, { fetch, VersionedTransaction: FakeVersionedTransaction }), /INVALID_AMOUNT/);

  await assert.rejects(() => buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '1000000', slippageBps: 500
  }, { fetch, VersionedTransaction: FakeVersionedTransaction }), /INVALID_SLIPPAGE/);

  const badQuoteFetch = async (url, options) => {
    if (url.includes('/compute/')) return { ok: true, json: async () => ({
      success: true, data: {
        swapType: 'BaseIn', inputMint, outputMint, inputAmount: '1000000',
        outputAmount: '2000000', otherAmountThreshold: '2500000',
        slippageBps: 100, priceImpactPct: 0.001,
        routePlan: [{ poolId: wallet, inputMint, outputMint, feeMint: inputMint, feeAmount: '1000' }]
      }
    }) };
    return fetch(url, options);
  };
  await assert.rejects(() => buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '1000000', slippageBps: 100
  }, { fetch: badQuoteFetch, VersionedTransaction: FakeVersionedTransaction }),
  /RAYDIUM_QUOTE_INTENT_MISMATCH/);

  const brokenRouteFetch = async (url, options) => {
    if (url.includes('/compute/')) return { ok: true, json: async () => ({
      success: true, data: {
        swapType: 'BaseIn', inputMint, outputMint, inputAmount: '1000000',
        outputAmount: '2000000', otherAmountThreshold: '1980000',
        slippageBps: 100, priceImpactPct: 0.001,
        routePlan: [{ poolId: wallet, inputMint: outputMint, outputMint: inputMint,
          feeMint: outputMint, feeAmount: '1000' }]
      }
    }) };
    return fetch(url, options);
  };
  await assert.rejects(() => buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '1000000', slippageBps: 100
  }, { fetch: brokenRouteFetch, VersionedTransaction: FakeVersionedTransaction }),
  /RAYDIUM_ROUTE_PLAN_INVALID|RAYDIUM_ROUTE_PLAN_MINT_PATH_MISMATCH/);

  const badFeePayer = class {
    static deserialize() {
      return { message: { staticAccountKeys: [{ toBase58: () => '11111111111111111111111111111112' }] } };
    }
  };
  await assert.rejects(() => buildRaydiumDevnetSwap({
    wallet, inputMint, outputMint, amount: '1000000', slippageBps: 100
  }, { fetch, VersionedTransaction: badFeePayer }), /RAYDIUM_FEE_PAYER_MISMATCH/);

  console.log('Raydium Devnet builder tests: 5 passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
