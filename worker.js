'use strict';

const crypto = require('node:crypto');

const RPC_TIMEOUT_MS = Number(process.env.QX_RPC_TIMEOUT_MS || 12000);
const POLL_INTERVAL_MS = Number(process.env.QX_WORKER_POLL_MS || 1200);
const LEASE_SECONDS = Math.min(300, Math.max(30, Number(process.env.QX_WORKER_LEASE_SECONDS || 120)));
const WORKER_ID = process.env.QX_WORKER_ID || `qx-worker-${crypto.randomUUID()}`;
const NETWORKS = ['solana', 'bsc'];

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

function createWorker({ rpc, adapters = {}, encryptionKeys = {}, txEncryptionKey, workerId = WORKER_ID, logger = console }) {
  let stopping = false;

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
    if (!adapter) return finishFailure(job, 'CHAIN_ADAPTER_NOT_CONFIGURED');
    try { assertAdapter(adapter, network); } catch (error) {
      return finishFailure(job, error.message || 'CHAIN_ADAPTER_NOT_READY');
    }

    let broadcastMarkerWritten = false;
    try {
      const secretRows = await rpc.call('qx_execution_session_get_secret', { p_session_id: job.sessionId });
      const session = Array.isArray(secretRows) ? secretRows[0] : secretRows;
      if (!session || session.status !== 'active') throw new Error('SESSION_NOT_ACTIVE');
      if (session.network !== network) throw new Error('SESSION_NETWORK_MISMATCH');

      const quote = safeJson(job.quoteMetadata);
      const quoteExpiry = Date.parse(quote.expiresAt);
      const quoteCreated = Date.parse(quote.quotedAt);
      if (network === 'solana') {
        if (quote.provider !== 'raydium' || quote.cluster !== 'devnet' ||
            quote.swapType !== 'BaseIn' || quote.wallet !== session.wallet_address ||
            !Number.isFinite(quoteExpiry) || quoteExpiry <= Date.now() ||
            quoteExpiry > Date.now() + 60_000 ||
            !Number.isFinite(quoteCreated) || quoteCreated > Date.now() + 5_000 ||
            quoteCreated < Date.now() - 35_000 ||
            !Array.isArray(quote.routePlan) || quote.routePlan.length < 1 ||
            quote.routePlan.length > 8) {
          throw new Error('SOLANA_QUOTE_METADATA_MISSING_STALE_OR_MISMATCHED');
        }
      }
      const sessionSecret = decryptAesGcm(session, keyForSession(session));
      let prepared;
      try {
        prepared = await adapter.prepareAndSign({ job, session, sessionSecret });
      } finally {
        // Best-effort memory hygiene. JS strings cannot be reliably zeroized.
      }
      if (!prepared || typeof prepared.serializedTransaction !== 'string' || !prepared.serializedTransaction ||
          typeof prepared.txSignature !== 'string' || prepared.txSignature.length < 16) {
        throw new Error('ADAPTER_RETURNED_INVALID_PREPARED_TRANSACTION');
      }

      const encryptedTx = encryptAesGcm(prepared.serializedTransaction, txEncryptionKey, '1');
      const stored = await rpc.call('qx_execution_job_prepare', {
        p_job_id: job.id,
        p_worker_id: workerId,
        p_tx_signature: prepared.txSignature,
        p_signed_tx_ciphertext: encryptedTx.ciphertext,
        p_signed_tx_iv: encryptedTx.iv,
        p_signed_tx_auth_tag: encryptedTx.authTag,
        p_signed_tx_key_version: encryptedTx.keyVersion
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

      const confirmation = await adapter.confirm(prepared.txSignature);
      if (confirmation && confirmation.verified === true &&
          confirmation.signature === prepared.txSignature &&
          ['confirmed', 'finalized'].includes(confirmation.status)) {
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
            feeBps: Number(session.platform_fee_bps || 50),
            adapterReceipt: safeJson(confirmation.receipt)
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
    const readyNetworks = NETWORKS.filter(network => {
      try { assertAdapter(adapters[network], network); return true; } catch { return false; }
    });
    if (readyNetworks.length === 0) return { status: 'idle_waiting_for_chain_adapter' };

    const claimed = await rpc.call('qx_execution_job_claim', {
      p_worker_id: workerId,
      p_lease_seconds: LEASE_SECONDS,
      p_networks: readyNetworks
    });
    const jobs = Array.isArray(claimed) ? claimed : claimed ? [claimed] : [];
    if (!jobs.length) return { status: 'idle' };
    const job = jobs[0];
    if (!readyNetworks.includes(String(job.network).toLowerCase())) {
      // This should be unreachable because both adapters are required before claiming.
      await finishFailure(job, 'CHAIN_ADAPTER_NOT_CONFIGURED');
      return { status: 'failed', jobId: job.id, code: 'CHAIN_ADAPTER_NOT_CONFIGURED' };
    }
    return processJob(job);
  }

  async function reconcileOnce() {
    const readyNetworks = NETWORKS.filter(network => {
      try { assertAdapter(adapters[network], network); return true; } catch { return false; }
    });
    if (readyNetworks.length === 0) return { status: 'idle_waiting_for_chain_adapter' };
    const rows = await rpc.call('qx_execution_job_list_reconciliation', { p_limit: 25 });
    const jobs = Array.isArray(rows) ? rows : rows ? [rows] : [];
    let reconciled = 0;
    for (const job of jobs) {
      const network = String(job.network || '').toLowerCase();
      if (!readyNetworks.includes(network)) continue;
      try {
        const confirmation = await adapters[network].confirm(job.txSignature);
        if (!confirmation || confirmation.verified !== true || confirmation.signature !== job.txSignature) continue;
        if (!['confirmed', 'finalized', 'failed'].includes(confirmation.status)) continue;
        const resolution = confirmation.status === 'failed' ? 'failed' : 'confirmed';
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

function loadAdapters({ env = process.env, requireImpl = require, logger = console } = {}) {
  const adapters = {};
  for (const network of NETWORKS) {
    const enabled = env[`QX_${network.toUpperCase()}_EXECUTION_ENABLED`] === 'true';
    if (!enabled) continue;
    // Solana worker must not claim queued jobs while the independent Turnkey
    // signing gate is off. This prevents jobs being consumed and failed before
    // the transaction-policy audit and end-to-end Devnet checks are complete.
    if (network === 'solana' && env.QX_TURNKEY_SIGNING_ENABLED !== 'true') {
      logger.log?.('[QX worker] solana adapter held: Turnkey signing gate is disabled');
      continue;
    }
    try {
      // Load and instantiate the audited chain adapter. A module export alone
      // is not an executable adapter and must never pass the worker readiness check.
      const adapterModule = requireImpl(`./adapters/${network}`);
      const factoryName = `create${network[0].toUpperCase()}${network.slice(1)}Adapter`;
      const factory = adapterModule && adapterModule[factoryName];
      if (typeof factory !== 'function') {
        throw new Error(`CHAIN_ADAPTER_FACTORY_MISSING_${network.toUpperCase()}`);
      }
      const adapterOptions = { env };
      if (network === 'solana') {
        const policy = requireImpl('./adapters/raydium-policy');
        if (!policy || typeof policy.validateRaydiumDevnetTransaction !== 'function') {
          throw new Error('SOLANA_TRANSACTION_POLICY_VALIDATOR_UNAVAILABLE');
        }
        adapterOptions.validateTransactionPolicy = policy.validateRaydiumDevnetTransaction;
      }
      adapters[network] = factory(adapterOptions);
      assertAdapter(adapters[network], network);
    } catch (error) {
      logger.error?.(`[QX worker] ${network} adapter unavailable: ${error.message}`);
    }
  }
  return adapters;
}

function createWorkerFromEnv(env = process.env, logger = console) {
  const rpc = new SupabaseRpc({
    url: requiredEnv('SUPABASE_URL'),
    serviceRoleKey: requiredEnv('SUPABASE_SERVICE_ROLE_KEY')
  });
  const encryptionKeys = { '1': decodeKey('QX_SESSION_ENCRYPTION_KEY_V1') };
  const txEncryptionKey = decodeKey('QX_TX_ENCRYPTION_KEY_V1');
  return createWorker({ rpc, adapters: loadAdapters({ env, logger }), encryptionKeys, txEncryptionKey, logger });
}

function startWorker({ env = process.env, logger = console, pollIntervalMs = POLL_INTERVAL_MS } = {}) {
  const worker = createWorkerFromEnv(env, logger);
  let timer = null;
  let stopped = false;
  let running = false;

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      await worker.reconcileOnce();
      const result = await worker.runOnce();
      if (result.status === 'idle' || result.status.startsWith('idle_')) {
        timer = setTimeout(tick, pollIntervalMs);
      } else {
        timer = setImmediate(tick);
      }
    } catch (error) {
      logger.error?.('[QX worker] loop error', error.message);
      timer = setTimeout(tick, Math.max(pollIntervalMs, 2500));
    } finally {
      running = false;
    }
  }

  logger.log?.(`[QX worker] started ${worker.workerId}`);
  tick();
  return {
    workerId: worker.workerId,
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        clearImmediate(timer);
      }
      await worker.stop();
    }
  };
}

async function main() {
  const worker = startWorker();
  const shutdown = async () => {
    await worker.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[QX worker] fatal startup error', error.message);
    process.exit(1);
  });
}

module.exports = { SupabaseRpc, createWorker, createWorkerFromEnv, startWorker, encryptAesGcm, decryptAesGcm, assertAdapter, loadAdapters };
