'use strict';

const DEVNET_HOST = 'https://transaction-v1-devnet.raydium.io';

function assertAddress(value, field) {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
    throw new Error('INVALID_' + field.toUpperCase());
  }
}

function assertAmount(value) {
  if (typeof value !== 'string' || !/^\d{1,30}$/.test(value) || BigInt(value) <= 0n) {
    throw new Error('INVALID_AMOUNT');
  }
}

function validateRoutePlan(routePlan, inputMint, outputMint) {
  if (!Array.isArray(routePlan) || routePlan.length === 0 || routePlan.length > 8) {
    throw new Error('RAYDIUM_ROUTE_PLAN_INVALID');
  }
  let expectedInput = inputMint;
  for (const step of routePlan) {
    if (!step || typeof step !== 'object' ||
        typeof step.poolId !== 'string' ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(step.poolId) ||
        typeof step.inputMint !== 'string' ||
        typeof step.outputMint !== 'string' ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(step.inputMint) ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(step.outputMint) ||
        step.inputMint !== expectedInput || step.inputMint === step.outputMint ||
        typeof step.feeMint !== 'string' ||
        ![step.inputMint, step.outputMint].includes(step.feeMint) ||
        typeof step.feeAmount !== 'string' || !/^\d{1,30}$/.test(step.feeAmount) ||
        (step.feeRate !== undefined && (!Number.isFinite(Number(step.feeRate)) || Number(step.feeRate) < 0))) {
      throw new Error('RAYDIUM_ROUTE_PLAN_INVALID');
    }
    expectedInput = step.outputMint;
  }
  if (expectedInput !== outputMint) throw new Error('RAYDIUM_ROUTE_PLAN_MINT_PATH_MISMATCH');
}

async function fetchJson(url, options, fetchImpl) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15000) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.success !== true) {
    const error = new Error('RAYDIUM_DEVNET_REQUEST_FAILED');
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function buildRaydiumDevnetSwap(input, dependencies = {}) {
  const fetchImpl = dependencies.fetch || global.fetch;
  const VersionedTransaction = dependencies.VersionedTransaction ||
    require('@solana/web3.js').VersionedTransaction;
  if (typeof fetchImpl !== 'function') throw new Error('FETCH_UNAVAILABLE');
  assertAddress(input.wallet, 'wallet');
  assertAddress(input.inputMint, 'input_mint');
  assertAddress(input.outputMint, 'output_mint');
  if (input.inputMint === input.outputMint) throw new Error('IDENTICAL_SWAP_MINTS');
  assertAmount(input.amount);
  const slippageBps = input.slippageBps === undefined ? 50 : Number(input.slippageBps);
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 100) {
    throw new Error('INVALID_SLIPPAGE');
  }

  const query = new URLSearchParams({
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    amount: input.amount,
    slippageBps: String(slippageBps),
    txVersion: 'V0'
  });
  const quote = await fetchJson(`${DEVNET_HOST}/compute/swap-base-in?${query}`, {
    headers: { accept: 'application/json' }
  }, fetchImpl);
  const quoteData = quote.data;
  const outputAmount = quoteData && String(quoteData.outputAmount);
  const minimumOutputAmount = quoteData && String(quoteData.otherAmountThreshold);
  const quoteSlippageBps = quoteData && Number(quoteData.slippageBps);
  const priceImpactPct = quoteData && Number(quoteData.priceImpactPct);
  if (!quoteData || quoteData.inputMint !== input.inputMint ||
      quoteData.outputMint !== input.outputMint ||
      String(quoteData.inputAmount) !== input.amount ||
      quoteData.swapType !== 'BaseIn' ||
      !/^\d+$/.test(outputAmount || '') || BigInt(outputAmount || '0') <= 0n ||
      !/^\d+$/.test(minimumOutputAmount || '') || BigInt(minimumOutputAmount || '0') <= 0n ||
      BigInt(minimumOutputAmount || '0') > BigInt(outputAmount || '0') ||
      quoteSlippageBps !== slippageBps ||
      !Number.isFinite(priceImpactPct) || priceImpactPct < 0 || priceImpactPct > 100) {
    throw new Error('RAYDIUM_QUOTE_INTENT_MISMATCH');
  }
  validateRoutePlan(quoteData.routePlan, input.inputMint, input.outputMint);

  const built = await fetchJson(`${DEVNET_HOST}/transaction/swap-base-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      computeUnitPriceMicroLamports: '0',
      swapResponse: quoteData,
      txVersion: 'V0',
      wallet: input.wallet,
      wrapSol: input.inputMint === 'So11111111111111111111111111111111111111112',
      unwrapSol: input.outputMint === 'So11111111111111111111111111111111111111112'
    })
  }, fetchImpl);

  if (!Array.isArray(built.data) || built.data.length !== 1 ||
      typeof built.data[0].transaction !== 'string') {
    throw new Error('RAYDIUM_TRANSACTION_COUNT_UNSUPPORTED');
  }
  const unsignedTransaction = built.data[0].transaction;
  if (unsignedTransaction.length < 32 || unsignedTransaction.length > 3000000 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(unsignedTransaction)) {
    throw new Error('INVALID_RAYDIUM_TRANSACTION');
  }
  const tx = VersionedTransaction.deserialize(Buffer.from(unsignedTransaction, 'base64'));
  const feePayer = tx.message.staticAccountKeys[0]?.toBase58?.();
  if (feePayer !== input.wallet) throw new Error('RAYDIUM_FEE_PAYER_MISMATCH');

  const quotedAt = new Date().toISOString();
  const quoteMetadata = Object.freeze({
    provider: 'raydium',
    cluster: 'devnet',
    swapType: 'BaseIn',
    wallet: input.wallet,
    inputMint: quoteData.inputMint,
    outputMint: quoteData.outputMint,
    inputAmount: String(quoteData.inputAmount),
    outputAmount,
    minimumOutputAmount,
    slippageBps: quoteSlippageBps,
    priceImpactPct,
    routePlan: quoteData.routePlan.map(step => ({
      poolId: step.poolId,
      inputMint: step.inputMint,
      outputMint: step.outputMint,
      feeMint: step.feeMint,
      feeAmount: String(step.feeAmount),
      ...(step.feeRate === undefined ? {} : { feeRate: Number(step.feeRate) })
    })),
    quotedAt,
    // Quotes are deliberately short-lived; the worker must reject stale metadata.
    expiresAt: new Date(Date.now() + 25000).toISOString()
  });

  return {
    cluster: 'devnet',
    provider: 'raydium',
    quote: {
      inputMint: quoteData.inputMint,
      outputMint: quoteData.outputMint,
      inputAmount: String(quoteData.inputAmount),
      outputAmount,
      minimumOutputAmount,
      slippageBps: quoteSlippageBps,
      priceImpactPct,
      routePlan: quoteMetadata.routePlan,
      quotedAt: quoteMetadata.quotedAt,
      expiresAt: quoteMetadata.expiresAt
    },
    quoteMetadata,
    unsignedTransaction
  };
}

module.exports = { buildRaydiumDevnetSwap, DEVNET_HOST };
