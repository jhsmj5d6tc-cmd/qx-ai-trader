'use strict';

const crypto = require('node:crypto');

const RPC_TIMEOUT_MS = Number(process.env.QX_RPC_TIMEOUT_MS || 12000);
const POLL_INTERVAL_MS = Number(process.env.QX_WORKER_POLL_MS || 1200);
const LEASE_SECONDS = Math.min(300, Math.max(30, Number(process.env.QX_WORKER_LEASE_SECONDS || 120)));
const WORKER_ID = process.env.QX_WORKER_ID || `qx-worker-${crypto.randomUUID()}`;
const NETWORKS = ['solana', 'bsc'];
const QUEUE_NETWORKS = ['solana'];

function requiredEnv(name) {
  const value = process.env[name];
  if (!value || !String(value).trim()) throw new Error(`MISSING_ENV_${name}`);
  return String(value).trim();
}

function decodeKey(name) {
  const raw = requiredEnv(name);
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error(`INVALID_32_BYTE_BASE64_KEY_${name}`);
  return key;
}

function encryptAesGcm(plainText, key, keyVersion) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    keyVersion: String(keyVersion)
  };
}

function decryptAesGcm(bundle, key) {
  const iv = Buffer.from(bundle.secret_iv, 'base64');
  const tag = Buffer.from(bundle.secret_auth_tag, 'base64');
  const ciphertext = Buffer.from(bundle.secret_ciphertext, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) throw new Error('INVALID_ENCRYPTED_SESSION_SECRET');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function validManagedPositionChange(change, job) {
  if (!change || typeof change !== 'object' ||
      change.tokenMint !== job.tokenMint || change.side !== job.side ||
      !/^[0-9]{1,40}$/.test(String(change.preBalanceRaw || '')) ||
      !/^[0-9]{1,40}$/.test(String(change.balanceRaw || '')) ||
      !/^-?[1-9][0-9]{0,40}$/.test(String(change.deltaRaw || ''))) return false;
  const pre = BigInt(change.preBalanceRaw);
  const delta = BigInt(change.deltaRaw);
  const balance = BigInt(change.balanceRaw);
  if (pre + delta !== balance || balance < 0n) return false;
  if (job.side === 'buy') return delta > 0n;
  if (job.side === 'sell') return delta < 0n && -delta === BigInt(job.amountRaw);
  return false;
}

function safeJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return {};
}

class SupabaseRpc {
  constructor({ url, serviceRoleKey, fetchImpl = fetch }) {
    this.baseUrl = url.replace(/\/+$/, '');
    this.key = serviceRoleKey;
    this.fetch = fetchImpl;
  }

  async call(name, args = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const response = await this.fetch(`${this.baseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: this.key,
          Authorization: `Bearer ${this.key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(args),
        signal: controller.signal
      });
      const raw = await response.text();
      let body;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = { raw: raw.slice(0, 500) }; }
      if (!response.ok) {
        const error = new Error(`SUPABASE_RPC_${name}_${response.status}`);
        error.details = body;
        throw error;
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

function assertAdapter(adapter, network) {
  const methods = ['prepareAndSign', 'broadcast', 'confirm'];
  if (!adapter || methods.some(method => typeof adapter[method] !== 'function')) {
    throw new Error(`CHAIN_ADAPTER_NOT_READY_${network.toUpperCase()}`);
  }
}

function createWorker({ rpc, adapters = {}, encryptionKeys = {}, txEncryptionKey, managedWalletResolver = null, workerId = WORKER_ID, logger = console, workerHeartbeatEnabled = false }) {
  let stopping = false;
  let lastWorkerHeartbeatAt = 0;

  function keyForSession(session) {
    const key = encryptionKeys[String(session.encryption_key_version)];
    if (!key || key.length !== 32) throw new Error('SESSION_ENCRYPTION_KEY_VERSION_UNAVAILABLE');
    return key;
  }

  async function finishFailure(job, code, result = {}) {
    // A job can be marked failed only before the durable broadcast marker.
    await rpc.call('qx_execution_job_finish', {
      p_job_id: job.id,
      p_worker_id: workerId,
      p_status: 'failed',
      p_failure_code: String(code || 'WORKER_FAILURE').slice(0, 120),
      p_result: result
    });
  }

  async function processJob(job) {
    const network = String(job.network || '').toLowerCase();
    if (!NETWORKS.includes(network)) return finishFailure(job, 'UNSUPPORTED_NETWORK');
    const adapter = adapters[network];
    assertAdapter(adapter, network);

    let broadcastMarkerWritten = false;
    try {
      let session = null;
      let platformFeeBps = Number(job.platformFeeBps || 50);
      let prepared;

      if (job.executionMode === 'managed_wallet') {
        if (network !== 'solana' || !managedWalletResolver ||
            typeof managedWalletResolver.resolveForJob !== 'function') {
          throw new Error('MANAGED_WALLET_EXECUTION_NOT_CONFIGURED');
        }
        const managedWallet = await managedWalletResolver.resolveForJob(job);
        if (!managedWallet || managedWallet.ownerWallet !== job.ownerWallet ||
            managedWallet.network !== network || managedWallet.provider !== 'turnkey' ||
            !managedWallet.signer || managedWallet.signer.walletAddress !== managedWallet.address) {
          throw new Error('MANAGED_WALLET_RESOLUTION_INVALID');
        }
        prepared = await adapter.prepareAndSign({ job, managedWallet, signer: managedWallet.signer });
      } else {
        const secretRows = await rpc.call('qx_execution_session_get_secret', { p_session_id: job.sessionId });
        session = Array.isArray(secretRows) ? secretRows[0] : secretRows;
        if (!session || session.status !== 'active') throw new Error('SESSION_NOT_ACTIVE');
        if (session.network !== network) throw new Error('SESSION_NETWORK_MISMATCH');

        platformFeeBps = Number(session.platform_fee_bps || 50);
        const sessionSecret = decryptAesGcm(session, keyForSession(session));
        try {
          prepared = await adapter.prepareAndSign({ job, session, sessionSecret });
        } finally {
          // Best-effort memory hygiene. JS strings cannot be reliably zeroized.
        }
      }
      if (!Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > 1000) {
        throw new Error('INVALID_PLATFORM_FEE_BPS');
      }
      if (!prepared || typeof prepared.serializedTransaction !== 'string' || !prepared.serializedTransaction ||
          typeof prepared.txSignature !== 'string' || prepared.txSignature.length < 16) {
        throw new Error('ADAPTER_RETURNED_INVALID_PREPARED_TRANSACTION');
      }

      const encryptedTx = encryptAesGcm(prepared.serializedTransaction, txEncryptionKey, '1');
      const prepareMetadata = safeJson(prepared.metadata);
      const stored = await rpc.call('qx_execution_job_prepare', {
        p_job_id: job.id,
        p_worker_id: workerId,
        p_tx_signature: prepared.txSignature,
        p_signed_tx_ciphertext: encryptedTx.ciphertext,
        p_signed_tx_iv: encryptedTx.iv,
        p_signed_tx_auth_tag: encryptedTx.authTag,
        p_signed_tx_key_version: encryptedTx.keyVersion,
        p_prepare_metadata: prepareMetadata
      });
      if (stored !== true) throw new Error('JOB_PREPARE_REJECTED');

      // Persist the broadcast boundary before making any network call.
      const marked = await rpc.call('qx_execution_job_mark_broadcast', {
        p_job_id: job.id,
        p_worker_id: workerId
      });
      if (marked !== true) throw new Error('BROADCAST_MARKER_REJECTED');
      broadcastMarkerWritten = true;

      const broadcastResult = await adapter.broadcast(prepared.serializedTransaction);
      const broadcastSignature = typeof broadcastResult === 'string'
        ? broadcastResult
        : broadcastResult && broadcastResult.signature;
      if (broadcastSignature !== prepared.txSignature) {
        // Broadcast may have happened. Do not mark failed or retry.
        throw new Error('BROADCAST_SIGNATURE_MISMATCH_REQUIRES_RECONCILIATION');
      }

      const confirmation = await adapter.confirm(prepared.txSignature, { ...job, prepareMetadata });
      const feeSettlement = confirmation && confirmation.feeSettlement;
      const managedFeeVerified = job.executionMode !== 'managed_wallet' || Boolean(
        feeSettlement && feeSettlement.settled === true &&
        feeSettlement.feeBps === 50 &&
        feeSettlement.feeAmount === prepareMetadata.feeAmountLamports &&
        feeSettlement.feeAccount === prepareMetadata.feeWallet &&
        feeSettlement.feePayer === prepareMetadata.feePayer &&
        feeSettlement.feeMint === 'So11111111111111111111111111111111111111112'
      );
      const positionChange = confirmation && confirmation.positionChange;
      const managedPositionVerified = job.executionMode !== 'managed_wallet' ||
        validManagedPositionChange(positionChange, job);
      if (confirmation && confirmation.verified === true &&
          confirmation.signature === prepared.txSignature &&
          ['confirmed', 'finalized'].includes(confirmation.status) &&
          managedFeeVerified && managedPositionVerified) {
        return rpc.call('qx_execution_job_finish', {
          p_job_id: job.id,
          p_worker_id: workerId,
          p_status: 'confirmed',
          p_tx_signature: prepared.txSignature,
          p_result: {
            chainVerified: true,
            verifiedTxSignature: confirmation.signature,
            confirmationStatus: confirmation.status,
            network,
            feeBps: platformFeeBps,
            ...(job.executionMode === 'managed_wallet' ? { feeSettlement, positionChange } : {}),
            adapterReceipt: safeJson(confirmation.receipt), prepareMetadata
          }
        });
      }

      // The tx was broadcast but confirmation is not conclusive. Record submitted;
      // a separate reconciler must query the chain before final settlement.
      return rpc.call('qx_execution_job_finish', {
        p_job_id: job.id,
        p_worker_id: workerId,
        p_status: 'submitted',
        p_tx_signature: prepared.txSignature,
        p_result: {
          chainVerified: false,
          verifiedTxSignature: prepared.txSignature,
          confirmationStatus: 'processed',
          reconciliationRequired: true,
          network
        }
      });
    } catch (error) {
      logger.error?.('[QX worker] job error', { jobId: job.id, network, code: error.message });
      if (broadcastMarkerWritten) {
        // Leave the lease to expire. The DB reaper moves this to needs_reconciliation.
        // Never retry a transaction after the broadcast boundary.
        return { status: 'needs_reconciliation', jobId: job.id };
      }
      try {
        await finishFailure(job, error.message || 'WORKER_FAILURE', { safeToRetry: false });
      } catch (finishError) {
        logger.error?.('[QX worker] failed to persist pre-broadcast failure', finishError.message);
      }
      return { status: 'failed', jobId: job.id, code: error.message };
    }
  }

  async function runOnce() {
    if (stopping) return { status: 'stopping' };
    // Do not claim jobs until at least one fully implemented chain adapter is loaded.
    const readyNetworks = QUEUE_NETWORKS.filter(network => {
      try { assertAdapter(adapters[network], network); return true; } catch { return false; }
    });
    if (!readyNetworks.length) return { status: 'idle_waiting_for_chain_adapter' };
    if (workerHeartbeatEnabled &&
        (!lastWorkerHeartbeatAt || Date.now() - lastWorkerHeartbeatAt >= 15000)) {
      const heartbeat = await rpc.call('qx_execution_worker_heartbeat', {
        p_worker_id: workerId,
        p_networks: readyNetworks
      });
      if (heartbeat !== true) throw new Error('EXECUTION_WORKER_HEARTBEAT_FAILED');
      lastWorkerHeartbeatAt = Date.now();
    }

    const claimed = await rpc.call('qx_execution_job_claim', {
      p_worker_id: workerId,
      p_lease_seconds: LEASE_SECONDS,
      p_networks: readyNetworks
    });
    const jobs = Array.isArray(claimed) ? claimed : claimed ? [claimed] : [];
    if (!jobs.length) return { status: 'idle' };
    const job = jobs[0];
    if (!readyNetworks.includes(String(job.network).toLowerCase())) {
      // This should be unreachable because the claim RPC is scoped to ready networks.
      await finishFailure(job, 'CHAIN_ADAPTER_NOT_CONFIGURED');
      return { status: 'failed', jobId: job.id, code: 'CHAIN_ADAPTER_NOT_CONFIGURED' };
    }
    return processJob(job);
  }

  async function reconcileOnce() {
    const readyNetworks = QUEUE_NETWORKS.filter(network => {
      try { assertAdapter(adapters[network], network); return true; } catch { return false; }
    });
    if (!readyNetworks.length) return { status: 'idle_waiting_for_chain_adapter' };
    const rows = await rpc.call('qx_execution_job_list_reconciliation', {
      p_limit: 1, p_networks: readyNetworks
    });
    const jobs = Array.isArray(rows) ? rows : rows ? [rows] : [];
    let reconciled = 0;
    for (const job of jobs) {
      const network = String(job.network || '').toLowerCase();
      if (!readyNetworks.includes(network)) continue;
      try {
        const confirmation = await adapters[network].confirm(job.txSignature, job);
        if (!confirmation || confirmation.verified !== true || confirmation.signature !== job.txSignature) continue;
        if (!['confirmed', 'finalized', 'failed'].includes(confirmation.status)) continue;
        const resolution = confirmation.status === 'failed' ? 'failed' : 'confirmed';
        const feeSettlement = confirmation.feeSettlement;
        const prepared = safeJson(job.prepareMetadata || job.prepare_metadata);
        const positionChange = confirmation.positionChange;
        const positionJob = {
          ...job,
          tokenMint: job.tokenMint || prepared.tokenMint,
          side: job.side || prepared.side,
          amountRaw: job.amountRaw || prepared.amountRaw
        };
        if (resolution === 'confirmed' && job.executionMode === 'managed_wallet' && !(
          feeSettlement && feeSettlement.settled === true &&
          feeSettlement.feeBps === 50 &&
          feeSettlement.feeAmount === prepared.feeAmountLamports &&
          feeSettlement.feeAccount === prepared.feeWallet &&
          feeSettlement.feePayer === prepared.feePayer &&
          feeSettlement.feeMint === 'So11111111111111111111111111111111111111112' &&
          validManagedPositionChange(positionChange, positionJob)
        )) continue;
        const result = await rpc.call('qx_execution_job_reconcile', {
          p_job_id: job.id,
          p_worker_id: workerId,
          p_resolution: resolution,
          p_chain_confirmation_status: confirmation.status,
          p_result: {
            chainVerified: true,
            verifiedTxSignature: confirmation.signature,
            confirmationStatus: confirmation.status,
            network,
            ...(resolution === 'confirmed' ? { feeSettlement, ...(job.executionMode === 'managed_wallet' ? { positionChange } : {}) } : {}),
            adapterReceipt: safeJson(confirmation.receipt)
          }
        });
        if (result === true) reconciled += 1;
      } catch (error) {
        logger.error?.('[QX worker] reconciliation error', { jobId: job.id, network, code: error.message });
      }
    }
    return { status: 'reconciled', count: reconciled, inspected: jobs.length };
  }

  async function stop() { stopping = true; }
  return { runOnce, processJob, reconcileOnce, stop, workerId };
}

function loadAdapters() {
  const adapters = {};
  for (const network of NETWORKS) {
    const enabled = process.env[`QX_${network.toUpperCase()}_EXECUTION_ENABLED`] === 'true';
    if (!enabled) continue;
    try {
      // Chain adapters are separate audited modules. Missing modules fail closed.
      adapters[network] = require(`./adapters/${network}`);
    } catch (error) {
      console.error(`[QX worker] ${network} adapter unavailable: ${error.message}`);
    }
  }
  return adapters;
}

async function main() {
  const rpc = new SupabaseRpc({
    url: requiredEnv('SUPABASE_URL'),
    serviceRoleKey: requiredEnv('SUPABASE_SERVICE_ROLE_KEY')
  });
  const encryptionKeys = {};
  if (process.env.QX_SESSION_ENCRYPTION_KEY_V1) {
    encryptionKeys['1'] = decodeKey('QX_SESSION_ENCRYPTION_KEY_V1');
  }
  const txEncryptionKey = decodeKey('QX_TX_ENCRYPTION_KEY_V1');

  let managedWalletResolver = null;
  if (process.env.TURNKEY_ORGANIZATION_ID &&
      process.env.TURNKEY_API_PUBLIC_KEY &&
      process.env.TURNKEY_API_PRIVATE_KEY) {
    const { createManagedWalletResolver } = require('./managed-wallet-registry');
    const { createTurnkeySolanaSigner } = require('./turnkey-solana-signer');
    managedWalletResolver = createManagedWalletResolver({
      rpc,
      createSigner: ({ walletAddress }) => createTurnkeySolanaSigner({ walletAddress })
    });
  }

  const worker = createWorker({
    rpc, adapters: loadAdapters(), encryptionKeys, txEncryptionKey, managedWalletResolver,
    workerHeartbeatEnabled: true
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void worker.stop();
    console.log('[QX worker] shutdown requested; finishing the in-flight operation');
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  console.log(`[QX worker] started ${worker.workerId}`);
  while (!shuttingDown) {
    try {
      await worker.reconcileOnce();
      const result = await worker.runOnce();
      if (result.status === 'idle' || result.status.startsWith('idle_')) {
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    } catch (error) {
      console.error('[QX worker] loop error', error.message);
      await new Promise(resolve => setTimeout(resolve, Math.max(POLL_INTERVAL_MS, 2500)));
    }
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('[QX worker] fatal startup error', error.message);
    process.exit(1);
  });
}

module.exports = { SupabaseRpc, createWorker, encryptAesGcm, decryptAesGcm, assertAdapter };
