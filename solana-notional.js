'use strict';

const DEFAULT_MAX_PRICE_AGE_MS = 30_000;
const MAX_FUTURE_PRICE_SKEW_MS = 5_000;
const MAX_PRICE_SLOT_LAG = 150;
const PRICE_SCALE = 100_000_000n;

function fail(code) { const error = new Error(code); error.code = code; throw error; }

function decimalToScaled(value, scaleDigits = 8) {
  if (!(typeof value === 'string' || typeof value === 'number') ||
      (typeof value === 'number' && !Number.isFinite(value))) fail('SOLANA_NOTIONAL_DECIMAL_INVALID');
  const raw = String(value).trim();
  const match = raw.match(/^([0-9]+)(?:\.([0-9]+))?(?:e([+-]?[0-9]+))?$/i);
  if (!match) fail('SOLANA_NOTIONAL_DECIMAL_INVALID');
  const fraction = match[2] || '';
  const exponent = Number(match[3] || 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 30) fail('SOLANA_NOTIONAL_DECIMAL_INVALID');
  const digits = BigInt((match[1] + fraction).replace(/^0+(?=\d)/, '') || '0');
  const power = scaleDigits + exponent - fraction.length;
  if (power >= 0) return digits * (10n ** BigInt(power));
  const divisor = 10n ** BigInt(-power);
  return (digits + divisor - 1n) / divisor;
}

function formatScaled(value, scaleDigits = 8) {
  const digits = value.toString().padStart(scaleDigits + 1, '0');
  return digits.slice(0, -scaleDigits) + '.' + digits.slice(-scaleDigits);
}

async function verifyJobNotional({
  job, inputMint, connection, fetchImpl = global.fetch, apiKey,
  now = Date.now, maxPriceAgeMs = DEFAULT_MAX_PRICE_AGE_MS
}) {
  if (!job || typeof job.amountRaw !== 'string' || !/^[1-9][0-9]{0,19}$/.test(job.amountRaw) ||
      typeof inputMint !== 'string' || !connection || typeof connection.getSlot !== 'function' ||
      typeof fetchImpl !== 'function' || typeof apiKey !== 'string' || !apiKey ||
      !Number.isSafeInteger(maxPriceAgeMs) || maxPriceAgeMs < 1) fail('SOLANA_NOTIONAL_INPUT_INVALID');
  const maxTradeUsd = decimalToScaled(job.maxTradeUsd);
  const budgetUsd = decimalToScaled(job.budgetUsd);
  const declaredNotionalUsd = decimalToScaled(job.notionalUsd);
  if (maxTradeUsd <= 0n || budgetUsd <= 0n || declaredNotionalUsd <= 0n) {
    fail('SOLANA_NOTIONAL_LIMITS_MISSING');
  }
  let response;
  try {
    const url = 'https://api.jup.ag/price/v3?ids=' + encodeURIComponent(inputMint);
    response = await fetchImpl(url, {
      headers: { 'x-api-key': apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000)
    });
  } catch (_) { fail('SOLANA_NOTIONAL_PRICE_UNAVAILABLE'); }
  if (!response || !response.ok) fail('SOLANA_NOTIONAL_PRICE_HTTP_ERROR');
  const prices = await response.json().catch(() => ({}));
  const price = prices && prices[inputMint];
  if (!price || typeof price !== 'object' ||
      typeof price.usdPrice !== 'number' || !Number.isFinite(price.usdPrice) || price.usdPrice <= 0 ||
      !Number.isInteger(price.decimals) || price.decimals < 0 || price.decimals > 18 ||
      !Number.isSafeInteger(price.blockId) || price.blockId < 1 ||
      typeof price.createdAt !== 'string') fail('SOLANA_NOTIONAL_PRICE_INVALID');
  const priceTime = Date.parse(price.createdAt);
  const currentTime = now();
  if (!Number.isFinite(priceTime) || priceTime > currentTime + MAX_FUTURE_PRICE_SKEW_MS ||
      currentTime - priceTime > maxPriceAgeMs) fail('SOLANA_NOTIONAL_PRICE_STALE');
  let currentSlot;
  try { currentSlot = await connection.getSlot('confirmed'); }
  catch (_) { fail('SOLANA_NOTIONAL_SLOT_UNAVAILABLE'); }
  if (!Number.isSafeInteger(currentSlot) || currentSlot < price.blockId ||
      currentSlot - price.blockId > MAX_PRICE_SLOT_LAG) fail('SOLANA_NOTIONAL_PRICE_SLOT_STALE');

  const priceScaled = decimalToScaled(price.usdPrice);
  const divisor = 10n ** BigInt(price.decimals);
  const rawValue = BigInt(job.amountRaw) * priceScaled;
  const actualUsdScaled = (rawValue + divisor - 1n) / divisor;
  if (actualUsdScaled > maxTradeUsd || actualUsdScaled > budgetUsd) {
    fail('SOLANA_NOTIONAL_EXCEEDS_AUTHORIZED_LIMIT');
  }
  if (actualUsdScaled > declaredNotionalUsd) {
    fail('SOLANA_NOTIONAL_EXCEEDS_REQUESTED_NOTIONAL');
  }
  return Object.freeze({
    actualNotionalUsd: formatScaled(actualUsdScaled),
    priceUsd: String(price.usdPrice),
    priceMint: inputMint,
    priceBlockId: price.blockId,
    priceCreatedAt: price.createdAt,
    amountDecimals: price.decimals
  });
}

module.exports = {
  DEFAULT_MAX_PRICE_AGE_MS, MAX_FUTURE_PRICE_SKEW_MS, MAX_PRICE_SLOT_LAG,
  decimalToScaled, verifyJobNotional
};
