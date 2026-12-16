'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createWorker,
  encryptAesGcm,
  decryptAesGcm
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
    platform_fee_bps: 50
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
      feeSettlement: {
        settled: true, feeBps: 50, feeAmount: '5000',
        feeAccount: '11111111111111111111111111111113',
        feeMint: 'So11111111111111111111111111111111111111112',
        feePayer: '11111111111111111111111111111112'
      },
      receipt: { test: true }
    }),
    ...overrides
  };
}

async function main() {
  const key = crypto.randomBytes(32);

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

  // 4. A production worker must publish health before claiming jobs.
  const heartbeatCalls = [];
  const heartbeatRpc = {
    call: async (name, args) => {
      heartbeatCalls.push({ name, args });
      if (name === 'qx_execution_worker_heartbeat') return true;
      if (name === 'qx_execution_job_claim') return [];
      throw new Error('Unexpected heartbeat RPC: ' + name);
    }
  };
  const heartbeatWorker = createWorker({
    rpc: heartbeatRpc,
    adapters: { solana: makeAdapter() },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-heartbeat',
    workerHeartbeatEnabled: true,
    logger: { error() {} }
  });
  const heartbeatResult = await heartbeatWorker.runOnce();
  test(heartbeatResult.status === 'idle', 'Heartbeat-enabled worker can run an empty queue');
  test(
    heartbeatCalls[0]?.name === 'qx_execution_worker_heartbeat' &&
    heartbeatCalls[1]?.name === 'qx_execution_job_claim',
    'Worker health is published before queue claims'
  );

  // 4. One adapter only: worker claims only that configured network
  const partialWorker = createWorker({
    rpc: idleRpc,
    adapters: {
      solana: makeAdapter()
    },
    encryptionKeys: { '1': key },
    txEncryptionKey: key,
    workerId: 'qx-worker-test-partial',
    logger: { error() {} }
  });

  const partialResult = await partialWorker.runOnce();

  test(
    partialResult.status === 'idle',
    'One ready adapter may claim only its network'
  );
  test(
    calls.at(-1).name === 'qx_execution_job_claim' &&
    calls.at(-1).args.p_networks.length === 1 &&
    calls.at(-1).args.p_networks[0] === 'solana',
    'Worker claim is scoped to the configured adapter network'
  );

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
    network: 'solana'
  });

  test(markerResult.status === 'failed', 'Rejected marker must fail safely');
  test(!broadcastCalled, 'No broadcast after rejected marker');
  test(
    markerCalls.includes('qx_execution_job_finish'),
    'Pre-broadcast failure must be recorded'
  );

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
    network: 'solana'
  });

  test(
    broadcastResult.status === 'needs_reconciliation',
    'Uncertain broadcast must require reconciliation'
  );

  test(
    !broadcastCalls.includes('qx_execution_job_finish'),
    'Never mark uncertain broadcast as failed'
  );

  // 7. Managed-wallet jobs resolve the wallet by trusted user ID and never load legacy secrets.
  const managedCalls = [];
  let managedSignerPassed = false;
  const managedRpc = {
    call: async (name, args) => {
      managedCalls.push({ name, args });
      if (name === 'qx_execution_job_prepare' || name === 'qx_execution_job_mark_broadcast' ||
          name === 'qx_execution_job_finish') return true;
      if (name === 'qx_execution_session_get_secret') {
        throw new Error('Managed-wallet job must not load a legacy session secret');
      }
      throw new Error(`Unexpected managed-wallet RPC: ${name}`);
    }
  };
  const managedWallet = {
    ownerWallet: '11111111111111111111111111111112',
    network: 'solana',
    provider: 'turnkey',
    walletId: 'turnkey-wallet-001',
    accountId: 'turnkey-account-001',
    address: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh',
    signer: {
      walletAddress: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh',
      async signVersionedTransaction(tx) { return tx; }
    }
  };
  const managedConfirmContexts = [];
  const managedAdapter = makeAdapter({
    prepareAndSign: async ({ job, managedWallet: resolved, signer }) => {
      managedSignerPassed = job.ownerWallet === resolved.ownerWallet &&
        signer === resolved.signer && signer.walletAddress === resolved.address;
      return {
        serializedTransaction: 'managed-signed-transaction-bytes',
        txSignature: 'managed-signature-1234567890',
        metadata: {
          feeBps: 50, feeAmountLamports: '5000',
          feeWallet: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh',
          feePayer: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh'
        }
      };
    },
    broadcast: async () => ({ signature: 'managed-signature-1234567890' }),
    confirm: async (signature, context) => {
      managedConfirmContexts.push(context);
      return {
        verified: true, signature, status: 'finalized', receipt: { managed: true },
        feeSettlement: {
          settled: true, feeBps: 50, feeAmount: '5000',
          feeAccount: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh',
          feeMint: 'So11111111111111111111111111111111111111112',
          feePayer: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh'
        },
        positionChange: {
          tokenMint: context.tokenMint, side: context.side,
          preBalanceRaw: '0', deltaRaw: '100', balanceRaw: '100'
        }
      };
    }
  });
  const managedWorker = createWorker({
    rpc: managedRpc,
    adapters: { solana: managedAdapter },
    managedWalletResolver: {
      resolveForJob: async job => {
        assert.equal(job.ownerWallet, '11111111111111111111111111111112');
        return managedWallet;
      }
    },
    encryptionKeys: {},
    txEncryptionKey: key,
    workerId: 'qx-worker-managed',
    logger: { error() {} }
  });
  const managedResult = await managedWorker.processJob({
    id: 'job-managed',
    ownerWallet: '11111111111111111111111111111112',
    executionMode: 'managed_wallet',
    network: 'solana',
    platformFeeBps: 50,
    tokenMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    side: 'buy',
    amountRaw: '1000',
    notionalUsd: '1'
  });
  test(managedResult === true, 'Managed-wallet transaction completes through the durable worker path');
  test(managedSignerPassed, 'Managed-wallet signer is passed to the Solana adapter');
  test(
    managedConfirmContexts[0].prepareMetadata.feeBps === 50 &&
    managedConfirmContexts[0].prepareMetadata.feeAmountLamports === '5000',
    'Prepared fee metadata is passed into immediate chain confirmation'
  );
  const noFeeProofAdapter = makeAdapter({
    prepareAndSign: async () => ({
      serializedTransaction: 'managed-signed-transaction-without-fee-proof',
      txSignature: 'managed-signature-no-fee-proof'
    }),
    broadcast: async () => ({ signature: 'managed-signature-no-fee-proof' }),
    confirm: async signature => ({
      verified: true, signature, status: 'finalized', receipt: { managed: true }
    })
  });
  const noFeeProofWorker = createWorker({
    rpc: managedRpc,
    adapters: { solana: noFeeProofAdapter },
    managedWalletResolver: { resolveForJob: async () => managedWallet },
    encryptionKeys: {},
    txEncryptionKey: key,
    workerId: 'qx-worker-managed',
    logger: { error() {} }
  });
  await noFeeProofWorker.processJob({
    id: 'job-managed-no-fee-proof',
    ownerWallet: '11111111111111111111111111111112',
    executionMode: 'managed_wallet',
    network: 'solana',
    platformFeeBps: 50
  });
  const noFeeFinish = managedCalls.filter(call =>
    call.name === 'qx_execution_job_finish' &&
    call.args.p_job_id === 'job-managed-no-fee-proof'
  ).at(-1);
  test(noFeeFinish && noFeeFinish.args.p_status === 'submitted',
    'Managed trade without on-chain fee proof cannot be marked confirmed');
  test(!managedCalls.some(call => call.name === 'qx_execution_session_get_secret'),
    'Managed-wallet execution never decrypts or fetches legacy session secrets');

  // 8. Confirmed reconciliation must match exact signature
  const reconciliationCalls = [];

  const reconciliationRpc = {
    call: async (name, args) => {
      reconciliationCalls.push({ name, args });

      if (name === 'qx_execution_job_list_reconciliation') {
        return [{
          id: 'job-reconcile',
          ownerWallet: '11111111111111111111111111111112',
          network: 'solana',
          executionMode: 'managed_wallet',
          txSignature: 'abcdefghijklmnop1234',
          prepareMetadata: {
            feeBps: 50,
            ownerWallet: '11111111111111111111111111111112',
            walletAddress: '11111111111111111111111111111112',
            feePayer: '11111111111111111111111111111112',
            feeWallet: '11111111111111111111111111111113',
            feeAmountLamports: '5000',
            side: 'buy',
            tokenMint: '11111111111111111111111111111114',
            amountRaw: '1000'
          }
        }];
      }

      if (name === 'qx_execution_job_reconcile') {
        return true;
      }

      throw new Error(`Unexpected RPC: ${name}`);
    }
  };

  const reconciliationAdapter = makeAdapter({
    confirm: async signature => ({
      verified: true,
      signature,
      status: 'finalized',
      feeSettlement: {
        settled: true, feeBps: 50, feeAmount: '5000',
        feeAccount: '11111111111111111111111111111113',
        feeMint: 'So11111111111111111111111111111111111111112',
        feePayer: '11111111111111111111111111111112'
      },
      positionChange: {
        tokenMint: '11111111111111111111111111111114',
        side: 'buy',
        preBalanceRaw: '0',
        deltaRaw: '100',
        balanceRaw: '100'
      },
      receipt: { test: true }
    })
  });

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
  test(
    reconcileCall.args.p_result.positionChange.tokenMint === '11111111111111111111111111111114',
    'Managed reconciliation derives token identity and amount from persisted prepare metadata'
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
