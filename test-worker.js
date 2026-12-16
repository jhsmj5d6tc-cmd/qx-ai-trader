'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createWorker,
  encryptAesGcm,
  decryptAesGcm,
  loadAdapters
} = require('./worker');

let passed = 0;

function test(condition, message) {
  assert.ok(condition, message);
  passed++;
}

function makeSession(key, network = 'solana') {
  const encrypted = encryptAesGcm('session-key-test', key, '1');

  return {
    status: 'active',
    network,
    encryption_key_version: 1,
    secret_ciphertext: encrypted.ciphertext,
    secret_iv: encrypted.iv,
    secret_auth_tag: encrypted.authTag,
    platform_fee_bps: 50,
    wallet_address: '11111111111111111111111111111111'
  };
}

function makeQuoteMetadata(overrides = {}) {
  const now = Date.now();
  return {
    provider: 'raydium',
    cluster: 'devnet',
    swapType: 'BaseIn',
    wallet: '11111111111111111111111111111111',
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: '11111111111111111111111111111111',
    inputAmount: '1000000',
    outputAmount: '2000000',
    minimumOutputAmount: '1980000',
    slippageBps: 50,
    routePlan: [{ poolId: '11111111111111111111111111111111' }],
    quotedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 20000).toISOString(),
    ...overrides
  };
}

function makeAdapter(overrides = {}) {
  return {
    prepareAndSign: async () => ({
      serializedTransaction: 'signed-transaction-bytes',
      txSignature: '12345678901234567890'
    }),
    broadcast: async () => ({
      signature: '12345678901234567890'
    }),
    confirm: async signature => ({
      verified: true,
      signature,
      status: 'finalized',
      receipt: { test: true }
    }),
    ...overrides
  };
}

async function main() {
  const key = crypto.randomBytes(32);

  // Adapter loading must call the factory, not pass the module object to the worker.
  let factoryCalled = false;
  const loadedAdapters = loadAdapters({
    env: { QX_SOLANA_EXECUTION_ENABLED: 'true', QX_TURNKEY_SIGNING_ENABLED: 'true' },
    requireImpl: path => {
      if (path === './adapters/raydium-policy') {
        return { validateRaydiumDevnetTransaction: () => ({ allowed: true }) };
      }
      assert.equal(path, './adapters/solana');
      return {
        createSolanaAdapter: ({ env, validateTransactionPolicy }) => {
          factoryCalled = env.QX_SOLANA_EXECUTION_ENABLED === 'true' &&
            typeof validateTransactionPolicy === 'function';
          return makeAdapter();
        }
      };
    },
    logger: { error() {} }
  });
  test(factoryCalled, 'Enabled chain adapter factory must be invoked');
  test(
    typeof loadedAdapters.solana?.prepareAndSign === 'function' &&
    typeof loadedAdapters.solana?.broadcast === 'function' &&
    typeof loadedAdapters.solana?.confirm === 'function',
    'Loaded adapter must expose executable worker methods'
  );
  test(
    Object.keys(loadAdapters({ env: {}, requireImpl: () => {
      throw new Error('Disabled adapters must not load');
    }, logger: { error() {} } })).length === 0,
    'Disabled adapters must not be loaded'
  );

  let signingFactoryCalled = false;
  const signingHeld = loadAdapters({
    env: { QX_SOLANA_EXECUTION_ENABLED: 'true', QX_TURNKEY_SIGNING_ENABLED: 'false' },
    requireImpl: () => {
      signingFactoryCalled = true;
      throw new Error('Adapter must not load while signing is gated');
    },
    logger: { log() {}, error() {} }
  });
  test(!signingFactoryCalled && Object.keys(signingHeld).length === 0,
    'Solana worker must not load or claim jobs while Turnkey signing is disabled');

  // 1. Encryption and decryption
  const encrypted = encryptAesGcm('session-secret-test', key, '1');

  const decrypted = decryptAesGcm({
    secret_ciphertext: encrypted.ciphertext,
    secret_iv: encrypted.iv,
    secret_auth_tag: encrypted.authTag
  }, key);

  test(decrypted === 'session-secret-test', 'AES-GCM round trip');

  // 2. Tampered ciphertext must fail authentication
  const tampered = {
    secret_ciphertext: encrypted.ciphertext,
    secret_iv: encrypted.iv,
    secret_auth_tag: encrypted.authTag
  };

  tampered.secret_auth_tag =
    Buffer.from(crypto.randomBytes(16)).toString('base64');

  assert.throws(() => decryptAesGcm(tampered, key));
  passed++;

  // 3. No adapters: worker must not claim jobs
  const calls = [];

  const idleRpc = {
    call: async (name, args) => {
      calls.push({ name, args });
      return [];
    }
  };

  const noAdapterWorker = createWorker({
    rpc: idleRpc,
    adapters: {},
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-0001',
    logger: { error() {} }
  });

  const noAdapterResult = await noAdapterWorker.runOnce();

  test(
    noAdapterResult.status === 'idle_waiting_for_chain_adapter',
    'No adapters must keep worker idle'
  );

  test(calls.length === 0, 'No job claim without adapters');

  // 4. One configured adapter may claim only jobs for that network.
  const partialCalls = [];
  const partialRpc = {
    call: async (name, args) => {
      partialCalls.push({ name, args });
      return [];
    }
  };
  const partialWorker = createWorker({
    rpc: partialRpc,
    adapters: {
      solana: makeAdapter()
    },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-partial',
    logger: { error() {} }
  });

  const partialResult = await partialWorker.runOnce();

  test(partialResult.status === 'idle', 'Configured Solana adapter may poll its own queue');
  test(partialCalls.length === 1 && partialCalls[0].name === 'qx_execution_job_claim',
    'Worker must claim after one adapter is configured');
  test(JSON.stringify(partialCalls[0].args.p_networks) === JSON.stringify(['solana']),
    'Worker claim must be scoped to configured networks');

  // 5. Rejected broadcast marker: broadcast must never happen
  const markerCalls = [];
  let broadcastCalled = false;

  const markerRpc = {
    call: async (name, args) => {
      markerCalls.push(name);

      if (name === 'qx_execution_session_get_secret') {
        return [makeSession(key)];
      }

      if (name === 'qx_execution_job_prepare') {
        return true;
      }

      if (name === 'qx_execution_job_mark_broadcast') {
        return false;
      }

      if (name === 'qx_execution_job_finish') {
        return true;
      }

      throw new Error(`Unexpected RPC: ${name}`);
    }
  };

  const markerAdapter = makeAdapter({
    broadcast: async () => {
      broadcastCalled = true;
      throw new Error('Broadcast must not happen');
    }
  });

  const markerWorker = createWorker({
    rpc: markerRpc,
    adapters: { solana: markerAdapter },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-marker',
    logger: { error() {} }
  });

  const markerResult = await markerWorker.processJob({
    id: 'job-marker',
    sessionId: 'session-marker',
    network: 'solana',
    quoteMetadata: makeQuoteMetadata()
  });

  test(markerResult.status === 'failed', 'Rejected marker must fail safely');
  test(!broadcastCalled, 'No broadcast after rejected marker');
  test(
    markerCalls.includes('qx_execution_job_finish'),
    'Pre-broadcast failure must be recorded'
  );

  // Stale quote metadata must fail before the signer is called.
  let staleSignCalled = false;
  const staleWorker = createWorker({
    rpc: markerRpc,
    adapters: { solana: makeAdapter({ prepareAndSign: async () => {
      staleSignCalled = true;
      throw new Error('Signer must not run for stale quote');
    }})},
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-stale-quote',
    logger: { error() {} }
  });
  const staleResult = await staleWorker.processJob({
    id: 'job-stale-quote',
    sessionId: 'session-stale-quote',
    network: 'solana',
    quoteMetadata: makeQuoteMetadata({ expiresAt: new Date(Date.now() - 1000).toISOString() })
  });
  test(staleResult.status === 'failed' && !staleSignCalled,
    'Stale quote metadata must be rejected before signing');

  // 6. Broadcast error: worker must not mark transaction failed
  const broadcastCalls = [];

  const broadcastRpc = {
    call: async (name, args) => {
      broadcastCalls.push(name);

      if (name === 'qx_execution_session_get_secret') {
        return [makeSession(key)];
      }

      if (name === 'qx_execution_job_prepare') {
        return true;
      }

      if (name === 'qx_execution_job_mark_broadcast') {
        return true;
      }

      if (name === 'qx_execution_job_finish') {
        return true;
      }

      throw new Error(`Unexpected RPC: ${name}`);
    }
  };

  const uncertainAdapter = makeAdapter({
    broadcast: async () => {
      throw new Error('Simulated network timeout');
    }
  });

  const broadcastWorker = createWorker({
    rpc: broadcastRpc,
    adapters: { solana: uncertainAdapter },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-broadcast',
    logger: { error() {} }
  });

  const broadcastResult = await broadcastWorker.processJob({
    id: 'job-broadcast',
    sessionId: 'session-broadcast',
    network: 'solana',
    quoteMetadata: makeQuoteMetadata()
  });

  test(
    broadcastResult.status === 'needs_reconciliation',
    'Uncertain broadcast must require reconciliation'
  );

  test(
    !broadcastCalls.includes('qx_execution_job_finish'),
    'Never mark uncertain broadcast as failed'
  );

  // 7. Confirmed reconciliation must match exact signature
  const reconciliationCalls = [];

  const reconciliationRpc = {
    call: async (name, args) => {
      reconciliationCalls.push({ name, args });

      if (name === 'qx_execution_job_list_reconciliation') {
        return [{
          id: 'job-reconcile',
          network: 'solana',
          txSignature: 'abcdefghijklmnop1234'
        }];
      }

      if (name === 'qx_execution_job_reconcile') {
        return true;
      }

      throw new Error(`Unexpected RPC: ${name}`);
    }
  };

  const reconciliationAdapter = makeAdapter();

  const reconciliationWorker = createWorker({
    rpc: reconciliationRpc,
    adapters: {
      solana: reconciliationAdapter,
      bsc: reconciliationAdapter
    },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-reconcile',
    logger: { error() {} }
  });

  const reconciliationResult =
    await reconciliationWorker.reconcileOnce();

  test(
    reconciliationResult.count === 1,
    'Confirmed transaction must reconcile'
  );

  const reconcileCall = reconciliationCalls.find(
    call => call.name === 'qx_execution_job_reconcile'
  );

  test(
    reconcileCall.args.p_result.chainVerified === true &&
    reconcileCall.args.p_result.verifiedTxSignature ===
      'abcdefghijklmnop1234',
    'Reconciliation must carry exact verified signature'
  );

  // 8. STOP must prevent new job claims
  await noAdapterWorker.stop();

  const stoppedResult = await noAdapterWorker.runOnce();

  test(
    stoppedResult.status === 'stopping',
    'Stopped worker must not claim jobs'
  );

  console.log(`QX worker safety tests: ${passed} passed`);
}

main().catch(error => {
  console.error('QX worker safety tests FAILED');
  console.error(error);
  process.exitCode = 1;
});
