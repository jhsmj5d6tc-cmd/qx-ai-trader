
========================================================================================
FILE: README.txt
========================================================================================
QX AI TRADER - EXECUTION WORKER

STATUS
This is a safety-first queue worker and reconciliation loop. It is NOT a live trading adapter.
It will not claim jobs unless BOTH audited chain adapters are loaded and enabled.
The adapters are intentionally absent until the Solana/BNB session authorization and transaction validation are implemented and tested.

FILES
- worker.js: Supabase queue consumer, AES-256-GCM secret/transaction encryption, durable broadcast boundary, no-blind-retry behavior, chain reconciliation.
- test-worker.js: local safety tests using mock RPC/adapters.
- package.json: dependency-free Node 18+ runtime.

ENVIRONMENT (set only in the worker's private environment)
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
QX_SESSION_ENCRYPTION_KEY_V1  (base64-encoded 32-byte key)
QX_TX_ENCRYPTION_KEY_V1       (base64-encoded 32-byte key)
QX_WORKER_ID                  (optional)
QX_WORKER_POLL_MS             (optional; default 1200)
QX_WORKER_LEASE_SECONDS       (optional; default 120)
QX_RPC_TIMEOUT_MS             (optional; default 12000)
QX_SOLANA_EXECUTION_ENABLED=true only after audited Solana adapter is installed
QX_BSC_EXECUTION_ENABLED=true only after audited BNB adapter is installed

IMPORTANT
1. Never use the user's owner-wallet private key or seed phrase in this worker.
2. Session secrets must be generated for each user/network, encrypted before DB storage, and authorized on-chain by the owner.
3. Adapter prepareAndSign must validate the entire transaction against the stored session policy before signing. It must not permit arbitrary program/contract calls, arbitrary recipients, unlimited approvals, or withdrawals.
4. BNB adapter must verify chainId 56, the exact approved smart-account/session, exact AllowanceHolder target, decoded swap calldata, token/amount limits, and QX fee recipient/50 bps. It must not approve Settler or arbitrary spenders.
5. Solana adapter must verify the Swig wallet and active authority, program allowlist, token mints, spend limits, Jupiter route instructions, slippage, and QX fee recipient/5000 ppm. Never use programAll.
6. The adapter must return the locally computed transaction signature before broadcast. The worker persists the signed transaction and signature, then persists broadcast_started_at, and only then broadcasts.
7. If a failure occurs after broadcast_started_at, the worker does NOT mark the job failed and does NOT retry. It leaves the job for qx_execution_job_reap_stale and reconciliation.
8. Only a chain RPC proof that matches the exact stored signature can be submitted to qx_execution_job_reconcile. The worker marks confirmed only for confirmed/finalized chain status.
9. STOP must first stop enqueue/claiming and cancel pending jobs, then submit the on-chain revocation using the owner's authorized flow. Only after chain confirmation call qx_execution_session_confirm_revoked.
10. Do not deploy this worker with either execution flag enabled until adapters have passed devnet/testnet tests, a full audit of transaction decoding, and STOP/revoke tests.

RUN TESTS
npm test

RUN LOCALLY
npm start

The worker currently waits without claiming jobs because no chain adapter modules are included. This is intentional and fail-closed.

SESSION RPC VERIFICATION CONTRACT
- qx_execution_session_activate now requires p_chain_verification JSON with chainVerified=true, verifiedTxSignature matching the authorization transaction, network matching the session, and confirmed/finalized status. For BNB, chainId must be "56".
- qx_execution_session_confirm_revoked requires the same matching chain verification evidence before it marks a session revoked and wipes the encrypted session key.
- These proof fields are assertions from the trusted service-role worker after independently checking the chain RPC; Postgres itself does not query the blockchain. Never expose these RPCs to a browser/client.

CURRENT INTEGRATION BLOCKERS (2026-12-14)
- No Swig Developer SDK credential or finalized SDK integration is configured in the current Render service. The current Swig TypeScript repository separates the hosted Developer SDK from the lower-level protocol SDK; select and pin the exact SDK/version and verify the authority model before implementing the adapter.
- No Biconomy Paymaster API key or production BNB Smart Chain bundler endpoint is configured. Biconomy's public documentation requires a Paymaster API key for session flows and says production mainnet bundler access is obtained by contacting Biconomy. Do not substitute a testnet bundler URL or use a public example key in production.
- The BNB session flow must also validate the exact 0x AllowanceHolder transaction target and decoded call arguments before signing.


========================================================================================
FILE: package.json
========================================================================================
{
  "name": "qx-ai-trader-execution-worker",
  "version": "1.0.0",
  "private": true,
  "description": "Fail-closed queue worker for QX delegated execution sessions",
  "main": "worker.js",
  "scripts": {
    "start": "node worker.js",
    "test": "node test-worker.js"
  },
  "engines": { "node": ">=18" }
}


========================================================================================
FILE: worker.js
========================================================================================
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
    assertAdapter(adapter, network);

    let broadcastMarkerWritten = false;
    try {
      const secretRows = await rpc.call('qx_execution_session_get_secret', { p_session_id: job.sessionId });
      const session = Array.isArray(secretRows) ? secretRows[0] : secretRows;
      if (!session || session.status !== 'active') throw new Error('SESSION_NOT_ACTIVE');
      if (session.network !== network) throw new Error('SESSION_NETWORK_MISMATCH');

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
    if (readyNetworks.length !== NETWORKS.length) return { status: 'idle_waiting_for_both_chain_adapters' };

    const claimed = await rpc.call('qx_execution_job_claim', {
      p_worker_id: workerId,
      p_lease_seconds: LEASE_SECONDS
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
    const ready = NETWORKS.every(network => {
      try { assertAdapter(adapters[network], network); return true; } catch { return false; }
    });
    if (!ready) return { status: 'idle_waiting_for_both_chain_adapters' };
    const rows = await rpc.call('qx_execution_job_list_reconciliation', { p_limit: 25 });
    const jobs = Array.isArray(rows) ? rows : rows ? [rows] : [];
    let reconciled = 0;
    for (const job of jobs) {
      const network = String(job.network || '').toLowerCase();
      if (!NETWORKS.includes(network)) continue;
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
  const encryptionKeys = {
    '1': decodeKey('QX_SESSION_ENCRYPTION_KEY_V1')
  };
  const txEncryptionKey = decodeKey('QX_TX_ENCRYPTION_KEY_V1');
  const worker = createWorker({ rpc, adapters: loadAdapters(), encryptionKeys, txEncryptionKey });

  const shutdown = async () => { await worker.stop(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  console.log(`[QX worker] started ${worker.workerId}`);
  while (true) {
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


========================================================================================
FILE: test-worker.js
========================================================================================
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createWorker, encryptAesGcm, decryptAesGcm } = require('./worker');

(async () => {
  const key = crypto.randomBytes(32);
  const encrypted = encryptAesGcm('session-secret-test', key, '1');
  assert.equal(decryptAesGcm({ secret_ciphertext: encrypted.ciphertext, secret_iv: encrypted.iv, secret_auth_tag: encrypted.authTag }, key), 'session-secret-test');

  const calls = [];
  const rpc = { call: async (name, args) => {
    calls.push({ name, args });
    if (name === 'qx_execution_job_claim') return [];
    return true;
  }};
  const worker = createWorker({ rpc, adapters: {}, encryptionKeys: { '1': key }, txEncryptionKey: key, workerId: 'qx-worker-test-0001', logger: { error() {} } });
  assert.deepEqual(await worker.runOnce(), { status: 'idle_waiting_for_both_chain_adapters' });
  assert.equal(calls.length, 0, 'worker must not claim jobs without audited adapters');
  const partialWorker = createWorker({ rpc, adapters: { solana: { prepareAndSign() {}, broadcast() {}, confirm() {} } }, encryptionKeys: { '1': key }, txEncryptionKey: key, workerId: 'qx-worker-test-partial', logger: { error() {} } });
  assert.deepEqual(await partialWorker.runOnce(), { status: 'idle_waiting_for_both_chain_adapters' });
  assert.equal(calls.length, 0, 'worker must not claim jobs until both network adapters are ready');

  const calls2 = [];
  const rpc2 = { call: async (name, args) => {
    calls2.push(name);
    if (name === 'qx_execution_session_get_secret') return [{
      status: 'active', network: 'solana', encryption_key_version: 1,
      secret_ciphertext: encryptAesGcm('session-key', key, '1').ciphertext,
      secret_iv: encryptAesGcm('session-key', key, '1').iv,
      secret_auth_tag: encryptAesGcm('session-key', key, '1').authTag,
      platform_fee_bps: 50
    }];
    if (name === 'qx_execution_job_prepare') return true;
    if (name === 'qx_execution_job_mark_broadcast') return false;
    if (name === 'qx_execution_job_finish') return true;
    throw new Error(`unexpected ${name}`);
  }};
  const adapter = {
    prepareAndSign: async () => ({ serializedTransaction: 'signed-transaction-bytes', txSignature: '12345678901234567890' }),
    broadcast: async () => { throw new Error('broadcast must not happen if marker rejected'); },
    confirm: async () => ({ verified: false })
  };
  const secretBundle = encryptAesGcm('session-key', key, '1');
  const rpc3 = { call: async (name, args) => {
    calls2.push(name);
    if (name === 'qx_execution_session_get_secret') return [{
      status: 'active', network: 'solana', encryption_key_version: 1,
      secret_ciphertext: secretBundle.ciphertext,
      secret_iv: secretBundle.iv,
      secret_auth_tag: secretBundle.authTag,
      platform_fee_bps: 50
    }];
    if (name === 'qx_execution_job_prepare') return true;
    if (name === 'qx_execution_job_mark_broadcast') return false;
    if (name === 'qx_execution_job_finish') return true;
    throw new Error(`unexpected ${name}`);
  }};
  const worker2 = createWorker({ rpc: rpc3, adapters: { solana: adapter }, encryptionKeys: { '1': key }, txEncryptionKey: key, workerId: 'qx-worker-test-0002', logger: { error() {} } });
  const result = await worker2.processJob({ id: 'job-1', sessionId: 'session-1', network: 'solana' });
  assert.equal(result.status, 'failed');
  assert.equal(calls2.includes('qx_execution_job_mark_broadcast'), true);
  assert.equal(calls2.includes('qx_execution_job_finish'), true);
  const reconcileCalls = [];
  const rpc4 = { call: async (name, args) => {
    reconcileCalls.push({ name, args });
    if (name === 'qx_execution_job_list_reconciliation') return [{ id: 'job-r', network: 'solana', txSignature: 'abcdefghijklmnop1234' }];
    if (name === 'qx_execution_job_reconcile') return true;
    throw new Error(`unexpected ${name}`);
  }};
  const confirmingAdapter = {
    prepareAndSign: async () => ({}),
    broadcast: async () => ({}),
    confirm: async signature => ({ verified: true, signature, status: 'finalized', receipt: { slot: 42 } })
  };
  const worker3 = createWorker({ rpc: rpc4, adapters: { solana: confirmingAdapter, bsc: confirmingAdapter }, encryptionKeys: { '1': key }, txEncryptionKey: key, workerId: 'qx-worker-test-0003', logger: { error() {} } });
  const reconciliation = await worker3.reconcileOnce();
  assert.equal(reconciliation.count, 1);
  assert.equal(reconcileCalls[1].args.p_resolution, 'confirmed');
  assert.equal(reconcileCalls[1].args.p_result.chainVerified, true);
  console.log('QX worker safety tests: 8 passed');
})().catch(error => { console.error(error); process.exit(1); });


========================================================================================
FILE: migration-reconciliation.sql
========================================================================================
-- QX AI TRADER: reconciliation queue RPCs.
-- Applied to Supabase project qkazosqvnmknnzkukggj on 2026-12-14.

create or replace function public.qx_execution_job_list_reconciliation(p_limit integer default 25)
returns setof jsonb
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception 'INVALID_RECONCILIATION_LIMIT';
  end if;
  return query
  select pg_catalog.jsonb_build_object(
    'id', j.id,
    'sessionId', j.session_id,
    'network', j.network,
    'txSignature', j.tx_signature,
    'status', j.status,
    'createdAt', j.created_at,
    'broadcastStartedAt', j.broadcast_started_at
  )
  from private.qx_execution_jobs j
  where j.status in ('submitted','needs_reconciliation')
    and j.tx_signature is not null
    and j.prepared_at is not null
    and j.broadcast_started_at is not null
  order by j.updated_at asc
  limit p_limit;
end;
$function$;
revoke all on function public.qx_execution_job_list_reconciliation(integer) from public, anon, authenticated;
grant execute on function public.qx_execution_job_list_reconciliation(integer) to service_role;

create or replace function public.qx_execution_job_reconcile(
 p_job_id uuid, p_worker_id text, p_resolution text,
 p_chain_confirmation_status text, p_result jsonb default '{}'::jsonb
) returns boolean
language plpgsql security definer set search_path = ''
as $function$
declare v_updated integer;
begin
 if p_worker_id is null
    or pg_catalog.length(pg_catalog.btrim(p_worker_id)) < 8
    or pg_catalog.length(pg_catalog.btrim(p_worker_id)) > 128
    or p_resolution not in ('confirmed','failed')
    or p_chain_confirmation_status not in ('confirmed','finalized','failed')
    or pg_catalog.jsonb_typeof(coalesce(p_result,'{}'::jsonb)) <> 'object'
    or (p_resolution='confirmed' and p_chain_confirmation_status not in ('confirmed','finalized'))
    or (p_resolution='failed' and p_chain_confirmation_status <> 'failed')
    or (p_result->>'chainVerified') is distinct from 'true' then
   raise exception 'INVALID_RECONCILIATION';
 end if;
 update private.qx_execution_jobs j
    set status=p_resolution,
        chain_confirmation_status=p_chain_confirmation_status,
        worker_id=null,
        locked_until=null,
        failure_code=case when p_resolution='failed' then 'ONCHAIN_TRANSACTION_FAILED' else null end,
        signed_tx_ciphertext=null,
        signed_tx_iv=null,
        signed_tx_auth_tag=null,
        signed_tx_key_version=null,
        result=coalesce(j.result,'{}'::jsonb) || p_result ||
          pg_catalog.jsonb_build_object('reconciled_at',pg_catalog.now(),'reconciled_by',p_worker_id),
        last_reconciled_at=pg_catalog.now(),
        updated_at=pg_catalog.now()
  where j.id=p_job_id
    and j.status in ('submitted','needs_reconciliation')
    and j.tx_signature is not null
    and j.prepared_at is not null
    and j.broadcast_started_at is not null
    and (p_result->>'verifiedTxSignature') is not distinct from j.tx_signature;
 get diagnostics v_updated = row_count;
 return v_updated = 1;
end;
$function$;
revoke all on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_reconcile(uuid,text,text,text,jsonb) to service_role;


-- Replace weak session activation/revocation RPC signatures with verified-proof variants.
drop function if exists public.qx_execution_session_activate(uuid,text,text);
drop function if exists public.qx_execution_session_confirm_revoked(uuid,text);

create function public.qx_execution_session_activate(
 p_session_id uuid, p_authorization_tx text, p_onchain_session_id text, p_chain_verification jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_execution_sessions%rowtype;
begin
  if p_authorization_tx is null or pg_catalog.length(pg_catalog.btrim(p_authorization_tx)) not between 16 and 200
     or p_onchain_session_id is null or pg_catalog.length(pg_catalog.btrim(p_onchain_session_id)) not between 1 and 200
     or pg_catalog.jsonb_typeof(p_chain_verification) <> 'object'
     or (p_chain_verification->>'chainVerified') is distinct from 'true'
     or (p_chain_verification->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_authorization_tx)
     or (p_chain_verification->>'confirmationStatus') not in ('confirmed','finalized')
     or (p_chain_verification->>'confirmationStatus') is null then
    raise exception 'ONCHAIN_AUTHORIZATION_PROOF_REQUIRED';
  end if;
  select * into v_row from private.qx_execution_sessions
   where id=p_session_id and status='pending'
     and (expires_at is null or expires_at > pg_catalog.now()) for update;
  if not found then raise exception 'SESSION_NOT_PENDING_OR_EXPIRED'; end if;
  if (p_chain_verification->>'network') is distinct from v_row.network then raise exception 'AUTHORIZATION_NETWORK_MISMATCH'; end if;
  if v_row.network='bsc' and (p_chain_verification->>'chainId') is distinct from '56' then raise exception 'AUTHORIZATION_CHAIN_ID_MISMATCH'; end if;
  if v_row.authorization_tx is not null and v_row.authorization_tx <> pg_catalog.btrim(p_authorization_tx) then raise exception 'AUTHORIZATION_TX_MISMATCH'; end if;
  if v_row.onchain_session_id is not null and v_row.onchain_session_id <> pg_catalog.btrim(p_onchain_session_id) then raise exception 'ONCHAIN_SESSION_ID_MISMATCH'; end if;
  update private.qx_execution_sessions set status='active',authorization_tx=pg_catalog.btrim(p_authorization_tx),
    onchain_session_id=pg_catalog.btrim(p_onchain_session_id),updated_at=pg_catalog.now()
    where id=p_session_id returning * into v_row;
  insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
  values(v_row.id,'authorized',v_row.network,p_authorization_tx,
    pg_catalog.jsonb_build_object('provider',v_row.provider,'status','active','expiresAt',v_row.expires_at,
      'onchainSessionId',v_row.onchain_session_id,'authorizationTx',v_row.authorization_tx,'chainVerification',p_chain_verification));
  return pg_catalog.jsonb_build_object('id',v_row.id,'network',v_row.network,'status','active',
    'expiresAt',v_row.expires_at,'onchainSessionId',v_row.onchain_session_id);
end;
$function$;
revoke all on function public.qx_execution_session_activate(uuid,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_session_activate(uuid,text,text,jsonb) to service_role;

create function public.qx_execution_session_confirm_revoked(
 p_session_id uuid, p_revocation_tx text, p_chain_verification jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_row private.qx_execution_sessions%rowtype;
begin
  if p_revocation_tx is null or pg_catalog.length(pg_catalog.btrim(p_revocation_tx)) not between 16 and 200
     or pg_catalog.jsonb_typeof(p_chain_verification) <> 'object'
     or (p_chain_verification->>'chainVerified') is distinct from 'true'
     or (p_chain_verification->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_revocation_tx)
     or (p_chain_verification->>'confirmationStatus') not in ('confirmed','finalized')
     or (p_chain_verification->>'confirmationStatus') is null then
    raise exception 'ONCHAIN_REVOCATION_PROOF_REQUIRED';
  end if;
  select * into v_row from private.qx_execution_sessions where id=p_session_id and status='revoking' for update;
  if not found then raise exception 'SESSION_NOT_REVOCING'; end if;
  if (p_chain_verification->>'network') is distinct from v_row.network then raise exception 'REVOCATION_NETWORK_MISMATCH'; end if;
  if v_row.network='bsc' and (p_chain_verification->>'chainId') is distinct from '56' then raise exception 'REVOCATION_CHAIN_ID_MISMATCH'; end if;
  update private.qx_execution_sessions set status='revoked',revocation_tx=pg_catalog.btrim(p_revocation_tx),
    revoked_at=pg_catalog.now(),secret_ciphertext='',secret_iv='',secret_auth_tag='',updated_at=pg_catalog.now()
    where id=p_session_id returning * into v_row;
  insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
  values(v_row.id,'revoked',v_row.network,p_revocation_tx,
    pg_catalog.jsonb_build_object('status','revoked','onchainConfirmed',true,'encryptedKeyPurged',true,'chainVerification',p_chain_verification));
  return pg_catalog.jsonb_build_object('id',v_row.id,'network',v_row.network,'status','revoked',
    'encryptedKeyPurged',true,'revocationTx',v_row.revocation_tx);
end;
$function$;
revoke all on function public.qx_execution_session_confirm_revoked(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_session_confirm_revoked(uuid,text,jsonb) to service_role;

-- Enforce the prepared transaction and durable broadcast boundary at completion.
create or replace function public.qx_execution_job_finish(
 p_job_id uuid, p_worker_id text, p_status text,
 p_tx_signature text default null, p_failure_code text default null,
 p_result jsonb default '{}'::jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $function$
declare v_job private.qx_execution_jobs%rowtype;
begin
 if p_status not in ('submitted','confirmed','failed') then raise exception 'INVALID_JOB_RESULT_STATUS'; end if;
 if p_worker_id is null or pg_catalog.length(pg_catalog.btrim(p_worker_id)) not between 8 and 128 then raise exception 'INVALID_WORKER_ID'; end if;
 if p_status in ('submitted','confirmed') and (p_tx_signature is null or pg_catalog.length(pg_catalog.btrim(p_tx_signature)) not between 16 and 200) then raise exception 'TX_SIGNATURE_REQUIRED'; end if;
 if p_status='failed' and (p_failure_code is null or pg_catalog.length(pg_catalog.btrim(p_failure_code)) not between 2 and 120) then raise exception 'FAILURE_CODE_REQUIRED'; end if;
 if p_result is null or pg_catalog.jsonb_typeof(p_result) <> 'object' then raise exception 'INVALID_JOB_RESULT'; end if;
 if p_status='confirmed' and (
   (p_result->>'chainVerified') is distinct from 'true'
   or (p_result->>'verifiedTxSignature') is distinct from pg_catalog.btrim(p_tx_signature)
   or (p_result->>'confirmationStatus') not in ('confirmed','finalized')
   or (p_result->>'confirmationStatus') is null
 ) then raise exception 'CHAIN_CONFIRMATION_EVIDENCE_REQUIRED'; end if;

 update private.qx_execution_jobs j
    set status=p_status,
        failure_code=case when p_failure_code is null then j.failure_code else pg_catalog.left(pg_catalog.btrim(p_failure_code),120) end,
        result=p_result,
        submitted_at=case when p_status in ('submitted','confirmed') then coalesce(j.submitted_at,pg_catalog.now()) else j.submitted_at end,
        chain_confirmation_status=case when p_status='confirmed' then p_result->>'confirmationStatus' when p_status='submitted' then 'processed' else 'failed' end,
        signed_tx_ciphertext=case when p_status in ('confirmed','failed') then null else j.signed_tx_ciphertext end,
        signed_tx_iv=case when p_status in ('confirmed','failed') then null else j.signed_tx_iv end,
        signed_tx_auth_tag=case when p_status in ('confirmed','failed') then null else j.signed_tx_auth_tag end,
        signed_tx_key_version=case when p_status in ('confirmed','failed') then null else j.signed_tx_key_version end,
        locked_until=null,
        updated_at=pg_catalog.now()
  where j.id=p_job_id and j.status='processing' and j.worker_id=p_worker_id
    and (
      (p_status in ('submitted','confirmed') and j.prepared_at is not null
        and j.broadcast_started_at is not null and j.tx_signature=pg_catalog.btrim(p_tx_signature))
      or (p_status='failed' and j.broadcast_started_at is null)
    )
  returning j.* into v_job;
 if not found then raise exception 'JOB_STATE_OR_BROADCAST_GUARD_FAILED'; end if;

 insert into private.qx_execution_events(session_id,event_type,network,tx_signature,details)
 values(v_job.session_id,
   case when p_status='submitted' then 'trade_submitted' when p_status='confirmed' then 'trade_confirmed' else 'trade_failed' end,
   v_job.network,v_job.tx_signature,
   pg_catalog.jsonb_build_object('jobId',v_job.id,'failureCode',v_job.failure_code,'result',v_job.result,'broadcastStartedAt',v_job.broadcast_started_at));
 return pg_catalog.jsonb_build_object('id',v_job.id,'status',v_job.status,'txSignature',v_job.tx_signature,'submittedAt',v_job.submitted_at);
end;
$function$;
revoke all on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.qx_execution_job_finish(uuid,text,text,text,text,jsonb) to service_role;
