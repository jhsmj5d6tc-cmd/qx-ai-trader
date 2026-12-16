'use strict';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const USD_MICROS_PER_DOLLAR = 1_000_000n;
const WITHDRAWAL_FEE_USD_CENTS = 100n;
const MAX_U64 = 18_446_744_073_709_551_615n;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

// Price is integer micro-USD per SOL, avoiding floating-point fee calculations.
function calculateOneDollarWithdrawalFeeLamports({ solUsdPriceMicros, observedAtMs, nowMs = Date.now(), maxAgeMs = 30_000, maxFutureSkewMs = 5_000 }) {
  if (typeof solUsdPriceMicros !== 'string' || !/^[1-9][0-9]{0,17}$/.test(solUsdPriceMicros)) {
    fail('WITHDRAWAL_PRICE_INVALID');
  }
  if (!Number.isSafeInteger(observedAtMs) || !Number.isSafeInteger(nowMs) ||
      !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isSafeInteger(maxFutureSkewMs) || maxFutureSkewMs < 0) {
    fail('WITHDRAWAL_PRICE_TIMESTAMP_INVALID');
  }
  const ageMs = nowMs - observedAtMs;
  if (ageMs > maxAgeMs || ageMs < -maxFutureSkewMs) fail('WITHDRAWAL_PRICE_STALE');

  // $1.00 / (USD per SOL) * lamports per SOL, rounded UP to a lamport.
  const numerator = 1_000_000n * LAMPORTS_PER_SOL; // $1.00 in micro-USD
  const denominator = BigInt(solUsdPriceMicros);
  const lamports = (numerator + denominator - 1n) / denominator;
  if (lamports <= 0n || lamports > MAX_U64) fail('WITHDRAWAL_FEE_OUT_OF_RANGE');

  return {
    feeUsdCents: WITHDRAWAL_FEE_USD_CENTS.toString(),
    solUsdPriceMicros,
    feeLamports: lamports.toString(),
    observedAtMs,
    ageMs: Math.max(0, ageMs)
  };
}

module.exports = { calculateOneDollarWithdrawalFeeLamports };
