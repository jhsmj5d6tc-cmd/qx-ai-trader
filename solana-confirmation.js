'use strict';

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForFinalizedTransaction({
  connection,
  signature,
  timeoutMs = 45_000,
  pollIntervalMs = 1_000,
  sleep = defaultSleep,
  now = Date.now
}) {
  if (!connection ||
      typeof connection.getSignatureStatuses !== 'function' ||
      typeof connection.getTransaction !== 'function' ||
      typeof signature !== 'string' || signature.length < 80 || signature.length > 100 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 ||
      typeof sleep !== 'function' || typeof now !== 'function') {
    throw new Error('SOLANA_CONFIRMATION_INPUT_INVALID');
  }

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const response = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true
      });
      const status = response && Array.isArray(response.value) ? response.value[0] : null;
      const finalized = Boolean(status &&
        (status.confirmationStatus === 'finalized' || status.confirmations === null));
      if (finalized) {
        if (status.err) return { state: 'failed', error: status.err };
        const transaction = await connection.getTransaction(signature, {
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0
        });
        if (transaction) {
          const signatures = transaction.transaction && transaction.transaction.signatures;
          if (!Array.isArray(signatures) || signatures[0] !== signature) {
            return { state: 'failed', error: 'FINALIZED_TRANSACTION_SIGNATURE_MISMATCH' };
          }
          return { state: 'finalized', transaction };
        }
      }
    } catch (_) {
      // RPC failures are ambiguous; keep polling but never re-broadcast.
    }
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(pollIntervalMs, remaining));
  }
  return { state: 'unknown', reason: 'FINALIZED_CONFIRMATION_TIMEOUT' };
}

module.exports = { waitForFinalizedTransaction };
