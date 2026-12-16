'use strict';

// QX AI TRADER API
// Wallet connection + balance reads + wallet-approved Solana swap pipeline.
// The server never stores wallet private keys or signs transactions. The
// connected wallet signs; a gated RPC submit path only broadcasts that exact
// signed transaction, then verifies finalization and QX fee settlement. Live execution stays locked.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { verifyMessage } = require('ethers');
const { Connection, PublicKey, SystemProgram, VersionedTransaction } = require('@solana/web3.js');
const { assembleAndSimulateJupiterBuild, DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS } = require('./solana-jupiter-build');
const { verifyQxFeeSettlement } = require('./solana-fee-settlement');
const { waitForFinalizedTransaction } = require('./solana-confirmation');
const { feeMatchesBps } = require('./solana-fees');
const { buildNativeSolFeeInstruction, calculateNativeSolFeeLamports, verifyNativeSolFeeSettlement } = require('./solana-native-fee');
const { findExistingFeeTokenAccount, inspectExistingFeeTokenAccountInfo } = require('./solana-fee-account-discovery');
const paperTrading = require('./paper-trading');
const { selectAiApprovedPaperCandidates } = require('./paper-ai-filter');
const { buildManagedWalletFundingTransaction } = require('./managed-wallet-funding');
const { verifyFundingReceipt } = require('./solana-funding');

const DRY_RUN_PLATFORM_FEE_BPS = 50;
const BPS_DENOMINATOR = 10000;
const MAX_SLIPPAGE_BPS = 100;
const RISK_LIMITS = Object.freeze({
  low: 0.02,
  medium: 0.05,
  high: 0.10
});

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function isSolanaAddress(value) {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function parsePositiveMoney(value, field) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100000000) {
    fail('INVALID_' + field.toUpperCase(), `${field} must be a positive finite amount.`);
  }
  // Store decimal USD values with at most six fractional digits.
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6;
}

function calculatePlatformFee(notionalUsd) {
  const notional = parsePositiveMoney(notionalUsd, 'notionalUsd');
  const fee = Math.round(notional * DRY_RUN_PLATFORM_FEE_BPS) / BPS_DENOMINATOR;
  return {
    bps: DRY_RUN_PLATFORM_FEE_BPS,
    percent: 0.5,
    amountUsd: Math.round((fee + Number.EPSILON) * 1e6) / 1e6
  };
}

function validateDryRunIntent(input, authenticatedWallet) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_INTENT', 'A dry-run intent object is required.');
  }
  if (!isSolanaAddress(authenticatedWallet)) {
    fail('INVALID_AUTHENTICATED_WALLET', 'A valid authenticated Solana wallet is required.');
  }
  if (input.network !== 'solana') {
    fail('UNSUPPORTED_NETWORK', 'This dry-run executor currently accepts Solana only.');
  }
  if (input.wallet !== undefined && input.wallet !== authenticatedWallet) {
    fail('WALLET_SESSION_ADDRESS_MISMATCH', 'The intent wallet must match the authenticated wallet.');
  }
  if (!isSolanaAddress(input.tokenMint)) {
    fail('INVALID_TOKEN_MINT', 'A valid Solana token mint is required.');
  }
  if (!['buy', 'sell'].includes(input.side)) {
    fail('INVALID_SIDE', 'Side must be buy or sell.');
  }

  const budgetUsd = parsePositiveMoney(input.budgetUsd, 'budgetUsd');
  if (budgetUsd < 50) fail('BUDGET_BELOW_MINIMUM', 'Dry-run budget must be at least 50 USD.');
  const maxDailyLossUsd = input.maxDailyLossUsd === undefined
    ? budgetUsd
    : parsePositiveMoney(input.maxDailyLossUsd, 'maxDailyLossUsd');
  if (maxDailyLossUsd > budgetUsd) {
    fail('INVALID_DAILY_LOSS_LIMIT', 'Daily loss limit cannot exceed the dry-run budget.');
  }
  const notionalUsd = parsePositiveMoney(input.notionalUsd, 'notionalUsd');
  const riskProfile = input.riskProfile;
  if (!Object.prototype.hasOwnProperty.call(RISK_LIMITS, riskProfile)) {
    fail('INVALID_RISK_PROFILE', 'Risk profile must be low, medium, or high.');
  }
  const maxTradeUsd = Math.floor(budgetUsd * RISK_LIMITS[riskProfile] * 100) / 100;
  if (notionalUsd > maxTradeUsd) {
    fail('TRADE_EXCEEDS_RISK_CAP', `Trade exceeds the ${riskProfile} risk cap of ${maxTradeUsd.toFixed(2)} USD.`);
  }


  const slippageBps = input.maxSlippageBps === undefined ? 50 : Number(input.maxSlippageBps);
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > MAX_SLIPPAGE_BPS) {
    fail('INVALID_SLIPPAGE', `Maximum slippage must be between 10 and ${MAX_SLIPPAGE_BPS} bps.`);
  }

  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!/^[A-Za-z0-9:_-]{16,128}$/.test(idempotencyKey)) {
    fail('INVALID_IDEMPOTENCY_KEY', 'A unique idempotency key (16-128 safe characters) is required.');
  }

  const fee = calculatePlatformFee(notionalUsd);
  return Object.freeze({
    network: 'solana',
    wallet: authenticatedWallet,
    tokenMint: input.tokenMint,
    side: input.side,
    budgetUsd,
    maxDailyLossUsd,
    notionalUsd,
    riskProfile,
    maxTradeUsd,
    maxSlippageBps: slippageBps,
    platformFeeBps: DRY_RUN_PLATFORM_FEE_BPS,
    estimatedPlatformFeeUsd: fee.amountUsd,
    feeWallet: typeof input.feeWallet === 'string' && isSolanaAddress(input.feeWallet) ? input.feeWallet : null,
    idempotencyKey,
    executionMode: 'dry_run',
    status: 'dry_run',
    realTradingEnabled: false,
    signed: false,
    broadcast: false,
    fundsMoved: false
  });
}

function makeIdempotencyKey(wallet, tokenMint, side, notionalUsd, cycleId) {
  const stable = [wallet, tokenMint, side, String(notionalUsd), String(cycleId)].join('|');
  return crypto.createHash('sha256').update(stable).digest('hex');
}
// Solana dry-run validation is embedded below; no extra JS file is required.

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const BSC_RPC_URL = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org';
const JUPITER_API_KEY = process.env.JUPITER_API_KEY || '';
const SOLANA_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = (() => {
  const configured = Number(process.env.SOLANA_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS);
  return Number.isSafeInteger(configured) && configured >= 0 && configured <= 1000000
    ? configured : DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS;
})();
// Keep wallet-approved live swaps hard-locked until QX's 0.50% fee is
// included in the signed transaction and verified on-chain. Fee-account
// discovery may select only an already-existing QX-owned token account; it
// never creates token accounts. The environment flag cannot bypass this gate.
const SOLANA_QX_FEE_SETTLEMENT_READY = false;
const MANUAL_SOLANA_SWAP_ENABLED =
  process.env.MANUAL_SOLANA_SWAP_ENABLED === 'true' &&
  SOLANA_QX_FEE_SETTLEMENT_READY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const QX_AI_MONTHLY_LIMIT_USD = 5;
// Reserve a conservative maximum per request before calling OpenAI. Actual
// usage is settled from the provider's token-usage report where available.
const QX_AI_RESERVATION_USD = 0.05;
const ZEROX_API_KEY = process.env.ZEROX_API_KEY || '';
const BSC_CHAIN_ID = 56;
const BSC_NATIVE_TOKEN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const BSC_ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';
const PLATFORM_FEE_BPS = 50; // 50 bps = 0.50% per executed swap, when fee config is valid.
const OWNER_FEE_WALLETS = Object.freeze({
  solana: process.env.QX_FEE_WALLET_SOLANA || '',
  bsc: process.env.QX_FEE_WALLET_BSC || ''
});
const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
]);


app.disable('x-powered-by');
// GitHub Pages hosts the static UI separately from this Node API. Allow only
// explicitly configured browser origins; never use wildcard credentialed CORS.
const CORS_ORIGINS = new Set((process.env.CORS_ORIGINS || 'https://jhsmj5d6tc-cmd.github.io,http://localhost:3000,http://127.0.0.1:3000')
  .split(',').map(value => value.trim()).filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Accept,Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(origin && CORS_ORIGINS.has(origin) ? 204 : 403);
  next();
});
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store'
  });
  next();
});
app.use(express.json({ limit: '32kb', strict: true }));

app.set('trust proxy', 1);
// Small per-process throttle for public API endpoints. Use an edge/WAF limiter
// as well when deploying multiple instances.
const rateBuckets = new Map();
app.use('/api/', (req, res, next) => {
  const now = Date.now();
  const key = `${req.ip || 'unknown'}:${req.path}`;
  const bucket = rateBuckets.get(key) || { start: now, count: 0 };
  if (now - bucket.start > 60_000) { bucket.start = now; bucket.count = 0; }
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  if (bucket.count > 90) return res.status(429).json({ error: 'RATE_LIMITED', message: 'Please retry in one minute.' });
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (now - v.start > 120_000) rateBuckets.delete(k);
  }
  next();
});


// Server-only monthly AI budget guard. The service-role key is never returned
// to the browser. Supabase serializes reservations so concurrent requests
// cannot overspend the configured $5 monthly ceiling.
function aiBudgetConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}
async function supabaseBudgetRpc(functionName, args) {
  if (!aiBudgetConfigured()) throw new Error('AI_BUDGET_GUARD_NOT_CONFIGURED');
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(8000)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    console.error('Supabase AI budget RPC failed:', functionName, response.status);
    throw new Error('AI_BUDGET_SERVICE_UNAVAILABLE');
  }
  return payload;
}
async function supabaseRpc(functionName, args) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_NOT_CONFIGURED');
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    console.error('Supabase dry-run RPC failed:', functionName, response.status);
    throw new Error('DRY_RUN_DATABASE_UNAVAILABLE');
  }
  return payload;
}

async function reserveAiBudget() {
  const requestId = crypto.randomUUID();
  const result = await supabaseBudgetRpc('qx_ai_budget_reserve', {
    p_request_id: requestId,
    p_model: OPENAI_MODEL,
    p_reserved_usd: QX_AI_RESERVATION_USD,
    p_monthly_limit_usd: QX_AI_MONTHLY_LIMIT_USD
  });
  const row = Array.isArray(result) ? result[0] : result;
  if (!row || row.allowed !== true) {
    const error = new Error('AI_MONTHLY_BUDGET_EXHAUSTED');
    error.code = 'AI_MONTHLY_BUDGET_EXHAUSTED';
    throw error;
  }
  return requestId;
}
async function settleAiBudget(requestId, usage, actualUsdOverride = null) {
  let actualUsd = QX_AI_RESERVATION_USD; // Conservative fallback only when provider outcome is unknown.
  if (Number.isFinite(actualUsdOverride)) {
    actualUsd = Math.max(0, Math.min(QX_AI_RESERVATION_USD, actualUsdOverride));
  } else if (usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)) {
    const inputTokens = Math.max(0, usage.input_tokens);
    const outputTokens = Math.max(0, usage.output_tokens);
    const cachedTokens = Math.min(inputTokens, Math.max(0,
      Number(usage.input_tokens_details && usage.input_tokens_details.cached_tokens) || 0));
    // Standard GPT-6.2 Sol rates per 1M tokens: input $2, cached input $0.10,
    // output $10. Add a 10% cushion for price/usage rounding.
    actualUsd = (((inputTokens - cachedTokens) * 2) + (cachedTokens * 0.10) + (outputTokens * 10)) / 1000000;
    actualUsd = Math.ceil(actualUsd * 1.10 * 100000000) / 100000000;
    actualUsd = Math.min(QX_AI_RESERVATION_USD, Math.max(0, actualUsd));
  }
  const settled = await supabaseBudgetRpc('qx_ai_budget_settle', {
    p_request_id: requestId,
    p_actual_usd: actualUsd
  });
  if (settled !== true) throw new Error('AI_BUDGET_SETTLEMENT_FAILED');
}
async function callOpenAIWithBudget(requestBody) {
  const requestId = await reserveAiBudget();
  let settlementAttempted = false;
  try {
    const upstream = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${OPENAI_API_KEY}` },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify(requestBody)
    });
    const payload = await upstream.json().catch(() => ({}));

    if (!upstream.ok) {
      const providerError = payload && payload.error && typeof payload.error === 'object' ? payload.error : {};
      const diagnostic = {
        status: upstream.status,
        type: typeof providerError.type === 'string' ? providerError.type.slice(0, 80) : null,
        code: typeof providerError.code === 'string' ? providerError.code.slice(0, 120) : null,
        message: typeof providerError.message === 'string' ? providerError.message.slice(0, 240) : null,
        retryAfter: upstream.headers.get('retry-after'),
        requestId: upstream.headers.get('x-request-id'),
        remainingRequests: upstream.headers.get('x-ratelimit-remaining-requests'),
        remainingTokens: upstream.headers.get('x-ratelimit-remaining-tokens')
      };
      console.error('OpenAI API request rejected:', JSON.stringify(diagnostic));
      // A rejected HTTP response is not a completed model inference. Release
      // its reservation as zero instead of charging the conservative fallback.
      settlementAttempted = true;
      await settleAiBudget(requestId, null, 0);
      return { upstream, payload };
    }

    settlementAttempted = true;
    await settleAiBudget(requestId, payload.usage);
    return { upstream, payload };
  } catch (error) {
    if (!settlementAttempted) {
      settlementAttempted = true;
      // If the connection fails before an HTTP response arrives, the provider
      // outcome is unknown. Keep the conservative reservation to avoid undercounting.
      try { await settleAiBudget(requestId, null); }
      catch (settlementError) { console.error('AI budget reservation remains pending:', settlementError.message); }
    }
    throw error;
  }
}

// Wallet ownership authentication. A wallet signature proves control of the
// address for dashboard actions; it is NOT a delegated trading authorization.
const authChallenges = new Map();
const walletSessions = new Map();
const AUTH_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_AUTH_RECORDS = 10000;
function normalizeNetworkAddress(network, address) {
  if (network === 'solana' && validSolanaAddress(address)) return address;
  if (network === 'bsc' && validEvmAddress(address)) return address.toLowerCase();
  return null;
}
function authMessage(challenge) {
  return [
    'QX AI TRADER wallet authentication',
    `Network: ${challenge.network}`,
    `Address: ${challenge.address}`,
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${challenge.issuedAt}`,
    `Expires At: ${new Date(challenge.expiresAt).toISOString()}`,
    'Purpose: Authenticate dashboard controls only; no transaction or token approval.'
  ].join('\n');
}
function pruneAuthRecords() {
  const now = Date.now();
  for (const [key, item] of authChallenges) if (item.expiresAt <= now) authChallenges.delete(key);
  for (const [key, item] of walletSessions) if (item.expiresAt <= now) walletSessions.delete(key);
  while (authChallenges.size > MAX_AUTH_RECORDS) authChallenges.delete(authChallenges.keys().next().value);
  while (walletSessions.size > MAX_AUTH_RECORDS) walletSessions.delete(walletSessions.keys().next().value);
}
function requireWalletSession(req, res, next) {
  pruneAuthRecords();
  const header = req.headers.authorization || '';
  const match = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(header);
  if (!match) return res.status(401).json({ error: 'WALLET_AUTH_REQUIRED', message: 'Connect and sign the wallet authentication message first.' });
  const session = walletSessions.get(match[1]);
  if (!session || session.expiresAt <= Date.now()) {
    if (session) walletSessions.delete(match[1]);
    return res.status(401).json({ error: 'WALLET_SESSION_INVALID', message: 'Wallet session expired or was revoked. Reconnect to continue.' });
  }
  req.walletSession = session;
  next();
}
function sessionOwnsNetworkWallet(req, network, address) {
  const normalized = normalizeNetworkAddress(network, address);
  return Boolean(normalized && req.walletSession && req.walletSession.network === network && req.walletSession.address === normalized);
}
app.post('/api/auth/challenge', (req, res) => {
  pruneAuthRecords();
  const network = req.body && req.body.network;
  const address = normalizeNetworkAddress(network, req.body && req.body.address);
  if (!address) return res.status(400).json({ error: 'INVALID_WALLET', message: 'Provide a valid Solana or BNB Chain address.' });
  const id = crypto.randomBytes(18).toString('base64url');
  const challenge = { id, network, address, nonce: crypto.randomBytes(24).toString('base64url'), issuedAt: new Date().toISOString(), expiresAt: Date.now() + AUTH_CHALLENGE_TTL_MS };
  authChallenges.set(id, challenge);
  pruneAuthRecords();
  return res.json({ challengeId: id, message: authMessage(challenge), expiresAt: new Date(challenge.expiresAt).toISOString() });
});
app.post('/api/auth/verify', async (req, res) => {
  pruneAuthRecords();
  const { challengeId, signature } = req.body || {};
  const challenge = typeof challengeId === 'string' ? authChallenges.get(challengeId) : null;
  if (!challenge || challenge.expiresAt <= Date.now()) return res.status(401).json({ error: 'CHALLENGE_EXPIRED', message: 'Request a new wallet authentication challenge.' });
  // Consume before verification: each nonce is strictly one-time, including failures.
  authChallenges.delete(challengeId);
  if (typeof signature !== 'string' || signature.length > 2048) return res.status(400).json({ error: 'INVALID_SIGNATURE' });
  const message = authMessage(challenge);
  let valid = false;
  try {
    if (challenge.network === 'bsc') {
      valid = verifyMessage(message, signature).toLowerCase() === challenge.address;
    } else {
      const sig = Buffer.from(signature, 'base64');
      const pub = decodeBase58(challenge.address);
      if (sig.length === 64 && pub.length === 32) {
        const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
        const key = crypto.createPublicKey({ key: Buffer.concat([derPrefix, pub]), format: 'der', type: 'spki' });
        valid = crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
      }
    }
  } catch (_) { valid = false; }
  if (!valid) return res.status(401).json({ error: 'WALLET_SIGNATURE_INVALID', message: 'Wallet signature did not match the requested address.' });
  const token = crypto.randomBytes(32).toString('base64url');
  walletSessions.set(token, { network: challenge.network, address: challenge.address, createdAt: Date.now(), expiresAt: Date.now() + AUTH_SESSION_TTL_MS });
  pruneAuthRecords();
  return res.json({ ok: true, token, network: challenge.network, address: challenge.address, expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS).toISOString(), scope: 'dashboard-controls-only' });
});
app.post('/api/auth/logout', requireWalletSession, (req, res) => {
  const token = (req.headers.authorization || '').slice(7);
  walletSessions.delete(token);
  return res.json({ ok: true, revoked: true });
});

// Return only the current authenticated owner's public managed-wallet metadata.
app.get('/api/managed-wallet/current', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  try {
    const rows = await supabaseRpc('qx_managed_wallet_get_for_execution', {
      p_owner_wallet: req.walletSession.address,
      p_network: 'solana'
    });
    const managed = Array.isArray(rows) ? rows[0] : rows;
    if (!managed || managed.status !== 'active' ||
        !validSolanaAddress(managed.public_address)) {
      return res.status(404).json({ status: 'not_created' });
    }
    return res.json({ status: 'active', network: 'solana', address: managed.public_address });
  } catch (error) {
    console.error('[QX managed wallet] lookup failed:', error.code || error.message);
    return res.status(503).json({ error: 'MANAGED_WALLET_LOOKUP_UNAVAILABLE' });
  }
});

async function managedSolanaExecutionReadiness() {
  const checks = {
    databaseSchema: process.env.QX_MANAGED_EXECUTION_SCHEMA_READY === 'true',
    workerServiceConfigured: process.env.QX_MANAGED_EXECUTION_WORKER_READY === 'true',
    websiteControl: process.env.QX_MANAGED_TRADING_CONTROL_ENABLED === 'true',
    jobQueue: process.env.QX_MANAGED_TRADE_ENQUEUE_ENABLED === 'true',
    solanaAdapter: process.env.QX_SOLANA_EXECUTION_ENABLED === 'true',
    feeSettlement: process.env.SOLANA_QX_FEE_SETTLEMENT_READY === 'true',
    portfolioRisk: process.env.QX_MANAGED_PORTFOLIO_RISK_READY === 'true',
    dailyLossEnforcement: process.env.QX_MANAGED_DAILY_LOSS_READY === 'true',
    autonomousStrategy: process.env.QX_MANAGED_STRATEGY_READY === 'true',
    workerHeartbeat: false
  };
  const labels = {
    databaseSchema: 'database migrations',
    workerServiceConfigured: 'Render worker configuration',
    websiteControl: 'website control configuration',
    jobQueue: 'managed job queue configuration',
    solanaAdapter: 'Solana adapter configuration',
    feeSettlement: '0.50% fee settlement verification',
    portfolioRisk: 'portfolio and position risk controls',
    dailyLossEnforcement: 'daily PnL and loss-limit enforcement',
    autonomousStrategy: 'autonomous trading strategy'
  };
  if (Object.entries(checks).every(([key, value]) => key === 'workerHeartbeat' || value)) {
    try {
      const health = await supabaseRpc('qx_execution_worker_health', {});
      checks.workerHeartbeat = Boolean(health && health.ready === true);
    } catch (error) {
      console.error('[QX managed trading] worker health unavailable:', error.code || error.message);
    }
  }
  if (!checks.workerHeartbeat) labels.workerHeartbeat = 'live worker heartbeat';
  const missing = Object.entries(checks).filter(([, value]) => value !== true).map(([key]) => labels[key]);
  return { ready: missing.length === 0, checks, missing };
}

// Website-only START/STOP control for the managed Solana execution queue.
// STOP cancels queued jobs and the DB broadcast gate blocks claimed-but-not-broadcast jobs.
app.get('/api/managed-trading/status', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  try {
    const readiness = await managedSolanaExecutionReadiness();
    let state = { state: 'stopped' };
    if (readiness.checks.databaseSchema) {
      try {
        state = await supabaseRpc('qx_managed_wallet_trading_get_state', {
          p_owner_wallet: req.walletSession.address
        }) || state;
      } catch (error) {
        console.error('[QX managed trading] control state unavailable:', error.code || error.message);
        readiness.ready = false;
        readiness.missing.push('managed trading control database RPC');
      }
    }
    return res.json({
      ...state,
      canStart: readiness.ready,
      readiness: readiness.missing,
      reason: readiness.ready ? null : 'MANAGED_EXECUTION_NOT_READY'
    });
  } catch (error) {
    console.error('[QX managed trading] status failed:', error.code || error.message);
    return res.status(503).json({ error: 'MANAGED_TRADING_STATUS_UNAVAILABLE' });
  }
});

app.post('/api/managed-trading/control', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const state = req.body && req.body.state;
  if (!['running','stopped'].includes(state)) {
    return res.status(400).json({ error: 'INVALID_MANAGED_TRADING_STATE' });
  }
  if (state === 'running') {
    const readiness = await managedSolanaExecutionReadiness();
    if (!readiness.ready) return res.status(503).json({ error: 'MANAGED_EXECUTION_NOT_READY', readiness: readiness.missing });
  }
  try {
    const result = await supabaseRpc('qx_managed_wallet_trading_set_state', {
      p_owner_wallet: req.walletSession.address,
      p_state: state
    });
    return res.json(result);
  } catch (error) {
    const code = error.code || error.message || 'MANAGED_TRADING_CONTROL_FAILED';
    console.error('[QX managed trading] control failed:', code);
    return res.status(409).json({ error: code });
  }
});

// Provision one QX-managed Solana wallet for the currently authenticated Phantom owner.
// The request body is deliberately ignored: owner identity comes only from the verified session.
app.post('/api/managed-wallet/provision', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'MANAGED_WALLET_DATABASE_NOT_CONFIGURED' });
  }
  const organizationId = process.env.TURNKEY_ORGANIZATION_ID || '';
  const apiPublicKey = process.env.TURNKEY_API_PUBLIC_KEY || '';
  const apiPrivateKey = process.env.TURNKEY_API_PRIVATE_KEY || '';
  if (!organizationId || !apiPublicKey || !apiPrivateKey) {
    return res.status(503).json({ error: 'TURNKEY_PROVISIONING_NOT_CONFIGURED' });
  }
  if (!/^[0-9a-f]+$/i.test(apiPublicKey) || !/^[0-9a-f]+$/i.test(apiPrivateKey)) {
    return res.status(503).json({ error: 'TURNKEY_API_KEY_FORMAT_INVALID' });
  }

  try {
    const { Turnkey } = await import('@turnkey/sdk-server');
    if (typeof Turnkey !== 'function') throw new Error('TURNKEY_SDK_EXPORTS_UNAVAILABLE');
    const turnkey = new Turnkey({
      apiBaseUrl: 'https://api.turnkey.com',
      apiPublicKey,
      apiPrivateKey,
      defaultOrganizationId: organizationId
    });
    const { createManagedWalletProvisioner } = require('./managed-wallet-provisioner');
    const provisioner = createManagedWalletProvisioner({
      rpc: { call: supabaseRpc },
      organizationId,
      createWallet: params => turnkey.apiClient().createWallet(params)
    });
    const result = await provisioner.provision(req.walletSession.address);
    if (result.status === 'active') {
      return res.status(result.existing ? 200 : 201).json({
        status: 'active',
        network: 'solana',
        address: result.address,
        existing: result.existing
      });
    }
    if (result.status === 'in_progress') {
      return res.status(202).json({ status: 'provisioning' });
    }
    if (result.status === 'reconciliation_required') {
      return res.status(409).json({
        error: 'MANAGED_WALLET_RECONCILIATION_REQUIRED',
        message: 'Wallet creation needs reconciliation before another create attempt.'
      });
    }
    return res.status(503).json({ error: 'MANAGED_WALLET_PROVISIONING_UNAVAILABLE' });
  } catch (error) {
    console.error('[QX managed wallet] provisioning failed:', error.code || error.message);
    const message = error && error.message;
    if (message === 'TURNKEY_WALLET_CREATE_OUTCOME_UNCERTAIN' ||
        message === 'MANAGED_WALLET_CREATED_REGISTRATION_UNCERTAIN') {
      return res.status(503).json({ error: message });
    }
    return res.status(503).json({ error: 'MANAGED_WALLET_PROVISIONING_FAILED' });
  }
});


// Native SOL funding from the connected Phantom wallet to the user's QX-managed wallet.
// Recipient is resolved server-side from the active registry; clients cannot choose it.
app.post('/api/managed-wallet/funding/build', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  if (!SOLANA_RPC_URL || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'MANAGED_WALLET_FUNDING_NOT_CONFIGURED' });
  }
  try {
    const ownerWallet = req.walletSession.address;
    const rows = await supabaseRpc('qx_managed_wallet_get_for_execution', {
      p_owner_wallet: ownerWallet,
      p_network: 'solana'
    });
    const managed = Array.isArray(rows) ? rows[0] : rows;
    if (!managed || managed.status !== 'active' || !validSolanaAddress(managed.public_address)) {
      return res.status(404).json({ error: 'MANAGED_WALLET_NOT_ACTIVE' });
    }
    const amountSol = req.body && req.body.amountSol;
    const connection = new Connection(SOLANA_RPC_URL, 'confirmed');
    const [confirmedBalanceLamports, latest] = await Promise.all([
      connection.getBalance(new PublicKey(ownerWallet), 'confirmed'),
      connection.getLatestBlockhash('confirmed')
    ]);
    const feeReserveLamports = process.env.QX_SOLANA_FUNDING_FEE_RESERVE_LAMPORTS || '10000';
    if (!/^(0|[1-9][0-9]*)$/.test(feeReserveLamports)) {
      return res.status(503).json({ error: 'SOLANA_FUNDING_FEE_RESERVE_INVALID' });
    }
    const built = buildManagedWalletFundingTransaction({
      ownerWallet,
      managedWalletAddress: managed.public_address,
      amountSol,
      confirmedBalanceLamports: String(confirmedBalanceLamports),
      feeReserveLamports,
      recentBlockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight
    });
    const requestId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await supabaseRpc('qx_managed_wallet_funding_create', {
      p_request_id: requestId,
      p_owner_wallet: ownerWallet,
      p_sender_wallet: ownerWallet,
      p_amount_lamports: built.lamports,
      p_expires_at: expiresAt.toISOString()
    });
    return res.json({
      requestId,
      transaction: built.serializedTransaction,
      amountLamports: built.lamports,
      expiresAt: expiresAt.toISOString(),
      lastValidBlockHeight: built.lastValidBlockHeight,
      feeReserveLamports
    });
  } catch (error) {
    const code = error.code || error.message || 'MANAGED_WALLET_FUNDING_BUILD_FAILED';
    const status = code.startsWith('FUNDING_') || code.startsWith('MANAGED_FUNDING_') ? 400 : 503;
    return res.status(status).json({ error: code });
  }
});

app.post('/api/managed-wallet/funding/confirm', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const { requestId, signature } = req.body || {};
  if (typeof requestId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
      typeof signature !== 'string' || signature.length < 80 || signature.length > 100 ||
      !/^[1-9A-HJ-NP-Za-km-z]+$/.test(signature)) {
    return res.status(400).json({ error: 'INVALID_MANAGED_FUNDING_CONFIRMATION' });
  }
  try {
    const ownerWallet = req.walletSession.address;
    const request = await supabaseRpc('qx_managed_wallet_funding_get', {
      p_request_id: requestId,
      p_owner_wallet: ownerWallet
    });
    if (!request) return res.status(404).json({ error: 'MANAGED_WALLET_FUNDING_NOT_FOUND' });
    if (request.status === 'confirmed') {
      if (request.txSignature !== signature) {
        return res.status(409).json({ error: 'MANAGED_WALLET_FUNDING_ALREADY_CONFIRMED' });
      }
      return res.json({ status: 'confirmed', signature, slot: request.confirmedSlot, idempotent: true });
    }
    if (request.senderWallet !== ownerWallet || request.ownerWallet !== ownerWallet ||
        typeof request.recipientWallet !== 'string' || typeof request.amountLamports !== 'string') {
      return res.status(403).json({ error: 'MANAGED_WALLET_FUNDING_OWNERSHIP_MISMATCH' });
    }
    const connection = new Connection(SOLANA_RPC_URL, 'confirmed');
    const [statuses, transaction] = await Promise.all([
      connection.getSignatureStatuses([signature], { searchTransactionHistory: true }),
      connection.getTransaction(signature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
        encoding: 'jsonParsed'
      })
    ]);
    const signatureStatus = statuses && statuses.value && statuses.value[0];
    if (!signatureStatus || signatureStatus.confirmationStatus !== 'finalized' || !transaction) {
      return res.status(202).json({ status: 'pending', message: 'Waiting for finalized Solana confirmation.' });
    }
    const verified = verifyFundingReceipt({
      transaction,
      signatureStatus,
      expectedSignature: signature,
      expectedSender: request.senderWallet,
      expectedRecipient: request.recipientWallet,
      expectedLamports: request.amountLamports
    });
    await supabaseRpc('qx_managed_wallet_funding_confirm', {
      p_request_id: requestId,
      p_owner_wallet: ownerWallet,
      p_tx_signature: signature,
      p_confirmed_slot: verified.slot
    });
    return res.json({ status: 'confirmed', signature, slot: verified.slot, amountLamports: verified.lamports });
  } catch (error) {
    const code = error.code || error.message || 'MANAGED_WALLET_FUNDING_CONFIRM_FAILED';
    if (code === 'FUNDING_TRANSACTION_NOT_CONFIRMED') {
      return res.status(400).json({ error: 'FUNDING_TRANSACTION_NOT_CONFIRMED' });
    }
    console.error('[QX managed wallet] funding confirmation failed:', code);
    return res.status(503).json({ error: 'MANAGED_WALLET_FUNDING_CONFIRM_UNAVAILABLE' });
  }
});

// Authenticated producer for managed Solana execution jobs.
// Owner identity is taken only from the verified wallet session. Token mints
// must be explicitly allowlisted by the operator; an empty list keeps enqueue closed.
app.post('/api/managed-trading/jobs', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const readiness = await managedSolanaExecutionReadiness();
  if (!readiness.ready) return res.status(503).json({ error: 'MANAGED_TRADE_ENQUEUE_DISABLED', readiness: readiness.missing });
  const allowedMints = new Set(
    String(process.env.QX_SOLANA_ALLOWED_TOKEN_MINTS || '')
      .split(',').map(value => value.trim()).filter(Boolean)
  );
  const body = req.body || {};
  const tokenMint = body.tokenMint;
  const side = body.side;
  const amountRaw = body.amountRaw;
  const slippageBps = Number(body.slippageBps);
  const idempotencyKey = body.idempotencyKey;
  let notionalUsd;
  try {
    if (!validSolanaAddress(tokenMint) || !allowedMints.has(tokenMint)) {
      throw Object.assign(new Error('TOKEN_MINT_NOT_ALLOWLISTED'), { code: 'TOKEN_MINT_NOT_ALLOWLISTED' });
    }
    if (!['buy', 'sell'].includes(side)) {
      throw Object.assign(new Error('INVALID_TRADE_SIDE'), { code: 'INVALID_TRADE_SIDE' });
    }
    if (typeof amountRaw !== 'string' || !/^[1-9][0-9]{0,19}$/.test(amountRaw) ||
        BigInt(amountRaw) > 18446744073709551615n) {
      throw Object.assign(new Error('INVALID_TRADE_AMOUNT'), { code: 'INVALID_TRADE_AMOUNT' });
    }
    if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 100) {
      throw Object.assign(new Error('INVALID_TRADE_SLIPPAGE'), { code: 'INVALID_TRADE_SLIPPAGE' });
    }
    if (typeof idempotencyKey !== 'string' ||
        !/^[A-Za-z0-9:_-]{16,128}$/.test(idempotencyKey)) {
      throw Object.assign(new Error('INVALID_TRADE_IDEMPOTENCY_KEY'), { code: 'INVALID_TRADE_IDEMPOTENCY_KEY' });
    }
    notionalUsd = parsePositiveMoney(body.notionalUsd, 'notionalUsd');
    const rows = await supabaseRpc('qx_managed_wallet_get_for_execution', {
      p_owner_wallet: req.walletSession.address,
      p_network: 'solana'
    });
    const managed = Array.isArray(rows) ? rows[0] : rows;
    if (!managed || managed.status !== 'active' || !validSolanaAddress(managed.public_address)) {
      return res.status(409).json({ error: 'MANAGED_WALLET_NOT_ACTIVE' });
    }
    const result = await supabaseRpc('qx_execution_job_enqueue_managed', {
      p_owner_wallet: req.walletSession.address,
      p_token_mint: tokenMint,
      p_side: side,
      p_amount_raw: amountRaw,
      p_notional_usd: notionalUsd,
      p_slippage_bps: slippageBps,
      p_idempotency_key: idempotencyKey
    });
    return res.status(202).json({ ...result, accepted: true, executionMode: 'managed_wallet' });
  } catch (error) {
    const code = error.code || error.message || 'MANAGED_TRADE_ENQUEUE_FAILED';
    const clientErrors = new Set([
      'TOKEN_MINT_NOT_ALLOWLISTED', 'INVALID_TRADE_SIDE', 'INVALID_TRADE_AMOUNT',
      'INVALID_TRADE_SLIPPAGE', 'INVALID_TRADE_IDEMPOTENCY_KEY',
      'MANAGED_TRADING_STOPPED', 'TRADING_AUTHORIZATION_MISSING_OR_EXPIRED',
      'MANAGED_EXECUTION_LIMIT_EXCEEDED', 'MANAGED_EXECUTION_OPEN_JOB_LIMIT_REACHED',
      'MANAGED_EXECUTION_IDEMPOTENCY_CONFLICT', 'MANAGED_WALLET_NOT_ACTIVE'
    ]);
    console.error('[QX managed trading] enqueue failed:', code);
    return res.status(clientErrors.has(code) ? 409 : 503).json({ error: code });
  }
});

// A separate, explicit wallet signature authorizes bounded autonomous trading.
// It is deliberately distinct from the dashboard-login signature above.
const tradingAuthorizationChallenges = new Map();
function validateTradingAuthorizationInput(body) {
  const budgetUsd = parsePositiveMoney(body && body.budgetUsd, 'budgetUsd');
  if (budgetUsd < 50 || budgetUsd > 100000) fail('INVALID_BUDGET', 'Budget must be between $50 and $100,000.');
  const riskProfile = body && body.riskProfile;
  if (!Object.prototype.hasOwnProperty.call(RISK_LIMITS, riskProfile)) fail('INVALID_RISK_PROFILE', 'Risk profile must be low, medium, or high.');
  const maxTradeUsd = parsePositiveMoney(body && body.maxTradeUsd, 'maxTradeUsd');
  const maxDailyLossUsd = parsePositiveMoney(body && body.maxDailyLossUsd, 'maxDailyLossUsd');
  if (maxDailyLossUsd > budgetUsd) fail('INVALID_DAILY_LOSS_LIMIT', 'Daily loss limit cannot exceed the trading budget.');
  const riskCap = Math.floor(budgetUsd * RISK_LIMITS[riskProfile] * 100) / 100;
  if (maxTradeUsd > riskCap) fail('INVALID_MAX_TRADE', `Maximum trade exceeds the ${riskProfile} risk cap of $${riskCap.toFixed(2)}.`);
  const maxSlippageBps = Number(body && body.maxSlippageBps);
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 10 || maxSlippageBps > 100) fail('INVALID_SLIPPAGE', 'Slippage must be between 10 and 100 bps.');
  const stopLossPct = parsePositiveMoney(body && body.stopLossPct, 'stopLossPct');
  if (stopLossPct < 0.5 || stopLossPct > 50) fail('INVALID_STOP_LOSS', 'Stop loss must be between 0.5% and 50%.');
  const takeProfitPct = parsePositiveMoney(body && body.takeProfitPct, 'takeProfitPct');
  if (takeProfitPct < 0.5 || takeProfitPct > 500) fail('INVALID_TAKE_PROFIT', 'Take profit must be between 0.5% and 500%.');
  const maxOpenPositions = Number(body && body.maxOpenPositions);
  if (!Number.isInteger(maxOpenPositions) || maxOpenPositions < 1 || maxOpenPositions > 20) fail('INVALID_OPEN_POSITIONS', 'Open positions must be between 1 and 20.');
  if (!body || body.feeConsent !== true) fail('FEE_CONSENT_REQUIRED', 'Explicit consent to the 0.50% fee on each executed buy and sell is required.');
  return { budgetUsd, maxTradeUsd, maxDailyLossUsd, riskProfile, maxSlippageBps, stopLossPct, takeProfitPct, maxOpenPositions };
}
function tradingAuthorizationMessage(challenge) {
  const c = challenge.config;
  return [
    'QX AI TRADER — AUTONOMOUS TRADING AUTHORIZATION',
    `Network: ${challenge.network}`,
    `Wallet: ${challenge.address}`,
    `Budget USD: ${c.budgetUsd.toFixed(2)}`,
    `Maximum trade USD: ${c.maxTradeUsd.toFixed(2)}`,
    `Maximum daily loss USD: ${c.maxDailyLossUsd.toFixed(2)}`,
    `Risk profile: ${c.riskProfile}`,

    `Maximum slippage bps: ${c.maxSlippageBps}`,
    `Stop loss percent: ${c.stopLossPct}`,
    `Take profit percent: ${c.takeProfitPct}`,
    `Maximum open positions: ${c.maxOpenPositions}`,
    'Platform fee: 0.50% on each executed buy and 0.50% on each executed sell; no monthly bot fee.',
    'Authorization duration: 120 minutes from approval.',
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${challenge.issuedAt}`,
    `Expires At: ${new Date(challenge.expiresAt).toISOString()}`,
    'Scope: Explicit bounded autonomous trading authorization. This signature is not a token approval and does not itself move funds.',
    'You can revoke this authorization from the QX AI TRADER dashboard.'
  ].join('\n');
}
function verifyWalletMessage(network, address, message, signature) {
  try {
    if (network === 'bsc') return verifyMessage(message, signature).toLowerCase() === address.toLowerCase();
    const sig = Buffer.from(signature, 'base64');
    const pub = decodeBase58(address);
    if (sig.length !== 64 || pub.length !== 32) return false;
    const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const key = crypto.createPublicKey({ key: Buffer.concat([derPrefix, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch (_) { return false; }
}
function pruneTradingAuthorizationChallenges() {
  const now = Date.now();
  for (const [id, item] of tradingAuthorizationChallenges) if (item.expiresAt <= now) tradingAuthorizationChallenges.delete(id);  while (tradingAuthorizationChallenges.size > 2000) tradingAuthorizationChallenges.delete(tradingAuthorizationChallenges.keys().next().value);
}
app.post('/api/trading-authorization/challenge', requireWalletSession, (req, res) => {
  try {
    const network = req.walletSession.network;
    const address = req.walletSession.address;
    const config = validateTradingAuthorizationInput(req.body || {});
    const id = crypto.randomBytes(18).toString('base64url');
    const challenge = { id, network, address, config, nonce: crypto.randomBytes(24).toString('base64url'), issuedAt: new Date().toISOString(), expiresAt: Date.now() + AUTH_CHALLENGE_TTL_MS };
    tradingAuthorizationChallenges.set(id, challenge);
    pruneTradingAuthorizationChallenges();
    return res.json({ challengeId: id, message: tradingAuthorizationMessage(challenge), expiresAt: new Date(challenge.expiresAt).toISOString(), feeConsentRequired: true, platformFeeBps: PLATFORM_FEE_BPS });
  } catch (error) {
    return res.status(400).json({ error: error.code || 'INVALID_AUTHORIZATION', message: error.message });
  }
});
app.post('/api/trading-authorization/verify', requireWalletSession, async (req, res) => {
  pruneTradingAuthorizationChallenges();
  const { challengeId, signature } = req.body || {};
  const challenge = typeof challengeId === 'string' ? tradingAuthorizationChallenges.get(challengeId) : null;
  if (!challenge || challenge.expiresAt <= Date.now()) return res.status(401).json({ error: 'TRADING_AUTH_CHALLENGE_EXPIRED' });
  tradingAuthorizationChallenges.delete(challengeId); // one-time even on invalid signatures
  if (challenge.network !== req.walletSession.network || challenge.address !== req.walletSession.address) return res.status(403).json({ error: 'WALLET_SESSION_ADDRESS_MISMATCH' });
  if (typeof signature !== 'string' || signature.length > 2048 || !verifyWalletMessage(challenge.network, challenge.address, tradingAuthorizationMessage(challenge), signature)) {
    return res.status(401).json({ error: 'TRADING_AUTH_SIGNATURE_INVALID', message: 'The wallet did not approve these exact trading limits.' });
  }
  try {
    const messageHash = crypto.createHash('sha256').update(tradingAuthorizationMessage(challenge)).digest('hex');
    const c = challenge.config;
    const authorization = await supabaseRpc('qx_create_trading_authorization', {
      p_network: challenge.network,
      p_wallet: challenge.address,
      p_budget_usd: c.budgetUsd,
      p_max_trade_usd: c.maxTradeUsd,
      p_risk_profile: c.riskProfile,
      p_max_daily_loss_usd: c.maxDailyLossUsd,
      p_max_slippage_bps: c.maxSlippageBps,
      p_stop_loss_pct: c.stopLossPct,
      p_take_profit_pct: c.takeProfitPct,
      p_max_open_positions: c.maxOpenPositions,
      p_authorization_message_hash: messageHash
    });
    return res.status(201).json({ ok: true, authorization, tradingExecutionEnabled: false, message: 'Delegated trading limits have been recorded. Live execution remains disabled until a verified signer and transaction executor are configured.' });
  } catch (error) {
    console.error('Trading authorization persistence failed:', error.message);
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_STORAGE_FAILED', message: 'Authorization could not be safely stored. No trading was started.' });
  }
});
app.get('/api/trading-authorization/status', requireWalletSession, async (req, res) => {
  try {
    const authorization = await supabaseRpc('qx_get_trading_authorization', {
      p_network: req.walletSession.network,
      p_wallet: req.walletSession.address
    });
    return res.json({ ...authorization, tradingExecutionEnabled: false });
  } catch (error) {
    console.error('Trading authorization status failed:', error.message);
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_STATUS_UNAVAILABLE' });
  }
});
app.post('/api/trading-authorization/revoke', requireWalletSession, async (req, res) => {
  try {
    const network = req.walletSession.network;
    const wallet = req.walletSession.address;
    const revoked = await supabaseRpc('qx_revoke_trading_authorization', { p_network: network, p_wallet: wallet });
    // Stop any staged session too. The database routine is network-specific.
    if (network === 'bsc') await supabaseRpc('qx_stop_bnb_bot_session', { p_wallet: wallet });
    else await supabaseRpc('qx_stop_bot_session', { p_network: network, p_wallet: wallet });
    return res.json({ ok: true, authorization: revoked, tradingExecutionEnabled: false });
  } catch (error) {
    console.error('Trading authorization revocation failed:', error.message);
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_REVOCATION_FAILED', message: 'Authorization revocation could not be confirmed. Retry and verify status.' });
  }
});


function validSolanaAddress(value) {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}
function validEvmAddress(value) {
  return typeof value === 'string' && /^0x[a-fA-F0-9]{40}$/.test(value);
}
function validBscToken(value) {
  return value === BSC_NATIVE_TOKEN || validEvmAddress(value);
}
function isHexData(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value);
}
function validUnsignedAmount(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,39}$/.test(value);
}

function encodeBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let encoded = '';
  while (number > 0n) {
    const remainder = Number(number % 58n);
    encoded = alphabet[remainder] + encoded;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = '1' + encoded;
  }
  return encoded || '1';
}

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('INVALID_BASE58');
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === '1') zeroes += 1;
  return Buffer.concat([Buffer.alloc(zeroes), body]);
}

async function rpcRequest(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) throw new Error(`RPC_HTTP_${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || 'RPC_ERROR');
  return payload.result;
}

async function findSolanaFeeTokenAccount(mint, commitment = 'confirmed') {
  return findExistingFeeTokenAccount({
    rpcRequest: (method, params) => rpcRequest(SOLANA_RPC_URL, method, params),
    feeWallet: OWNER_FEE_WALLETS.solana,
    mint,
    tokenPrograms: TOKEN_PROGRAMS,
    commitment
  });
}

// Read-only lookup for a connected wallet's already-existing token account.
// This intentionally rejects new mints for which the wallet has no account;
// the swap path must never create an ATA or wrap native SOL.
async function findExistingUserTokenAccount(wallet, mint, commitment = 'confirmed') {
  return findExistingFeeTokenAccount({
    rpcRequest: (method, params) => rpcRequest(SOLANA_RPC_URL, method, params),
    feeWallet: wallet,
    mint,
    tokenPrograms: TOKEN_PROGRAMS,
    commitment
  });
}

async function verifySolanaFeeTokenAccount(accountAddress, expectedMint, commitment = 'confirmed') {
  if (!validSolanaAddress(accountAddress) || !validSolanaAddress(expectedMint) ||
      !validSolanaAddress(OWNER_FEE_WALLETS.solana)) {
    throw new Error('FEE_TOKEN_ACCOUNT_DATA_INVALID');
  }
  const result = await rpcRequest(SOLANA_RPC_URL, 'getAccountInfo', [accountAddress, { encoding: 'base64', commitment }]);
  const value = result && result.value;
  if (!value) throw new Error('FEE_TOKEN_ACCOUNT_NOT_FOUND');
  return inspectExistingFeeTokenAccountInfo({
    accountAddress,
    accountInfo: value,
    expectedMint,
    feeWallet: OWNER_FEE_WALLETS.solana,
    tokenPrograms: TOKEN_PROGRAMS
  });
}

app.get('/api/status', (_req, res) => {
  res.json({
    project: 'QX AI TRADER', status: 'online',
    mode: 'internal-ai-market-analysis-only',
    automatedAiAnalysisEnabled: Boolean(OPENAI_API_KEY && aiBudgetConfigured()),
    automatedTradingEnabled: false,
    aiEngineConfigured: Boolean(OPENAI_API_KEY),
    aiBudgetGuardConfigured: aiBudgetConfigured(),
    aiMonthlyBudgetUsd: QX_AI_MONTHLY_LIMIT_USD,
    aiAutomaticAnalysisEnabled: Boolean(OPENAI_API_KEY && aiBudgetConfigured()),
    serverSideSigningEnabled: false, serverSideBroadcastEnabled: false, walletConnection: true, walletSignatureAuthEnabled: true, walletSessionHours: 12, delegatedTradingAuthorizationEnabled: false, balanceReading: true,
    networks: ['Solana', 'BNB Chain'],
    solanaSwapBuildReady: false, manualSolanaSwapEnabled: MANUAL_SOLANA_SWAP_ENABLED,
    solanaQxFeeSettlementReady: SOLANA_QX_FEE_SETTLEMENT_READY,
    solanaLiveExecutionBlockReason: SOLANA_QX_FEE_SETTLEMENT_READY ? null : 'QX_050_PERCENT_FEE_SETTLEMENT_NOT_VERIFIED',
    solanaDryRunIntentRecordingEnabled: Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY && OWNER_FEE_WALLETS.solana),
    bscSwapBuildReady: false, bscLiveTradingEnabled: false,
    notice: 'Internal market discovery and AI analysis only. Token details are hidden; live order execution is disabled on both networks.'
  });
});

app.post('/api/solana/fee-readiness', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const { inputMint, outputMint } = req.body || {};
  const solMint = 'So11111111111111111111111111111111111111112';
  if (!validSolanaAddress(inputMint) || !validSolanaAddress(outputMint) ||
      inputMint === outputMint || ![inputMint, outputMint].includes(solMint)) {
    return res.status(400).json({ error: 'INVALID_NATIVE_SOL_SWAP_PAIR' });
  }
  if (!validSolanaAddress(OWNER_FEE_WALLETS.solana) ||
      OWNER_FEE_WALLETS.solana === req.walletSession.address) {
    return res.json({
      network: 'solana', feeType: 'native_sol', feeBps: PLATFORM_FEE_BPS,
      ready: false, reason: 'QX_NATIVE_SOL_FEE_WALLET_NOT_CONFIGURED'
    });
  }
  const isBuy = inputMint === solMint;
  let userWsolAccount = null;
  try {
    // Every SPL-token side of the swap must already have a token account.
    // For BUY, this means both the existing wSOL input and output-mint account.
    // For SELL, it means the existing input-mint account. Never create an ATA.
    if (isBuy) {
      const existingWsol = await findExistingUserTokenAccount(req.walletSession.address, solMint);
      userWsolAccount = existingWsol.account;
    }
    await findExistingUserTokenAccount(req.walletSession.address, isBuy ? outputMint : inputMint);
  } catch (error) {
    const reason = error.code || error.message || 'USER_TOKEN_ACCOUNT_UNAVAILABLE';
    return res.json({
      network: 'solana', feeType: 'native_sol', feeBps: PLATFORM_FEE_BPS,
      side: isBuy ? 'buy' : 'sell', ready: false, reason,
      userWsolAccountRequired: isBuy,
      userWsolAccountPresent: Boolean(userWsolAccount),
      existingSwapTokenAccountRequired: true,
      existingSwapTokenAccountPresent: false,
      accountCreation: 'disabled'
    });
  }
  return res.json({
    network: 'solana',
    feeType: 'native_sol',
    feeBps: PLATFORM_FEE_BPS,
    feeWallet: OWNER_FEE_WALLETS.solana,
    side: isBuy ? 'buy' : 'sell',
    ready: true,
    userWsolAccountRequired: isBuy,
    userWsolAccountPresent: isBuy,
    existingSwapTokenAccountRequired: true,
    existingSwapTokenAccountPresent: true,
    sellFeeBasis: isBuy ? null : 'minimum_native_SOL_output',
    accountCreation: 'disabled',
    note: isBuy
      ? '0.50% is transferred in native SOL in addition to the swap input. Existing wSOL and output-token accounts are required; no account is created.'
      : '0.50% is transferred in native SOL based on the quoted minimum SOL output. The input-token account must already exist; no account is created.'
  });
});

app.get('/api/ai/status', (_req, res) => {
  res.json({
    configured: Boolean(OPENAI_API_KEY),
    budgetGuardConfigured: aiBudgetConfigured(),
    monthlyBudgetUsd: QX_AI_MONTHLY_LIMIT_USD,
    model: OPENAI_API_KEY ? OPENAI_MODEL : null,
    analysisEnabled: Boolean(OPENAI_API_KEY),
    internalMarketScanningEnabled: true,
    tokenDetailsVisibleToClient: false,
    autonomousTradingEnabled: false,
    liveExecutionEnabled: false,
    message: OPENAI_API_KEY ? 'AI analysis is configured; live trading remains disabled.' : 'Add OPENAI_API_KEY to the server environment to enable AI analysis.'
  });
});

// AI produces a structured advisory from a validated market snapshot only.
// It cannot sign, submit, or execute transactions.
app.post('/api/ai/analyze', requireWalletSession, async (req, res) => {
  if (!OPENAI_API_KEY) return res.status(503).json({ error: 'AI_NOT_CONFIGURED', message: 'OPENAI_API_KEY is not configured on the server.' });
  const s = req.body && req.body.snapshot;
  const numeric = ['price', 'change24h', 'volume24h', 'liquidity', 'marketCap', 'ageMinutes'];
  if (!s || typeof s !== 'object' || Array.isArray(s) ||
      !['solana', 'bsc'].includes(s.network) ||
      typeof s.symbol !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(s.symbol) ||
      numeric.some(k => typeof s[k] !== 'number' || !Number.isFinite(s[k])) ||
      s.price <= 0 || s.volume24h < 0 || s.liquidity < 0 || s.marketCap < 0 || s.ageMinutes < 0 ||
      typeof s.observedAt !== 'string' || !Number.isFinite(Date.parse(s.observedAt)) ||
      Date.now() - Date.parse(s.observedAt) > 120000 || Date.parse(s.observedAt) > Date.now() + 30000) {
    return res.status(400).json({ error: 'INVALID_OR_STALE_MARKET_SNAPSHOT', message: 'Provide a complete market snapshot with a timestamp no older than two minutes.' });
  }
  try {
    const { upstream, payload } = await callOpenAIWithBudget({
        model: OPENAI_MODEL,
        store: false,
        max_output_tokens: 350,
        instructions: 'You are the risk-first analysis component of QX AI TRADER. Analyze only the supplied market snapshot. Never claim certainty or guaranteed profit. Prefer HOLD when data is insufficient, liquidity is weak, or risk is elevated. This is analysis only, not an order. Return only the requested JSON.',
        input: `Analyze this market snapshot. Return a cautious decision. Snapshot: ${JSON.stringify({
          network: s.network, symbol: s.symbol, price: s.price, change24h: s.change24h,
          volume24h: s.volume24h, liquidity: s.liquidity, marketCap: s.marketCap, ageMinutes: s.ageMinutes
        })}`,
        text: { format: { type: 'json_schema', name: 'qx_trade_analysis', strict: true, schema: {
          type: 'object', additionalProperties: false,
          properties: {
            decision: { type: 'string', enum: ['BUY', 'SELL', 'HOLD'] },
            confidence: { type: 'integer', minimum: 0, maximum: 100 },
            riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'] },
            reason: { type: 'string' },
            invalidation: { type: 'string' }
          },
          required: ['decision', 'confidence', 'riskLevel', 'reason', 'invalidation']
        } } }
    });
    if (!upstream.ok) {
      console.error('OpenAI analysis request failed:', upstream.status, payload.error?.code || 'provider_error');
      return res.status(502).json({ error: 'AI_PROVIDER_ERROR', message: 'AI analysis provider is temporarily unavailable. Please retry.' });
    }
    const outputText = (payload.output || []).flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text).join('');
    if (!outputText) return res.status(502).json({ error: 'AI_EMPTY_RESPONSE' });
    const analysis = JSON.parse(outputText);
    if (!['BUY', 'SELL', 'HOLD'].includes(analysis.decision) || !Number.isInteger(analysis.confidence) || analysis.confidence < 0 || analysis.confidence > 100 || !['LOW', 'MEDIUM', 'HIGH'].includes(analysis.riskLevel) || typeof analysis.reason !== 'string' || typeof analysis.invalidation !== 'string') {
      return res.status(502).json({ error: 'AI_RESPONSE_VALIDATION_FAILED' });
    }
    return res.json({ analysis, generatedAt: new Date().toISOString(), execution: 'DISABLED', advisoryOnly: true });
  } catch (error) {
    if (error.code === 'AI_MONTHLY_BUDGET_EXHAUSTED') {
      return res.status(429).json({ error: 'AI_MONTHLY_BUDGET_EXHAUSTED', message: 'The $5 monthly AI budget has been reached.' });
    }
    if (error.message === 'AI_BUDGET_GUARD_NOT_CONFIGURED' || error.message === 'AI_BUDGET_SERVICE_UNAVAILABLE' || error.message === 'AI_BUDGET_SETTLEMENT_FAILED') {
      console.error('AI budget guard unavailable:', error.message);
      return res.status(503).json({ error: 'AI_BUDGET_GUARD_UNAVAILABLE', message: 'AI analysis is paused because the monthly budget guard is unavailable.' });
    }
    console.error('AI analysis unavailable:', error.name || 'Error');
    return res.status(502).json({ error: 'AI_ANALYSIS_UNAVAILABLE', message: 'AI analysis is temporarily unavailable. Please retry.' });
  }
});

// Public market scanner: discovers recent Solana/BNB token profiles, then
// resolves their actual DEX pairs and ranks only pairs with usable market data.
// This is discovery/advisory data only; it never creates or executes orders.
const MARKET_SCAN_CONFIG = Object.freeze({
  minLiquidityUsd: Math.max(500, Number(process.env.QX_MIN_LIQUIDITY_USD || 1000)),
  minVolume24hUsd: Math.max(500, Number(process.env.QX_MIN_VOLUME24H_USD || 1000)),
  minTransactions24h: Math.max(1, Number(process.env.QX_MIN_TXNS24H || 1)),
  maxResults: Math.min(50, Math.max(1, Number(process.env.QX_MARKET_MAX_RESULTS || 50))),
  batchSize: 30
});
let marketScanCache = { at: 0, data: null }; // Full candidate data stays server-side only.
let marketScanInFlight = null;
let liveMarketFeedTimer = null;
const LIVE_MARKET_FEED_INTERVAL_MS = 30000;
let marketScanFailureCount = 0;
let marketScanRetryAt = 0;
let marketScanLastFailure = null;
async function performMarketScanWithBackoff() {
  if (Date.now() < marketScanRetryAt) {
    throw new Error(marketScanLastFailure || 'MARKET_DATA_BACKOFF');
  }
  try {
    const result = await performMarketScan();
    marketScanFailureCount = 0;
    marketScanRetryAt = 0;
    marketScanLastFailure = null;
    return result;
  } catch (error) {
    marketScanFailureCount = Math.min(5, marketScanFailureCount + 1);
    const delayMs = Math.min(120000, 15000 * (2 ** (marketScanFailureCount - 1)));
    marketScanRetryAt = Date.now() + delayMs;
    marketScanLastFailure = String(error && error.message || 'MARKET_SCAN_FAILED').slice(0, 120);
    throw error;
  }
}
async function runLiveMarketFeedCycle() {
  if (marketScanInFlight) return;
  marketScanInFlight = performMarketScanWithBackoff();
  try {
    const data = await marketScanInFlight;
    marketScanCache = { at: Date.now(), data };
    publishMarketSnapshot(data);
  } catch (error) {
    console.error('QX live market feed failed:', String(error && error.message || 'MARKET_SCAN_FAILED').slice(0, 120));
  } finally {
    marketScanInFlight = null;
  }
}
function startLiveMarketFeed() {
  if (liveMarketFeedTimer) return;
  runLiveMarketFeedCycle();
  liveMarketFeedTimer = setInterval(runLiveMarketFeedCycle, LIVE_MARKET_FEED_INTERVAL_MS);
  if (liveMarketFeedTimer.unref) liveMarketFeedTimer.unref();
}
const marketStreamClients = new Set();
function publishMarketSnapshot(data) {
  const payload = JSON.stringify({ ...marketScanSummary(data), source: data.source, live: true });
  for (const client of marketStreamClients) {
    try { client.write(`event: market\ndata: ${payload}\n\n`); }
    catch (_) { marketStreamClients.delete(client); }
  }
}
// The internal worker polls real provider snapshots. Counters only include
// pairs actually returned by the provider; no synthetic/inflated evaluations.
const INTERNAL_ENGINE_INTERVAL_MS = Math.max(30000, Number(process.env.QX_ENGINE_INTERVAL_MS || 60000));
const INTERNAL_ENGINE_ENABLED = process.env.QX_INTERNAL_ENGINE_ENABLED !== 'false';
let internalEngine = {
  enabled: INTERNAL_ENGINE_ENABLED,
  running: false,
  startedAt: null,
  lastCycleAt: null,
  lastSuccessAt: null,
  lastError: null,
  cyclesToday: 0,
  pairsEvaluatedToday: 0,
  pairsQualifiedToday: 0,
  day: new Date().toISOString().slice(0, 10),
  intervalMs: INTERNAL_ENGINE_INTERVAL_MS,
  tradeSizeUsd: 10,
  riskProfile: 'medium',
  lastAiDecision: null,
  lastAiConfidence: null,
  lastAiRiskLevel: null,
  lastAiReason: null,
  lastAiAt: null,
  lastAiError: null
};
let internalEngineTimer = null;
let internalEngineCycleInFlight = false;
let internalAnalysisCache = { at: 0, data: null };
let internalAnalysisInFlight = null;
let internalAnalysisInFlightNetwork = null;
let internalAnalysisDaily = { day: new Date().toISOString().slice(0, 10), count: 0 };
const INTERNAL_AI_DAILY_LIMIT = 40;

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function normalizeMarketPair(pair) {
  if (!pair || !['solana', 'bsc'].includes(String(pair.chainId || '').toLowerCase())) return null;
  const price = finiteNumber(pair.priceUsd, NaN);
  const liquidity = finiteNumber(pair.liquidity && pair.liquidity.usd);
  const volume24h = finiteNumber(pair.volume && pair.volume.h24);
  const txns = pair.txns && pair.txns.h24 || {};
  const buys = finiteNumber(txns.buys);
  const sells = finiteNumber(txns.sells);
  const change24h = finiteNumber(pair.priceChange && pair.priceChange.h24);
  const change1h = finiteNumber(pair.priceChange && pair.priceChange.h1, NaN);
  const change5m = finiteNumber(pair.priceChange && pair.priceChange.m5, NaN);
  const marketCap = finiteNumber(pair.marketCap || pair.fdv);
  const createdAt = finiteNumber(pair.pairCreatedAt);
  const ageMinutes = createdAt > 0 ? Math.max(0, (Date.now() - createdAt) / 60000) : null;
  if (!Number.isFinite(price) || price <= 0 || !pair.baseToken || !pair.baseToken.address || !pair.pairAddress) return null;
  if (liquidity < MARKET_SCAN_CONFIG.minLiquidityUsd || volume24h < MARKET_SCAN_CONFIG.minVolume24hUsd || buys + sells < MARKET_SCAN_CONFIG.minTransactions24h) return null;
  if (ageMinutes !== null && ageMinutes < 5) return null;
  const quoteSymbol = pair.quoteToken && pair.quoteToken.symbol || '';
  const volumeLiquidityRatio = liquidity > 0 ? volume24h / liquidity : 0;
  const activity = buys + sells;
  const buyPressure = activity > 0 ? buys / activity : 0;
  const turnover = liquidity > 0 ? volume24h / liquidity : 0;
  const score = Math.round(Math.max(0, Math.min(100,
    Math.min(24, Math.log10(Math.max(1, liquidity)) * 3.2) +
    Math.min(24, Math.log10(Math.max(1, volume24h)) * 3.2) +
    Math.min(12, Math.log10(Math.max(1, activity)) * 3) +
    Math.max(0, Math.min(16, (buyPressure - 0.5) * 64)) +
    (Number.isFinite(change1h) ? Math.max(0, Math.min(12, change1h * 0.6)) : 0) +
    (Number.isFinite(change5m) ? Math.max(0, Math.min(8, change5m * 1.5)) : 0) +
    (turnover >= 0.15 && turnover <= 5 ? 4 : 0)
  )));
  return {
    network: String(pair.chainId).toLowerCase() === 'bsc' ? 'bsc' : 'solana',
    dex: String(pair.dexId || ''),
    pairAddress: pair.pairAddress,
    tokenAddress: pair.baseToken.address,
    name: String(pair.baseToken.name || '').slice(0, 80),
    symbol: String(pair.baseToken.symbol || '').slice(0, 24),
    quoteSymbol: String(quoteSymbol).slice(0, 16),
    priceUsd: price,
    change24h,
    change1h,
    change5m,
    volume24hUsd: volume24h,
    liquidityUsd: liquidity,
    marketCapUsd: marketCap,
    buys24h: buys,
    sells24h: sells,
    transactions24h: activity,
    ageMinutes: ageMinutes === null ? null : Math.round(ageMinutes),
    volumeLiquidityRatio: Number(volumeLiquidityRatio.toFixed(3)),
    score,
    pairUrl: typeof pair.url === 'string' ? pair.url : null,
    imageUrl: pair.info && typeof pair.info.imageUrl === 'string' ? pair.info.imageUrl : null,
    observedAt: new Date().toISOString()
  };
}

let dexScreenerBlockedUntil = 0;
let dexScreenerRateLimitCount = 0;
function markDexScreenerRateLimited(retryAfterHeader) {
  dexScreenerRateLimitCount = Math.min(5, dexScreenerRateLimitCount + 1);
  const headerSeconds = Number(retryAfterHeader);
  const delayMs = Number.isFinite(headerSeconds) && headerSeconds > 0
    ? Math.min(300000, Math.max(60000, headerSeconds * 1000))
    : Math.min(300000, 60000 * (2 ** (dexScreenerRateLimitCount - 1)));
  dexScreenerBlockedUntil = Math.max(dexScreenerBlockedUntil, Date.now() + delayMs);
}
function assertDexScreenerAvailable() {
  if (Date.now() < dexScreenerBlockedUntil) {
    throw new Error('DEXSCREENER_COOLDOWN');
  }
}
async function fetchDexJson(url) {
  assertDexScreenerAvailable();
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'QX-AI-TRADER/1.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (response.status === 429) {
    markDexScreenerRateLimited(response.headers.get('retry-after'));
    throw new Error('DEXSCREENER_RATE_LIMITED');
  }
  if (!response.ok) throw new Error(`DEXSCREENER_HTTP_${response.status}`);
  dexScreenerRateLimitCount = 0;
  return response.json();
}

let jupiterTokenFeedCache = { at: 0, data: [] };
let jupiterTokenFeedInFlight = null;
async function fetchJupiterTokenFeed() {
  if (Date.now() - jupiterTokenFeedCache.at < 65000) return jupiterTokenFeedCache.data;
  if (jupiterTokenFeedInFlight) return jupiterTokenFeedInFlight;
  jupiterTokenFeedInFlight = (async () => {
    const headers = { accept: 'application/json', 'user-agent': 'QX-AI-TRADER/1.0' };
    if (JUPITER_API_KEY) headers['x-api-key'] = JUPITER_API_KEY;
    // Broaden Solana discovery with organic-score and 24h traded lists.
    // Run keyless requests sequentially to respect Jupiter's documented 0.5 RPS limit.
    const endpoints = [
      'https://api.jup.ag/tokens/v2/toptrending/1h',
      'https://api.jup.ag/tokens/v2/toptraded/1h',
      'https://api.jup.ag/tokens/v2/toporganicscore/24h',
      'https://api.jup.ag/tokens/v2/toptraded/24h',
      'https://api.jup.ag/tokens/v2/recent'
    ];
    const tokens = [];
    const errors = [];
    for (let i = 0; i < endpoints.length; i++) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, JUPITER_API_KEY ? 350 : 2100));
      try {
        const response = await fetch(endpoints[i], { headers, signal: AbortSignal.timeout(8000) });
        if (response.status === 429) throw new Error('JUPITER_RATE_LIMITED');
        if (!response.ok) throw new Error(`JUPITER_HTTP_${response.status}`);
        const payload = await response.json();
        if (Array.isArray(payload)) tokens.push(...payload);
      } catch (error) {
        errors.push(String(error && error.message || 'JUPITER_FEED_FAILED').slice(0, 80));
      }
      // The first two ranked feeds usually provide enough distinct candidates.
      // Skip slower supplemental feeds when coverage is already adequate; keep
      // them as fallback discovery when the primary feeds return sparse data.
      if (i >= 1 && new Set(tokens.filter(item => item && typeof item.id === 'string')
        .map(item => item.id)).size >= 80) break;
    }
    const data = [...new Map(tokens.filter(item => item && typeof item.id === 'string')
      .map(item => [item.id, item])).values()];
    if (!data.length && errors.length === endpoints.length) {
      if (jupiterTokenFeedCache.at) return jupiterTokenFeedCache.data;
      throw new Error('JUPITER_ALL_TOKEN_FEEDS_UNAVAILABLE');
    }
    jupiterTokenFeedCache = { at: Date.now(), data };
    return data;
  })();
  try { return await jupiterTokenFeedInFlight; }
  finally { jupiterTokenFeedInFlight = null; }
}

let dexBoostFeedCache = { at: 0, data: [] };
let dexBoostFeedInFlight = null;
async function fetchDexBoostFeeds() {
  // Cache discovery feeds independently: the scanner refreshes every 30s,
  // while public provider limits require avoiding duplicate calls per cycle.
  if (Date.now() - dexBoostFeedCache.at < 65000) return dexBoostFeedCache.data;
  if (dexBoostFeedInFlight) return dexBoostFeedInFlight;
  dexBoostFeedInFlight = (async () => {
    const endpoints = [
      'https://api.dexscreener.com/token-boosts/latest/v1',
      'https://api.dexscreener.com/token-boosts/top/v1'
    ];
    const results = await Promise.allSettled(endpoints.map(url => fetchDexJson(url)));
    const tokens = results.flatMap(result => result.status === 'fulfilled' && Array.isArray(result.value)
      ? result.value : []);
    if (!tokens.length && results.every(result => result.status === 'rejected')) {
      if (dexBoostFeedCache.at) return dexBoostFeedCache.data;
      throw new Error('DEXSCREENER_BOOST_FEEDS_UNAVAILABLE');
    }
    const data = [...new Map(tokens.filter(item => item && item.tokenAddress &&
      ['solana', 'bsc'].includes(String(item.chainId || '').toLowerCase()))
      .map(item => [String(item.chainId).toLowerCase() + ':' + item.tokenAddress, {
        chainId: String(item.chainId).toLowerCase(), tokenAddress: item.tokenAddress
      }])).values()];
    dexBoostFeedCache = { at: Date.now(), data };
    return data;
  })();
  try { return await dexBoostFeedInFlight; }
  finally { dexBoostFeedInFlight = null; }
}

// GeckoTerminal's public API is cached by the provider for about one minute
// and allows roughly 10 requests/minute. Keep this feed independently cached
// so the 3-second dashboard push loop never hammers the public endpoint.
let geckoTokenFeedCache = { at: 0, data: [] };
let geckoPoolFeedCache = { at: 0, pools: [] };
let geckoTokenFeedInFlight = null;
async function fetchGeckoTokenFeed() {  if (Date.now() - geckoTokenFeedCache.at < 65000) return geckoTokenFeedCache.data;
  if (geckoTokenFeedInFlight) return geckoTokenFeedInFlight;
  geckoTokenFeedInFlight = (async () => {
    const networks = ['solana', 'bsc'];
    // Broaden discovery beyond trending/high-volume pools by also scanning
    // newly created pools on each supported chain. Requests remain cached for
    // 65 seconds to stay within GeckoTerminal's public API rate budget.
    const requests = networks.flatMap(network => {
      const feeds = [
        { network, url: `https://api.geckoterminal.com/api/v2/networks/${network}/trending_pools?duration=5m&include=base_token` },
        { network, url: `https://api.geckoterminal.com/api/v2/networks/${network}/new_pools?include=base_token` },
        { network, url: `https://api.geckoterminal.com/api/v2/networks/${network}/pools?sort=h24_volume_usd_desc&include=base_token` }
      ];
      // Add a second page only for Solana. The three extra requests are cached
      // with the base feeds for 65 seconds, keeping total Gecko usage below
      // the public API's approximate 10-requests/minute budget.
      if (network === 'solana') {
        feeds.push(
          { network, url: `https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=2&duration=5m&include=base_token` },
          { network, url: `https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=2&include=base_token` },
          { network, url: `https://api.geckoterminal.com/api/v2/networks/solana/pools?page=2&sort=h24_volume_usd_desc&include=base_token` }
        );
      }
      return feeds;
    });
    const results = await Promise.allSettled(requests.map(async request => {
      const response = await fetch(request.url, {
        headers: {
          accept: 'application/json;version=20230203',
          'user-agent': 'QX-AI-TRADER/1.0'
        },
        signal: AbortSignal.timeout(9000)
      });
      if (response.status === 429) throw new Error('GECKOTERMINAL_RATE_LIMITED');
      if (!response.ok) throw new Error(`GECKOTERMINAL_HTTP_${response.status}`);
      return { network: request.network, payload: await response.json() };
    }));
    const tokens = [];
    const allPools = [];
    let successfulNetworks = 0;
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      successfulNetworks += 1;
      const { network, payload } = result.value;
      const pools = Array.isArray(payload && payload.data) ? payload.data : [];
      for (const pool of pools) {
        allPools.push({ network, pool, included: Array.isArray(payload.included) ? payload.included : [] });
        const baseId = pool && pool.relationships && pool.relationships.base_token &&
          pool.relationships.base_token.data && pool.relationships.base_token.data.id;
        const prefix = network + '_';
        if (typeof baseId !== 'string' || !baseId.startsWith(prefix)) continue;
        const tokenAddress = baseId.slice(prefix.length);
        if (tokenAddress.length > 10) tokens.push({ chainId: network, tokenAddress });
      }
    }
    if (successfulNetworks > 0) {
      const uniquePools = [...new Map(allPools.map(item => [
        item.network + ':' + String(item.pool?.attributes?.address || ''),
        item
      ])).values()];
      geckoPoolFeedCache = { at: Date.now(), pools: uniquePools };
      geckoTokenFeedCache = {
        at: Date.now(),
        data: [...new Map(tokens.map(item => [item.chainId + ':' + item.tokenAddress, item])).values()]
      };
    } else if (!geckoTokenFeedCache.at) {
      throw new Error('GECKOTERMINAL_UNAVAILABLE');
    }
    return geckoTokenFeedCache.data;
  })();
  try {
    return await geckoTokenFeedInFlight;
  } finally {
    geckoTokenFeedInFlight = null;
  }
}

function normalizeGeckoPool(entry) {
  const network = entry && entry.network;
  const pool = entry && entry.pool;
  const attrs = pool && pool.attributes || {};
  if (!['solana', 'bsc'].includes(network)) return null;
  const baseId = pool.relationships?.base_token?.data?.id || '';
  const quoteId = pool.relationships?.quote_token?.data?.id || '';
  const prefix = network + '_';
  if (!baseId.startsWith(prefix)) return null;
  const tokenAddress = baseId.slice(prefix.length);
  const included = Array.isArray(entry.included) ? entry.included : [];
  const baseToken = included.find(item => item && item.type === 'token' && item.id === baseId)?.attributes || {};
  const quoteToken = included.find(item => item && item.type === 'token' && item.id === quoteId)?.attributes || {};
  const priceUsd = finiteNumber(attrs.base_token_price_usd, NaN);
  const liquidityUsd = finiteNumber(attrs.reserve_in_usd);
  const volume24hUsd = finiteNumber(attrs.volume_usd?.h24);
  const txns = attrs.transactions?.h24 || {};
  const buys24h = finiteNumber(txns.buys);
  const sells24h = finiteNumber(txns.sells);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0 || !attrs.address) return null;
  if (liquidityUsd < MARKET_SCAN_CONFIG.minLiquidityUsd ||
      volume24hUsd < MARKET_SCAN_CONFIG.minVolume24hUsd ||
      buys24h + sells24h < MARKET_SCAN_CONFIG.minTransactions24h) return null;
  const changes = attrs.price_change_percentage || {};
  const change1h = finiteNumber(changes.h1, NaN);
  const change5m = finiteNumber(changes.m5, NaN);
  const change24h = finiteNumber(changes.h24);
  const createdAt = Date.parse(attrs.pool_created_at || '');
  const ageMinutes = Number.isFinite(createdAt) ? Math.max(0, (Date.now() - createdAt) / 60000) : null;
  if (ageMinutes !== null && ageMinutes < 5) return null;
  const activity = buys24h + sells24h;
  const buyPressure = activity > 0 ? buys24h / activity : 0;
  const turnover = liquidityUsd > 0 ? volume24hUsd / liquidityUsd : 0;
  const score = Math.round(Math.max(0, Math.min(100,
    Math.min(24, Math.log10(Math.max(1, liquidityUsd)) * 3.2) +
    Math.min(24, Math.log10(Math.max(1, volume24hUsd)) * 3.2) +
    Math.min(12, Math.log10(Math.max(1, activity)) * 3) +
    Math.max(0, Math.min(16, (buyPressure - 0.5) * 64)) +
    (Number.isFinite(change1h) ? Math.max(0, Math.min(12, change1h * 0.6)) : 0) +
    (Number.isFinite(change5m) ? Math.max(0, Math.min(8, change5m * 1.5)) : 0) +
    (turnover >= 0.15 && turnover <= 5 ? 4 : 0)
  )));
  return {
    network, dex: 'GeckoTerminal', pairAddress: attrs.address, tokenAddress,
    name: String(baseToken.name || attrs.name || '').slice(0, 80),
    symbol: String(baseToken.symbol || '').slice(0, 24),
    quoteSymbol: String(quoteToken.symbol || '').slice(0, 16),
    priceUsd, change24h, change1h, change5m, volume24hUsd, liquidityUsd,
    marketCapUsd: finiteNumber(attrs.market_cap_usd || attrs.fdv_usd),
    buys24h, sells24h, transactions24h: activity,
    ageMinutes: ageMinutes === null ? null : Math.round(ageMinutes),
    volumeLiquidityRatio: Number((liquidityUsd > 0 ? volume24hUsd / liquidityUsd : 0).toFixed(3)),
    score, pairUrl: 'https://www.geckoterminal.com/' + network + '/pools/' + encodeURIComponent(attrs.address),
    imageUrl: null, observedAt: new Date().toISOString()
  };
}

async function performMarketScan() {
  const [profilesResult, jupiterResult, geckoResult, boostsResult] = await Promise.allSettled([
    fetchDexJson('https://api.dexscreener.com/token-profiles/latest/v1'),
    fetchJupiterTokenFeed(),
    fetchGeckoTokenFeed(),
    fetchDexBoostFeeds()
  ]);
  if (profilesResult.status !== 'fulfilled' && jupiterResult.status !== 'fulfilled' &&
      geckoResult.status !== 'fulfilled' && boostsResult.status !== 'fulfilled') {
    throw new Error('ALL_MARKET_DATA_SOURCES_UNAVAILABLE');
  }
  const profiles = profilesResult.status === 'fulfilled' && Array.isArray(profilesResult.value)
    ? profilesResult.value : [];
  const jupiterTokens = jupiterResult.status === 'fulfilled' ? jupiterResult.value : [];
  const geckoTokens = geckoResult.status === 'fulfilled' ? geckoResult.value : [];
  const boostTokens = boostsResult.status === 'fulfilled' ? boostsResult.value : [];
  const dexCandidates = profiles
    .filter(item => item && ['solana', 'bsc'].includes(String(item.chainId || '').toLowerCase()) &&
      typeof item.tokenAddress === 'string' && item.tokenAddress.length > 10);
  const jupiterCandidates = jupiterTokens
    .filter(item => item && typeof item.id === 'string' && item.id.length >= 32)
    .map(item => ({ chainId: 'solana', tokenAddress: item.id }));
  const candidates = [...dexCandidates, ...boostTokens, ...jupiterCandidates, ...geckoTokens];
  const addressesByChain = {
    solana: [...new Set(candidates.filter(x => String(x.chainId || '').toLowerCase() === 'solana').map(x => x.tokenAddress))],
    bsc: [...new Set(candidates.filter(x => String(x.chainId || '').toLowerCase() === 'bsc').map(x => x.tokenAddress))]
  };
  const pairResults = [];
  const dexScanErrors = [];
  for (const chain of ['solana', 'bsc']) {
    const addresses = addressesByChain[chain];
    for (let i = 0; i < addresses.length; i += MARKET_SCAN_CONFIG.batchSize) {
      const batch = addresses.slice(i, i + MARKET_SCAN_CONFIG.batchSize);
      if (!batch.length) continue;
      try {
        const data = await fetchDexJson(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.map(encodeURIComponent).join(',')}`);
        if (Array.isArray(data)) pairResults.push(...data);
      } catch (error) {
        dexScanErrors.push(String(error && error.message || 'DEX_SCAN_FAILED').slice(0, 80));
        break;
      }
    }
  }
  const byPair = new Map();
  for (const pair of pairResults) {
    const item = normalizeMarketPair(pair);
    if (!item) continue;
    const old = byPair.get(item.pairAddress);
    if (!old || item.liquidityUsd > old.liquidityUsd) byPair.set(item.pairAddress, item);
  }
  // GeckoTerminal supplies full pool metrics, not just token discovery. Use
  // those cached pools whenever DexScreener is rate-limited or incomplete.
  const geckoPools = geckoPoolFeedCache.pools.map(normalizeGeckoPool).filter(Boolean);
  for (const item of geckoPools) {
    const old = byPair.get(item.pairAddress);
    if (!old || item.liquidityUsd > old.liquidityUsd) byPair.set(item.pairAddress, item);
  }
  // Keep a full ranked candidate set for each chain. A single global cap
  // lets the busiest chain crowd out the other network before wallet filtering.
  const results = ['solana', 'bsc'].flatMap(network =>
    [...byPair.values()]
      .filter(item => item.network === network)
      .sort((a, b) => b.score - a.score || b.liquidityUsd - a.liquidityUsd)
      .slice(0, MARKET_SCAN_CONFIG.maxResults)
  );
  const activeSources = [];
  if (profilesResult.status === 'fulfilled') activeSources.push('DexScreener Profiles');
  if (boostsResult.status === 'fulfilled') activeSources.push('DexScreener Boost Discovery');
  if (jupiterResult.status === 'fulfilled') activeSources.push('Jupiter Recent + Trending + Top Traded');
  if (geckoResult.status === 'fulfilled' || geckoPoolFeedCache.pools.length) activeSources.push('GeckoTerminal New + Trending + High Volume Pools');
  return {
    source: activeSources.join(' + '),
    sources: activeSources,
    scannedAt: new Date().toISOString(),
    networks: ['solana', 'bsc'],
    candidatesDiscovered: candidates.length,
    pairsEvaluated: pairResults.length,
    qualifyingPairs: results.length,
    providerErrors: dexScanErrors,
    filters: {
      minLiquidityUsd: MARKET_SCAN_CONFIG.minLiquidityUsd,
      minVolume24hUsd: MARKET_SCAN_CONFIG.minVolume24hUsd,
      minTransactions24h: MARKET_SCAN_CONFIG.minTransactions24h,
      minPairAgeMinutes: 10
    },
    results
  };
}

function marketScanSummary(data) {
  return {
    scannedAt: data.scannedAt,
    networks: data.networks,
    candidatesDiscovered: data.candidatesDiscovered,
    pairsEvaluated: data.pairsEvaluated,
    qualifyingPairs: data.qualifyingPairs,
    filters: data.filters,
    // Deliberately omit token names, symbols, addresses, pair URLs and prices.
    resultsVisible: false,
    execution: 'DISABLED'
  };
}

// These controls manage market discovery only. They do not authorize, build,
// sign, broadcast, or execute any trade. Preferences are process-memory only.
app.post('/api/engine/config', requireWalletSession, (req, res) => {
  const body = req.body || {};
  const tradeSizeUsd = Number(body.tradeSizeUsd);
  const riskProfile = body.riskProfile;
  if (!Number.isFinite(tradeSizeUsd) || tradeSizeUsd < 1 || tradeSizeUsd > 100000 ||
      !['low', 'medium', 'high'].includes(riskProfile)) {
    return res.status(400).json({ error: 'INVALID_ENGINE_CONFIG', message: 'Trade size must be between 1 and 100000 USD and risk must be low, medium, or high.' });
  }
  internalEngine.tradeSizeUsd = tradeSizeUsd;
  internalEngine.riskProfile = riskProfile;
  return res.json({ ok: true, tradeSizeUsd, riskProfile, message: 'Preferences saved for this server session. They do not authorize or execute trades.' });
});

app.post('/api/engine/start', requireWalletSession, (_req, res) => {
  // A server-side environment kill switch must not be bypassable by a browser request.
  if (process.env.QX_INTERNAL_ENGINE_ENABLED === 'false') {
    internalEngine.enabled = false;
    if (internalEngineTimer) clearInterval(internalEngineTimer);
    internalEngineTimer = null;
    return res.status(423).json({ ok: false, enabled: false, error: 'ENGINE_DISABLED_BY_SERVER', message: 'Internal engine is disabled by server configuration.' });
  }
  if (internalEngine.enabled) return res.json({ ok: true, enabled: true, message: 'Internal market discovery is already running. Live trading remains disabled.' });
  internalEngine.enabled = true;
  startInternalEngine();
  return res.json({ ok: true, enabled: true, message: 'Internal market discovery started. No trades will be executed.' });
});

app.post('/api/engine/stop', requireWalletSession, (_req, res) => {
  internalEngine.enabled = false;
  if (internalEngineTimer) clearInterval(internalEngineTimer);
  internalEngineTimer = null;
  return res.json({ ok: true, enabled: false, message: 'Internal market discovery stopped. No active or pending trade execution exists.' });
});

app.get('/api/engine/status', (_req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  if (internalEngine.day !== today) {
    internalEngine = { ...internalEngine, day: today, cyclesToday: 0, pairsEvaluatedToday: 0, pairsQualifiedToday: 0 };
  }
  res.json({
    enabled: internalEngine.enabled,
    running: internalEngine.running,
    startedAt: internalEngine.startedAt,
    lastCycleAt: internalEngine.lastCycleAt,
    lastSuccessAt: internalEngine.lastSuccessAt,
    lastError: internalEngine.lastError,
    cyclesToday: internalEngine.cyclesToday,
    pairsEvaluatedToday: internalEngine.pairsEvaluatedToday,
    pairsQualifiedToday: internalEngine.pairsQualifiedToday,
    intervalMs: internalEngine.intervalMs,
    tradeSizeUsd: internalEngine.tradeSizeUsd,
    riskProfile: internalEngine.riskProfile,
    lastAiDecision: internalEngine.lastAiDecision,
    lastAiConfidence: internalEngine.lastAiConfidence,
    lastAiRiskLevel: internalEngine.lastAiRiskLevel,
    lastAiReason: internalEngine.lastAiReason,
    lastAiAt: internalEngine.lastAiAt,
    lastAiError: internalEngine.lastAiError,
    aiDailyCount: internalAnalysisDaily.count,
    aiDailyLimit: INTERNAL_AI_DAILY_LIMIT,
    aiMonthlyBudgetUsd: QX_AI_MONTHLY_LIMIT_USD,
    counterType: 'REAL_PROVIDER_PAIRS_ONLY',
    persistence: 'PROCESS_MEMORY_ONLY',
    liveExecutionEnabled: false,
    note: 'Counters reset on process restart or UTC day change. Render Free may sleep; this worker is not guaranteed to run 24/7.'
  });
});

async function runInternalEngineCycle() {
  if (!internalEngine.enabled || internalEngineCycleInFlight) return;
  internalEngineCycleInFlight = true;
  internalEngine.running = true;
  internalEngine.lastCycleAt = new Date().toISOString();
  const today = new Date().toISOString().slice(0, 10);
  if (internalEngine.day !== today) {
    internalEngine.day = today;
    internalEngine.cyclesToday = 0;
    internalEngine.pairsEvaluatedToday = 0;
    internalEngine.pairsQualifiedToday = 0;
  }
  try {
    let data;
    if (marketScanInFlight) {
      data = await marketScanInFlight;
    } else {
      marketScanInFlight = performMarketScanWithBackoff();
      try { data = await marketScanInFlight; }
      finally { marketScanInFlight = null; }
    }
    marketScanCache = { at: Date.now(), data };
    publishMarketSnapshot(data);
    try {
      if (!OPENAI_API_KEY) throw new Error('AI_NOT_CONFIGURED');
      const ai = await runInternalAiAnalysis(data);
      internalEngine.lastAiDecision = ai.decision;
      internalEngine.lastAiConfidence = ai.confidence;
      internalEngine.lastAiRiskLevel = ai.riskLevel;
      internalEngine.lastAiReason = ai.reason;
      internalEngine.lastAiAt = ai.generatedAt;
      internalEngine.lastAiError = null;
    } catch (aiError) {
      internalEngine.lastAiError = String(aiError && aiError.message || 'AI_ANALYSIS_FAILED').slice(0, 120);
      console.error('QX internal AI analysis failed:', internalEngine.lastAiError);
    }
    internalEngine.cyclesToday += 1;
    internalEngine.pairsEvaluatedToday += Math.max(0, Number(data.pairsEvaluated) || 0);
    internalEngine.pairsQualifiedToday += Math.max(0, Number(data.qualifyingPairs) || 0);
    internalEngine.lastSuccessAt = new Date().toISOString();
    internalEngine.lastError = null;
  } catch (error) {
    internalEngine.lastError = String(error && error.message || 'MARKET_SCAN_FAILED').slice(0, 160);
    console.error('QX internal engine cycle failed:', internalEngine.lastError);
  } finally {
    internalEngineCycleInFlight = false;
    internalEngine.running = false;
  }
}

function startInternalEngine() {
  if (!internalEngine.enabled || internalEngineTimer) return;
  internalEngine.startedAt = new Date().toISOString();
  console.log(`QX internal engine enabled; polling interval ${internalEngine.intervalMs}ms.`);
  // First scan starts immediately; later scans run on the configured interval.
  runInternalEngineCycle().catch(error => console.error('QX engine startup scan failed:', error.message));
  internalEngineTimer = setInterval(() => {
    runInternalEngineCycle().catch(error => console.error('QX engine cycle failed:', error.message));
  }, internalEngine.intervalMs);
}

app.get('/api/market/stream', (req, res) => {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  marketStreamClients.add(res);
  if (marketScanCache.data) {
    const payload = JSON.stringify({ ...marketScanSummary(marketScanCache.data), source: marketScanCache.data.source, live: true });
    res.write(`event: market\ndata: ${payload}\n\n`);
  }
  const heartbeat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch (_) {} }, 20000);
  req.on('close', () => { clearInterval(heartbeat); marketStreamClients.delete(res); });
});

app.get('/api/market/status', (_req, res) => {
  res.json({
    configured: true,
    source: 'DEX Screener public API',
    networks: ['solana', 'bsc'],
    scannerEnabled: true,
    scannerVisibility: 'INTERNAL_ONLY',
    autoRefreshEnabled: internalEngine.enabled,
    engineRunning: internalEngine.running,
    engineIntervalMs: internalEngine.intervalMs,
    executionEnabled: false,
    cachedScanAvailable: Boolean(marketScanCache.data),
    lastScanAt: marketScanCache.at ? new Date(marketScanCache.at).toISOString() : null,
    message: 'Markets are evaluated internally. Token names, symbols and addresses are not returned to the user interface.'
  });
});

// Public status endpoint returns aggregate scan statistics only. The actual
// candidate list remains in process memory and is never sent to the browser.
app.get('/api/market/scan', async (_req, res) => {
  if (marketScanCache.data && Date.now() - marketScanCache.at < 30000) {
    return res.json({ ...marketScanSummary(marketScanCache.data), cached: true });
  }
  if (marketScanInFlight) {
    try {
      const data = await marketScanInFlight;
      return res.json({ ...marketScanSummary(data), cached: false, sharedRequest: true });
    } catch (_error) {
      return res.status(502).json({ error: 'MARKET_SCAN_UNAVAILABLE', message: 'Market data is temporarily unavailable. Please retry.' });
    }
  }
  marketScanInFlight = performMarketScan();
  try {
    const data = await marketScanInFlight;
    marketScanCache = { at: Date.now(), data };
    publishMarketSnapshot(data);
    return res.json({ ...marketScanSummary(data), cached: false });
  } catch (error) {
    console.error('Market scan failed:', error.message);
    return res.status(502).json({ error: 'MARKET_SCAN_UNAVAILABLE', message: 'Market data is temporarily unavailable. Please retry.' });
  } finally {
    marketScanInFlight = null;
  }
});

// Internal AI opportunity assessment. It analyses the strongest qualifying
// candidate on the server and returns no token identity or market pair details.
// This endpoint is analysis-only: it cannot build, sign or submit a transaction.
async function runInternalAiAnalysis(scanOverride = null, networkFilter = null) {
  if (!OPENAI_API_KEY) throw new Error('AI_NOT_CONFIGURED');
  if (internalAnalysisCache.data && Date.now() - internalAnalysisCache.at < 60000 &&
      (!networkFilter || internalAnalysisCache.data.analysisNetwork === networkFilter)) {
    return { ...internalAnalysisCache.data, cached: true };
  }
  if (internalAnalysisInFlight) {
    const shared = await internalAnalysisInFlight;
    if (!networkFilter || shared.analysisNetwork === networkFilter) return { ...shared, sharedRequest: true };
  }
  const today = new Date().toISOString().slice(0, 10);
  if (internalAnalysisDaily.day !== today) internalAnalysisDaily = { day: today, count: 0 };
  if (internalAnalysisDaily.count >= INTERNAL_AI_DAILY_LIMIT) throw new Error('AI_DAILY_LIMIT_REACHED');
  internalAnalysisDaily.count += 1;

  internalAnalysisInFlightNetwork = networkFilter;
  internalAnalysisInFlight = (async () => {
    let scan = scanOverride || marketScanCache.data;
    if (!scan || (!scanOverride && Date.now() - marketScanCache.at > 30000)) {
      if (marketScanInFlight) scan = await marketScanInFlight;
      else {
        marketScanInFlight = performMarketScanWithBackoff();
        try {
          scan = await marketScanInFlight;
          marketScanCache = { at: Date.now(), data: scan };
          publishMarketSnapshot(scan);
        } finally { marketScanInFlight = null; }
      }
    }
    const candidate = (scan.results || []).find(item =>
      (!networkFilter || item.network === networkFilter) &&
      Number.isFinite(item.priceUsd) && item.priceUsd > 0 &&
      Number.isFinite(item.liquidityUsd) && item.liquidityUsd >= MARKET_SCAN_CONFIG.minLiquidityUsd &&
      Number.isFinite(item.volume24hUsd) && item.volume24hUsd >= MARKET_SCAN_CONFIG.minVolume24hUsd &&
      Number.isFinite(item.ageMinutes) && item.ageMinutes >= 1
    );
    if (!candidate) {
      return {
        decision: 'HOLD', confidence: 0, riskLevel: 'HIGH',
        reason: 'No candidate passed the internal market-data filters.',
        candidatesEvaluated: 0, qualifyingPairs: scan.qualifyingPairs,
        generatedAt: new Date().toISOString(), execution: 'DISABLED', tokenDetailsReturned: false,
        analysisNetwork: networkFilter || null, internalCandidate: null
      };
    }
    const snapshot = {
      network: candidate.network, price: candidate.priceUsd,
      change24h: candidate.change24h, volume24h: candidate.volume24hUsd,
      liquidity: candidate.liquidityUsd, marketCap: candidate.marketCapUsd,
      ageMinutes: candidate.ageMinutes == null ? 0 : candidate.ageMinutes,
      transactions24h: candidate.transactions24h,
      volumeLiquidityRatio: candidate.volumeLiquidityRatio
    };
    const { upstream, payload } = await callOpenAIWithBudget({
      model: OPENAI_MODEL, store: false, max_output_tokens: 300,
      instructions: 'You are the risk-first opportunity filter for QX AI TRADER. Evaluate only this anonymous numeric market snapshot. Return HOLD if evidence is incomplete, risk is elevated, liquidity or activity is weak, or the signal is not compelling. Never promise profit. This is analysis only and cannot execute an order. Return only the JSON schema.',
      input: `Assess this anonymous candidate snapshot: ${JSON.stringify(snapshot)}`,
      text: { format: { type: 'json_schema', name: 'qx_internal_opportunity', strict: true, schema: {
        type: 'object', additionalProperties: false,
        properties: {
          decision: { type: 'string', enum: ['BUY', 'HOLD'] },
          confidence: { type: 'integer', minimum: 0, maximum: 100 },
          riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'] },
          reason: { type: 'string' }
        },        required: ['decision', 'confidence', 'riskLevel', 'reason']
      } } }
    });
    if (!upstream.ok) throw new Error(`AI_PROVIDER_HTTP_${upstream.status}`);
    const outputText = (payload.output || []).flatMap(item => item.content || [])
      .filter(part => part.type === 'output_text').map(part => part.text).join('');
    if (!outputText) throw new Error('AI_EMPTY_RESPONSE');
    const analysis = JSON.parse(outputText);
    if (!['BUY', 'HOLD'].includes(analysis.decision) ||
        !Number.isInteger(analysis.confidence) || analysis.confidence < 0 || analysis.confidence > 100 ||
        !['LOW', 'MEDIUM', 'HIGH'].includes(analysis.riskLevel) || typeof analysis.reason !== 'string') {
      throw new Error('AI_RESPONSE_VALIDATION_FAILED');
    }
    return {
      decision: analysis.decision, confidence: analysis.confidence,
      riskLevel: analysis.riskLevel, reason: analysis.reason.slice(0, 400),
      candidatesEvaluated: 1, qualifyingPairs: scan.qualifyingPairs,
      generatedAt: new Date().toISOString(), execution: 'DISABLED', tokenDetailsReturned: false,
      analysisNetwork: networkFilter || null,
      // Private server-side reference; never return this field to the browser.
      internalCandidate: {
        network: candidate.network,
        tokenMint: candidate.tokenAddress,
        observedAt: candidate.observedAt
      }
    };
  })();
  try {
    const data = await internalAnalysisInFlight;
    internalAnalysisCache = { at: Date.now(), data };
    return data;
  } catch (error) {
    internalAnalysisDaily.count = Math.max(0, internalAnalysisDaily.count - 1);
    throw error;
  } finally { internalAnalysisInFlight = null; internalAnalysisInFlightNetwork = null; }
}


app.post('/api/ai/internal-scan', requireWalletSession, async (_req, res) => {
  try {
    const result = await runInternalAiAnalysis();
    const { internalCandidate, ...publicResult } = result;
    return res.json({ ...publicResult, cached: Boolean(result.cached) });
  } catch (error) {
    if (error.message === 'AI_NOT_CONFIGURED') return res.status(503).json({ error: 'AI_NOT_CONFIGURED' });
    if (error.message === 'AI_DAILY_LIMIT_REACHED' || error.code === 'AI_MONTHLY_BUDGET_EXHAUSTED') {
      return res.status(429).json({ error: error.message });
    }
    if (['AI_BUDGET_GUARD_NOT_CONFIGURED','AI_BUDGET_SERVICE_UNAVAILABLE','AI_BUDGET_SETTLEMENT_FAILED'].includes(error.message)) {
      return res.status(503).json({ error: 'AI_BUDGET_GUARD_UNAVAILABLE' });
    }
    console.error('Internal AI scan failed:', error.message);
    return res.status(502).json({ error: 'INTERNAL_ANALYSIS_UNAVAILABLE', message: 'Internal analysis is temporarily unavailable. No trade was placed.' });
  }
});

// One authenticated AI decision can create a database-only Solana dry-run
// intent. It never obtains a swap quote, signs, broadcasts, or moves funds.
// Capital and risk are supplied per request, so one wallet cannot overwrite
// another wallet's process-wide preferences.
app.post('/api/ai/internal-dry-run', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  if (!OWNER_FEE_WALLETS.solana || !validSolanaAddress(OWNER_FEE_WALLETS.solana)) {
    return res.status(503).json({ error: 'SOLANA_FEE_WALLET_NOT_CONFIGURED' });
  }
  try {
    const body = req.body || {};
    const budgetUsd = Number(body.budgetUsd);
    const notionalUsd = Number(body.tradeSizeUsd);
    const riskProfile = body.riskProfile;
    if (!Number.isFinite(budgetUsd) || budgetUsd < 50 || budgetUsd > 100000 ||
        !Number.isFinite(notionalUsd) || notionalUsd <= 0 ||
        !['low', 'medium', 'high'].includes(riskProfile)) {
      return res.status(400).json({ error: 'INVALID_DRY_RUN_CONFIGURATION', message: 'Provide budgetUsd (50-100000), tradeSizeUsd, and riskProfile (low, medium, high).' });
    }

    const analysis = await runInternalAiAnalysis(null, 'solana');
    if (analysis.decision !== 'BUY' || analysis.confidence < 70 || analysis.riskLevel === 'HIGH') {
      return res.json({
        ok: true, decision: analysis.decision, confidence: analysis.confidence,
        riskLevel: analysis.riskLevel, reason: analysis.reason,
        intentCreated: false, status: 'no_trade', realTradingEnabled: false
      });
    }
    const candidate = analysis.internalCandidate;
    if (!candidate || candidate.network !== 'solana' || !validSolanaAddress(candidate.tokenMint)) {
      return res.json({
        ok: true, decision: analysis.decision, confidence: analysis.confidence,
        riskLevel: analysis.riskLevel, intentCreated: false,
        status: 'network_not_ready', realTradingEnabled: false
      });
    }

    const cycleBucket = Math.floor(Date.now() / (10 * 60 * 1000));
    const idempotencyKey = makeIdempotencyKey(
      req.walletSession.address, candidate.tokenMint, 'buy', notionalUsd, cycleBucket
    );
    const intent = validateDryRunIntent({
      network: 'solana', wallet: req.walletSession.address,
      tokenMint: candidate.tokenMint, side: 'buy', budgetUsd,
      maxDailyLossUsd: body.maxDailyLossUsd === undefined ? budgetUsd : body.maxDailyLossUsd,
      notionalUsd, riskProfile,
      maxSlippageBps: body.maxSlippageBps,
      idempotencyKey, feeWallet: OWNER_FEE_WALLETS.solana
    }, req.walletSession.address);

    const saved = await supabaseRpc('qx_record_solana_dry_run_intent', {
      p_wallet: intent.wallet,
      p_token_mint: intent.tokenMint,
      p_side: intent.side,
      p_notional_usd: intent.notionalUsd,
      p_budget_usd: intent.budgetUsd,
      p_max_trade_usd: intent.maxTradeUsd,
      p_max_daily_loss_usd: intent.maxDailyLossUsd,
      p_max_slippage_bps: intent.maxSlippageBps,
      p_platform_fee_amount: intent.estimatedPlatformFeeUsd,
      p_fee_wallet: OWNER_FEE_WALLETS.solana,
      p_idempotency_key: intent.idempotencyKey
    });
    const trade = saved && saved.trade;
    if (!trade || !trade.id) throw new Error('DRY_RUN_DATABASE_INVALID_RESPONSE');
    return res.status(saved.created ? 201 : 200).json({
      ok: true, decision: analysis.decision, confidence: analysis.confidence,
      riskLevel: analysis.riskLevel, intentCreated: saved.created === true,
      tradeId: trade.id, sessionId: trade.session_id,
      status: 'dry_run', network: 'solana',
      estimatedNotionalUsd: intent.notionalUsd,
      estimatedPlatformFeeUsd: intent.estimatedPlatformFeeUsd,
      platformFeeBps: 50, maxTradeUsd: intent.maxTradeUsd,
      maxSlippageBps: intent.maxSlippageBps,
      realTradingEnabled: false, signed: false, broadcast: false, fundsMoved: false
    });
  } catch (error) {
    if (error.message === 'AI_NOT_CONFIGURED') return res.status(503).json({ error: 'AI_NOT_CONFIGURED' });
    if (error.message === 'AI_DAILY_LIMIT_REACHED' || error.code === 'AI_MONTHLY_BUDGET_EXHAUSTED') {
      return res.status(429).json({ error: error.message });
    }
    if (['AI_BUDGET_GUARD_NOT_CONFIGURED','AI_BUDGET_SERVICE_UNAVAILABLE','AI_BUDGET_SETTLEMENT_FAILED'].includes(error.message)) {
      return res.status(503).json({ error: 'AI_BUDGET_GUARD_UNAVAILABLE' });
    }
    if (error && error.code) {
      return res.status(400).json({ error: error.code, message: error.message });
    }
    console.error('AI dry-run intent failed:', error.message);
    return res.status(503).json({ error: 'AI_DRY_RUN_UNAVAILABLE', message: 'No order was placed and no funds moved.' });
  }
});

app.get('/api/wallet/solana/:address', async (req, res) => {
  const address = req.params.address;
  if (!validSolanaAddress(address)) return res.status(400).json({ error: 'INVALID_SOLANA_ADDRESS' });
  try {
    const result = await rpcRequest(SOLANA_RPC_URL, 'getBalance', [address, { commitment: 'confirmed' }]);
    return res.json({ network: 'Solana', address, lamports: result.value, balance: result.value / 1e9, unit: 'SOL' });
  } catch (error) {
    return res.status(502).json({ error: 'SOLANA_RPC_UNAVAILABLE', message: error.message });
  }
});

app.get('/api/wallet/bsc/:address', async (req, res) => {
  const address = req.params.address;
  if (!validEvmAddress(address)) return res.status(400).json({ error: 'INVALID_BSC_ADDRESS' });
  try {
    const [chainId, result] = await Promise.all([
      rpcRequest(BSC_RPC_URL, 'eth_chainId', []),
      rpcRequest(BSC_RPC_URL, 'eth_getBalance', [address, 'latest'])
    ]);
    if (chainId !== '0x38') throw new Error('BSC_RPC_WRONG_CHAIN');
    const wei = BigInt(result);
    const whole = wei / 10n ** 18n;
    const fraction = wei % 10n ** 18n;
    const balance = `${whole}.${fraction.toString().padStart(18, '0').replace(/0+$/, '') || '0'}`;
    return res.json({ network: 'BNB Chain', chainId: 56, address, balance, unit: 'BNB' });
  } catch (error) {
    return res.status(502).json({ error: 'BSC_RPC_UNAVAILABLE', message: error.message });
  }
});

// Returns an unsigned 0x Swap API v2 quote for BNB Smart Chain (chainId 56).
// The quote must contain the requested 0.50% integrator fee and target the
// official BSC AllowanceHolder. This endpoint never signs or broadcasts.
app.post('/api/bsc/build', requireWalletSession, async (req, res) => {
  if (!sessionOwnsNetworkWallet(req, 'bsc', req.body && req.body.taker)) return res.status(403).json({ error: 'WALLET_SESSION_ADDRESS_MISMATCH' });
  return res.status(503).json({ error: 'LIVE_TRADING_NOT_ENABLED', message: 'BNB live trading is disabled until secure transaction construction and fee settlement are implemented.' });
  if (!OWNER_FEE_WALLETS.bsc || !validEvmAddress(OWNER_FEE_WALLETS.bsc)) return res.status(503).json({ error: 'BSC_FEE_WALLET_NOT_CONFIGURED' });
  if (!ZEROX_API_KEY) {
    return res.status(503).json({ error: 'ZEROX_API_KEY_MISSING', message: 'Configure ZEROX_API_KEY in the server environment. Do not put it in the frontend.' });
  }
  const { sellToken, buyToken, sellAmount, taker, feeToken, slippageBps = 50 } = req.body || {};
  if (!validBscToken(sellToken) || !validBscToken(buyToken) ||
      sellToken.toLowerCase() === buyToken.toLowerCase() ||
      !validEvmAddress(taker) || !validUnsignedAmount(sellAmount)) {
    return res.status(400).json({ error: 'INVALID_BSC_SWAP_PARAMETERS' });
  }
  if (!validBscToken(feeToken) ||
      (feeToken.toLowerCase() !== sellToken.toLowerCase() && feeToken.toLowerCase() !== buyToken.toLowerCase())) {
    return res.status(400).json({ error: 'INVALID_FEE_TOKEN', message: 'feeToken must equal sellToken or buyToken.' });
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 300) {
    return res.status(400).json({ error: 'INVALID_SLIPPAGE', message: 'Slippage must be between 10 and 300 bps.' });
  }

  try {
    const chainId = await rpcRequest(BSC_RPC_URL, 'eth_chainId', []);
    if (chainId !== '0x38') throw new Error('BSC_RPC_WRONG_CHAIN');

    // Reject fake/non-contract ERC-20 addresses before requesting a firm quote.
    for (const token of new Set([sellToken, buyToken].filter(t => t.toLowerCase() !== BSC_NATIVE_TOKEN))) {
      const code = await rpcRequest(BSC_RPC_URL, 'eth_getCode', [token, 'latest']);
      if (typeof code !== 'string' || code === '0x' || /^0x0+$/.test(code)) {
        throw new Error('BSC_TOKEN_CONTRACT_NOT_FOUND');
      }
    }

    const params = new URLSearchParams({
      chainId: String(BSC_CHAIN_ID),
      sellToken,
      buyToken,
      sellAmount,
      taker,
      swapFeeRecipient: OWNER_FEE_WALLETS.bsc,
      swapFeeBps: String(PLATFORM_FEE_BPS),
      swapFeeToken: feeToken,
      slippageBps: String(slippageBps)
    });
    const upstream = await fetch(`https://api.0x.org/swap/allowance-holder/quote?${params.toString()}`, {
      headers: { '0x-api-key': ZEROX_API_KEY, '0x-version': 'v2', accept: 'application/json' },
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return res.status(502).json({ error: 'ZEROX_QUOTE_FAILED', upstreamStatus: upstream.status,
        details: payload && payload.message ? payload.message : payload });
    }

    const tx = payload.transaction || {};
    const fee = payload.fees && payload.fees.integratorFee;
    const feeBaseAmount = feeToken.toLowerCase() === sellToken.toLowerCase()
      ? sellAmount
      : payload.buyAmount;

    if (payload.chainId !== undefined && Number(payload.chainId) !== BSC_CHAIN_ID) {
      return res.status(502).json({ error: 'ZEROX_WRONG_CHAIN' });
    }
    if (!validEvmAddress(tx.to) || tx.to.toLowerCase() !== BSC_ALLOWANCE_HOLDER ||
        !isHexData(tx.data) || typeof tx.value !== 'string' || !/^0x[0-9a-fA-F]*$/.test(tx.value) ||
        !fee || typeof fee.amount !== 'string' || BigInt(fee.amount) <= 0n ||
        typeof fee.token !== 'string' || fee.token.toLowerCase() !== feeToken.toLowerCase() ||
        !feeMatchesBps(fee.amount, feeBaseAmount, PLATFORM_FEE_BPS)) {
      return res.status(502).json({ error: 'ZEROX_QUOTE_VALIDATION_FAILED',
        message: 'The quote did not pass the 0.50% platform fee and expected BNB AllowanceHolder checks. No build was returned.' });
    }

    return res.json({
      network: 'BNB Chain', chainId: BSC_CHAIN_ID,
      mode: 'unsigned-build-only', realTradingEnabled: false,
      platformFeeBps: PLATFORM_FEE_BPS, platformFeePercent: 0.50,
      feeRecipient: OWNER_FEE_WALLETS.bsc,
      fee: { amount: fee.amount, token: fee.token, type: fee.type || 'volume' },
      allowanceTarget: payload.allowanceTarget || (payload.issues && payload.issues.allowance && payload.issues.allowance.spender) || BSC_ALLOWANCE_HOLDER,
      quote: payload,
      warning: 'Unsigned quote only. Review token approvals, fee, slippage, gas and transaction details; obtain explicit wallet approval before signing and broadcasting.'
    });
  } catch (error) {
    const known = new Set(['BSC_RPC_WRONG_CHAIN', 'BSC_TOKEN_CONTRACT_NOT_FOUND']);
    const status = known.has(error.message) ? 422 : 502;
    return res.status(status).json({ error: known.has(error.message) ? error.message : 'BSC_BUILD_UNAVAILABLE', message: error.message });
  }
});

// Persist a Solana trade intent for audit/risk testing only. This route never
// requests a Jupiter transaction, signs, broadcasts, or moves funds.
app.post('/api/solana/dry-run', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  if (!OWNER_FEE_WALLETS.solana || !validSolanaAddress(OWNER_FEE_WALLETS.solana)) {
    return res.status(503).json({ error: 'SOLANA_FEE_WALLET_NOT_CONFIGURED' });
  }
  try {
    const intent = validateDryRunIntent({
      ...(req.body || {}),
      network: req.body && req.body.network ? req.body.network : 'solana',
      feeWallet: OWNER_FEE_WALLETS.solana
    }, req.walletSession.address);
    const saved = await supabaseRpc('qx_record_solana_dry_run_intent', {
      p_wallet: intent.wallet,
      p_token_mint: intent.tokenMint,
      p_side: intent.side,
      p_notional_usd: intent.notionalUsd,
      p_budget_usd: intent.budgetUsd,
      p_max_trade_usd: intent.maxTradeUsd,
      // Legacy database field only; set to full budget, not a daily stop.
      p_max_daily_loss_usd: intent.budgetUsd,
      p_max_slippage_bps: intent.maxSlippageBps,
      p_platform_fee_amount: intent.estimatedPlatformFeeUsd,
      p_fee_wallet: OWNER_FEE_WALLETS.solana,
      p_idempotency_key: intent.idempotencyKey
    });
    const trade = saved && saved.trade;
    if (!trade || !trade.id) throw new Error('DRY_RUN_DATABASE_INVALID_RESPONSE');
    return res.status(saved.created ? 201 : 200).json({
      ok: true,
      created: saved.created === true,
      tradeId: trade.id,
      sessionId: trade.session_id,
      status: 'dry_run',
      network: 'solana',
      estimatedNotionalUsd: intent.notionalUsd,
      estimatedPlatformFeeUsd: intent.estimatedPlatformFeeUsd,
      platformFeeBps: 50,
      riskProfile: intent.riskProfile,
      maxTradeUsd: intent.maxTradeUsd,
      maxSlippageBps: intent.maxSlippageBps,
      realTradingEnabled: false,
      signed: false,
      broadcast: false,
      fundsMoved: false
    });
  } catch (error) {
    const status = error && error.code ? 400 : 503;
    return res.status(status).json({
      error: error && error.code ? error.code : 'DRY_RUN_UNAVAILABLE',
      message: error && error.code ? error.message : 'Dry-run intent could not be safely recorded.'
    });
  }
});


/* Persistent demo-only paper trading. These endpoints never build, sign,
 * approve, broadcast, or submit a blockchain transaction. Prices are fetched
 * server-side from DexScreener; browser-supplied prices are never trusted. */
async function fetchPaperQuoteUncached(network, asset) {
  const validAsset = network === 'solana' ? validSolanaAddress(asset) : network === 'bsc' ? validEvmAddress(asset) : false;
  if (!validAsset) throw Object.assign(new Error('INVALID_ASSET'), { code: 'INVALID_ASSET' });

  // Prefer a fresh, batched Jupiter quote for Solana. The auto engine evaluates
  // several candidates at once; individual DexScreener calls for each candidate
  // were causing provider 429s and starving otherwise healthy paper cycles.
  if (network === 'solana') {
    const jupiter = jupiterPaperPriceCache.get(asset);
    if (jupiter && Date.now() - jupiter.at <= 15000 &&
        Number.isFinite(jupiter.priceUsd) && jupiter.priceUsd > 0 &&
        Number(jupiter.liquidityUsd) >= MARKET_SCAN_CONFIG.minLiquidityUsd) {
      return {
        asset, network, priceUsd: jupiter.priceUsd, liquidityUsd: jupiter.liquidityUsd,
        pairAddress: null, dexId: null, source: jupiter.source,
        blockId: jupiter.blockId, fetchedAt: new Date(jupiter.at).toISOString()
      };
    }
  }

  // Reuse the latest GeckoTerminal pool snapshot before making another request.
  const cachedGecko = geckoPoolFeedCache.pools
    .filter(entry => entry.network === network &&
      String(entry.pool?.relationships?.base_token?.data?.id || '').toLowerCase() ===
        (network + '_' + asset).toLowerCase())
    .map(normalizeGeckoPool).filter(item =>
      item && item.liquidityUsd >= MARKET_SCAN_CONFIG.minLiquidityUsd)
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
  if (cachedGecko) return {
    asset, network, priceUsd: cachedGecko.priceUsd, liquidityUsd: cachedGecko.liquidityUsd,
    pairAddress: cachedGecko.pairAddress, dexId: 'GeckoTerminal',
    source: 'GeckoTerminal', fetchedAt: new Date().toISOString()
  };

  let dexError = null;
  try {
    assertDexScreenerAvailable();
    const response = await fetch('https://api.dexscreener.com/latest/dex/tokens/' + encodeURIComponent(asset), {
      headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000)
    });
    if (response.status === 429) {
      markDexScreenerRateLimited(response.headers.get('retry-after'));
      throw new Error('DEXSCREENER_RATE_LIMITED');
    }
    if (!response.ok) throw new Error('PAPER_QUOTE_UNAVAILABLE');
    dexScreenerRateLimitCount = 0;
    const payload = await response.json().catch(() => ({}));
    const pairs = Array.isArray(payload.pairs) ? payload.pairs : [];
    const candidates = pairs.filter(pair => {
      const matches = pair && pair.chainId === network &&
        String(pair.baseToken?.address || '').toLowerCase() === asset.toLowerCase();
      return matches && Number(pair.liquidity?.usd) >= MARKET_SCAN_CONFIG.minLiquidityUsd &&
        Number.isFinite(Number(pair.priceUsd)) && Number(pair.priceUsd) > 0;
    }).sort((a,b) => Number(b.liquidity.usd) - Number(a.liquidity.usd));
    const pair = candidates[0];
    if (pair) return {
      asset, network, priceUsd: Number(pair.priceUsd), liquidityUsd: Number(pair.liquidity.usd),
      pairAddress: pair.pairAddress || null, dexId: pair.dexId || null,
      source: 'DexScreener', fetchedAt: new Date().toISOString()
    };
    dexError = new Error('NO_LIQUID_MARKET');
  } catch (error) { dexError = error; }

  // One cached GeckoTerminal refresh is shared by all concurrent callers.
  try { await fetchGeckoTokenFeed(); } catch (_) {}
  const fallback = geckoPoolFeedCache.pools
    .filter(entry => entry.network === network &&
      String(entry.pool?.relationships?.base_token?.data?.id || '').toLowerCase() ===
        (network + '_' + asset).toLowerCase())
    .map(normalizeGeckoPool).filter(item =>
      item && item.liquidityUsd >= MARKET_SCAN_CONFIG.minLiquidityUsd)
    .sort((a,b) => b.liquidityUsd - a.liquidityUsd)[0];
  if (fallback) return {
    asset, network, priceUsd: fallback.priceUsd, liquidityUsd: fallback.liquidityUsd,
    pairAddress: fallback.pairAddress, dexId: 'GeckoTerminal',
    source: 'GeckoTerminal', fetchedAt: new Date().toISOString()
  };
  throw Object.assign(new Error(dexError?.message || 'PAPER_QUOTE_UNAVAILABLE'), {
    code: dexError?.message || 'PAPER_QUOTE_UNAVAILABLE'
  });
}
const paperQuoteCache = new Map();
const paperQuoteFailureCache = new Map();
const paperQuoteInFlight = new Map();
// Jupiter Price API V3 fallback cache. Batch up to 50 Solana mints per request;
// keyless access is deliberately throttled more conservatively than the API limit.
const jupiterPaperPriceCache = new Map();
let jupiterPaperPriceLastRequestAt = 0;
let jupiterPaperPriceInFlight = null;
let jupiterPaperBlockedUntil = 0;
let jupiterPaperRateLimitCount = 0;
async function primeJupiterPaperPrices(assets) {
  const unique = [...new Set((assets || []).filter(validSolanaAddress))].slice(0, 50);
  const now = Date.now();
  const missing = unique.filter(asset => {
    const cached = jupiterPaperPriceCache.get(asset);
    return !cached || now - cached.at > 15000;
  });
  if (!missing.length) return;
  if (jupiterPaperPriceInFlight) return jupiterPaperPriceInFlight;
  if (Date.now() < jupiterPaperBlockedUntil) return;
  const minIntervalMs = JUPITER_API_KEY ? 1100 : 2100;
  if (now - jupiterPaperPriceLastRequestAt < minIntervalMs) return;
  jupiterPaperPriceLastRequestAt = now;
  jupiterPaperPriceInFlight = (async () => {
    const headers = { accept: 'application/json', 'user-agent': 'QX-AI-TRADER/1.0' };
    if (JUPITER_API_KEY) headers['x-api-key'] = JUPITER_API_KEY;
    const url = 'https://api.jup.ag/price/v3?ids=' + encodeURIComponent(missing.join(','));
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (response.status === 429) {
      jupiterPaperRateLimitCount = Math.min(5, jupiterPaperRateLimitCount + 1);
      jupiterPaperBlockedUntil = Date.now() + Math.min(300000, 60000 * (2 ** (jupiterPaperRateLimitCount - 1)));
      throw new Error('JUPITER_PRICE_RATE_LIMITED');
    }
    if (!response.ok) throw new Error('JUPITER_PRICE_UNAVAILABLE');
    jupiterPaperRateLimitCount = 0;
    jupiterPaperBlockedUntil = 0;
    const payload = await response.json().catch(() => ({}));
    const fetchedAt = Date.now();
    for (const asset of missing) {
      const item = payload && payload[asset];
      const priceUsd = Number(item && item.usdPrice);
      const liquidityUsd = Number(item && item.liquidity);
      const priceAt = Date.parse(item && item.createdAt || '');
      // Reject absent, non-positive, stale, or thin-liquidity prices.
      if (!Number.isFinite(priceUsd) || priceUsd <= 0 ||
          !Number.isFinite(liquidityUsd) || liquidityUsd < MARKET_SCAN_CONFIG.minLiquidityUsd ||
          !Number.isFinite(priceAt) || fetchedAt - priceAt > 120000 || priceAt > fetchedAt + 30000) {
        jupiterPaperPriceCache.delete(asset);
        continue;
      }
      jupiterPaperPriceCache.set(asset, {
        at: fetchedAt, priceUsd, liquidityUsd,
        blockId: Number.isFinite(Number(item.blockId)) ? Number(item.blockId) : null,
        source: 'Jupiter Price API V3'
      });
    }
    if (jupiterPaperPriceCache.size > 500) {
      for (const [asset, item] of jupiterPaperPriceCache) {
        if (fetchedAt - item.at > 60000) jupiterPaperPriceCache.delete(asset);
      }
    }
  })().catch(error => {
    console.warn('Jupiter paper price fallback unavailable:', String(error && error.message || error).slice(0, 100));
  }).finally(() => { jupiterPaperPriceInFlight = null; });
  return jupiterPaperPriceInFlight;
}
async function fetchPaperQuote(network, asset) {
  const key = network + ':' + asset.toLowerCase();
  const now = Date.now();
  const cached = paperQuoteCache.get(key);
  if (cached && now - cached.at < 15000) return cached.quote;
  const failed = paperQuoteFailureCache.get(key);
  if (failed && now - failed.at < 30000) {
    throw Object.assign(new Error(failed.code), { code: failed.code });
  }
  if (paperQuoteInFlight.has(key)) return paperQuoteInFlight.get(key);
  const pending = fetchPaperQuoteUncached(network, asset).then(quote => {
    paperQuoteFailureCache.delete(key);
    paperQuoteCache.set(key, { at: Date.now(), quote });
    if (paperQuoteCache.size > 500) {
      for (const [cacheKey, entry] of paperQuoteCache) {
        if (Date.now() - entry.at > 30000) paperQuoteCache.delete(cacheKey);
      }
    }    return quote;
  }).catch(error => {
    // Cache failed quotes briefly too; otherwise every 750ms engine tick
    // hammers DexScreener with the same token that has no usable pool.
    const code = String(error && error.code || error && error.message || 'PAPER_QUOTE_UNAVAILABLE').slice(0, 120);
    paperQuoteFailureCache.set(key, { at: Date.now(), code });
    if (paperQuoteFailureCache.size > 1000) {
      for (const [cacheKey, entry] of paperQuoteFailureCache) {
        if (Date.now() - entry.at > 60000) paperQuoteFailureCache.delete(cacheKey);
      }
    }
    throw error;
  }).finally(() => paperQuoteInFlight.delete(key));
  paperQuoteInFlight.set(key, pending);
  return pending;
}
function paperInitialState(req) {
  const body = req.body || {};
  return paperTrading.createAccount(req.walletSession.address, {
    startingBalanceUsd: body.startingBalanceUsd === undefined ? 10000 : body.startingBalanceUsd,
    maxTradeUsd: body.maxTradeUsd === undefined ? (body.startingBalanceUsd === undefined ? 10000 : body.startingBalanceUsd) : body.maxTradeUsd,
    maxDailyLossUsd: body.maxDailyLossUsd === undefined ? 0 : body.maxDailyLossUsd,
    maxSlippageBps: body.maxSlippageBps === undefined ? 50 : body.maxSlippageBps,
    maxOpenPositions: body.maxOpenPositions === undefined ? 50 : body.maxOpenPositions,
    stopLossPct: body.stopLossPct === undefined ? 0 : body.stopLossPct,
    takeProfitPct: body.takeProfitPct === undefined ? 4 : body.takeProfitPct
  });
}
async function loadPaperAccount(req) {
  const initial = paperInitialState(req);
  const loaded = await supabaseRpc('qx_paper_account_load', {
    p_network: req.walletSession.network,
    p_wallet: req.walletSession.address,
    p_initial_state: initial
  });
  const row = Array.isArray(loaded) ? loaded[0] : loaded;
  if (!row || !row.state || !Number.isInteger(Number(row.version))) throw new Error('PAPER_DATABASE_INVALID_RESPONSE');
  const state = row.state;
  // Migrate older persisted accounts to discretionary sizing with no loss halt.
  state.maxTradeUsd = Number(state.startingBalanceUsd || 0);
  state.maxDailyLossUsd = 0;
  state.maxOpenPositions = 500;
  if (typeof state.botEnabled !== 'boolean') state.botEnabled = false;
  state.stopLossPct = 0;
  // A 4% target clears the simulator's round-trip fee/slippage drag more realistically than 10%.
  state.takeProfitPct = 4;
  if (state.stopReason === 'DAILY_LOSS_LIMIT_REACHED') {
    state.status = 'active';
    state.stopReason = null;
  }
  return { version: Number(row.version), state };
}
async function savePaperAccount(req, version, state) {
  const saved = await supabaseRpc('qx_paper_account_save', {
    p_network: req.walletSession.network,
    p_wallet: req.walletSession.address,
    p_expected_version: version,
    p_state: state
  });
  const row = Array.isArray(saved) ? saved[0] : saved;
  return Boolean(row && row.saved === true);
}
async function updatePaperAccount(req, mutate, options = {}) {
  const maxAttempts = Math.max(1, Math.min(30, Number(options.maxAttempts) || 5));
  const retryDelayMs = Math.max(0, Math.min(250, Number(options.retryDelayMs) || 0));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const loaded = await loadPaperAccount(req);
    const result = mutate(loaded.state);
    if (result && result.noSave) return result.value;
    if (await savePaperAccount(req, loaded.version, loaded.state)) return result;
    if (retryDelayMs && attempt + 1 < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, Math.min(retryDelayMs * (attempt + 1), 250)));
    }
  }
  throw new Error('PAPER_ACCOUNT_BUSY_RETRY');
}
const paperMarkCursors = new Map();
const PAPER_MARK_BATCH_SIZE = 25;
async function refreshPaperAccountMarks(req) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const loaded = await loadPaperAccount(req);
    const assets = Object.keys(loaded.state.positions || {});
    // Rotate a bounded batch so large portfolios never fan out hundreds of
    // simultaneous provider requests and stall the API/dashboard.
    const key = paperEngineKey(req.walletSession);
    const cursor = Number(paperMarkCursors.get(key) || 0);
    const selectedAssets = assets.length > PAPER_MARK_BATCH_SIZE
      ? Array.from({ length: Math.min(PAPER_MARK_BATCH_SIZE, assets.length) },
          (_, index) => assets[(cursor + index) % assets.length])
      : assets;
    if (assets.length > PAPER_MARK_BATCH_SIZE) {
      paperMarkCursors.set(key, (cursor + selectedAssets.length) % assets.length);
    } else {
      paperMarkCursors.set(key, 0);
    }
    // Refresh only this batch in Jupiter, then use provider fallbacks.
    if (req.walletSession.network === 'solana' && selectedAssets.length) {
      await primeJupiterPaperPrices(selectedAssets);
    }
    const quotes = await Promise.all(selectedAssets.map(async asset => {
      try { return [asset, await fetchPaperQuote(req.walletSession.network, asset)]; }
      catch (_) { return [asset, null]; }
    }));
    const marks = {};
    for (const [asset, quote] of quotes) if (quote) marks[asset] = quote.priceUsd;
    paperTrading.updateMarks(loaded.state, marks);
    if (await savePaperAccount(req, loaded.version, loaded.state)) {
      return { ...paperTrading.snapshot(loaded.state), version: loaded.version + 1,
        totalTradeCount: Array.isArray(loaded.state.orders) ? loaded.state.orders.length : 0 };
    }
  }
  throw new Error('PAPER_ACCOUNT_BUSY_RETRY');
}

// Dashboard price marks are refreshed at most once every five seconds per wallet.
// Concurrent browser polls share the same refresh so they cannot pile up provider calls.
const paperDashboardMarkRefreshes = new Map();
async function getPaperDashboardSnapshot(req) {
  const key = paperEngineKey(req.walletSession);
  const current = paperDashboardMarkRefreshes.get(key);
  if (current && (current.promise || Date.now() - current.at < 5000)) {
    if (current.promise) return current.promise;
    const loaded = await loadPaperAccount(req);
    return { ...paperTrading.snapshot(loaded.state), version: loaded.version,
      totalTradeCount: Array.isArray(loaded.state.orders) ? loaded.state.orders.length : 0 };
  }
  const entry = { at: Date.now(), promise: null };
  entry.promise = refreshPaperAccountMarks(req).then(snapshot => {
    entry.at = Date.now();
    entry.promise = null;
    return snapshot;
  }).catch(error => {
    paperDashboardMarkRefreshes.delete(key);
    throw error;
  });
  paperDashboardMarkRefreshes.set(key, entry);
  return entry.promise;
}

// Wallet-scoped autonomous PAPER engine. It can only write to the virtual ledger;
// it never calls a signer, swap builder, chain RPC, or transaction broadcaster.
const paperAutoEngines = new Map();
const PAPER_AUTO_INTERVAL_MS = Math.max(1000, Number(process.env.QX_PAPER_AUTO_INTERVAL_MS || 1500));

function paperEngineKey(session) { return session.network + ':' + session.address; }
function paperEngineStatus(session) {
  const engine = paperAutoEngines.get(paperEngineKey(session));
  return { running: Boolean(engine && engine.running), intervalMs: PAPER_AUTO_INTERVAL_MS,
    mode: 'PAPER', liveExecutionEnabled: false,
    startedAt: engine && engine.startedAt || null,
    lastAction: engine && engine.lastAction || null,
    lastError: engine && engine.lastError || null,
    consecutiveFailures: Number(engine && engine.consecutiveFailures || 0),
    lastSuccessAt: engine && engine.lastSuccessAt || null,
    lastDecisionAt: engine && engine.lastDecisionAt || null,
    lastScanAt: engine && engine.lastScanAt || null,
    cycleCount: Number(engine && engine.cycleCount || 0), lastCycleAt: engine && engine.lastCycleAt || null };
}
async function runPaperAutoCycle(session, engine) {
  if (engine.stopped || session.expiresAt <= Date.now()) {
    engine.stopped = true;
    engine.running = false;
    if (engine.timer) clearInterval(engine.timer);
    paperAutoEngines.delete(paperEngineKey(session));
    return;
  }
  if (engine.inFlight) return;
  // Keep the worker alive during provider/database outages, but back off
  // repeated failures instead of hammering dependencies every 1.5 seconds.
  if (Number(engine.nextRetryAt || 0) > Date.now()) {
    engine.running = !engine.stopped;
    engine.lastAction = 'RECOVERING_AFTER_TRANSIENT_ERROR';
    return;
  }
  engine.inFlight = true;
  engine.lastCycleAt = new Date().toISOString();
  let cycleFailed = false;
  engine.cycleCount = Number(engine.cycleCount || 0) + 1;
  const req = { walletSession: session };
  try {
    // A database-backed lease guarantees only one Render instance can trade
    // a wallet at a time, including overlapping instances during rolling deploys.
    const lease = await supabaseRpc('qx_paper_engine_acquire', {
      p_network: session.network, p_wallet: session.address,
      p_owner_id: engine.ownerId, p_ttl_seconds: 90
    });
    const leaseAcquired = lease === true || lease === 'true' ||
      (Array.isArray(lease) && (lease[0] === true || lease[0]?.qx_paper_engine_acquire === true));
    if (!leaseAcquired) {
      engine.leaseHeld = false;
      engine.running = !engine.stopped;
      engine.consecutiveFailures = Number(engine.consecutiveFailures || 0) + 1;
      const retryMs = Math.min(30000, 1500 * (2 ** Math.min(5, engine.consecutiveFailures - 1)));
      engine.nextRetryAt = Date.now() + retryMs;
      engine.lastAction = 'WAITING_FOR_SINGLE_ENGINE_LEASE';
      engine.lastError = 'ENGINE_LEASE_BUSY';
      cycleFailed = true;
      return;
    }
    engine.leaseHeld = true;
    engine.running = true;
    engine.nextRetryAt = 0;
    // Refresh position marks every 5 seconds so displayed unrealized P/L follows verified market quotes more closely.
    // This avoids a Supabase write on every engine tick while keeping the dashboard live.
    let account;
    if (!engine.lastMarksAt || Date.now() - engine.lastMarksAt >= 5000) {
      account = await refreshPaperAccountMarks(req);
      engine.lastMarksAt = Date.now();
    } else {
      const loaded = await loadPaperAccount(req);
      account = paperTrading.snapshot(loaded.state);
    }
    if (account.status !== 'active') {
      engine.lastAction = 'ACCOUNT_NOT_ACTIVE';
      engine.stopped = true;
      engine.running = false;
      if (engine.timer) clearInterval(engine.timer);
      paperAutoEngines.delete(paperEngineKey(session));
      return;
    }
    let scan = marketScanCache.data;
    // Refill the discovery queue quickly when every candidate is rejected.
    // Provider feeds remain cached/coalesced, so this refreshes pair discovery
    // without serially waiting on each rejected token or hammering Jupiter.
    const searchingNextBatch = String(engine.lastAction || '').startsWith('SEARCHING_NEXT_BATCH');
    const marketCacheTtlMs = searchingNextBatch ? 5000 : 45000;
    if (!scan || Date.now() - marketScanCache.at > marketCacheTtlMs) {
      if (marketScanInFlight) scan = await marketScanInFlight;
      else {
        marketScanInFlight = performMarketScanWithBackoff();
        try {
          scan = await marketScanInFlight;
          marketScanCache = { at: Date.now(), data: scan };
          publishMarketSnapshot(scan);
        } finally { marketScanInFlight = null; }
      }
    }
    engine.lastScanAt = new Date().toISOString();
    // Rotate out on market momentum reversal; this is not a loss-based halt.
    for (const position of account.positions || []) {
      const market = (scan.results || []).find(item => item.network === session.network && item.tokenAddress === position.asset);
      const marketObservedAt = Date.parse(market && (market.observedAt || scan.scannedAt) || '');
      const marketAgeMs = Date.now() - marketObservedAt;
      const marketSignalFresh = Number.isFinite(marketObservedAt) &&
        marketAgeMs >= -30000 && marketAgeMs <= 60000;
      const momentumExit = marketSignalFresh && market &&
        Number.isFinite(market.change5m) && Number.isFinite(market.change1h) &&
        market.change5m <= -2.5 && market.change1h <= -5 &&
        Number(market.sells24h) > Number(market.buys24h) * 1.5;
      // Evaluate the configured take-profit target from real marked prices.
      // Previously this branch waited for position.exitSignal, but no code ever
      // assigned that flag, so profitable positions could remain open forever.
      const entryPrice = Number(position.averageEntryPriceUsd);
      const markedPrice = Number(position.markPriceUsd);
      const takeProfitPct = Math.max(0.5, Number(account.takeProfitPct) || 3.5);
      const takeProfit = Number.isFinite(entryPrice) && entryPrice > 0 &&
        Number.isFinite(markedPrice) && markedPrice >= entryPrice * (1 + takeProfitPct / 100);
      if (!takeProfit && !momentumExit) continue;
      let quote;
      try {
        quote = await fetchPaperQuote(session.network, position.asset);
      } catch (quoteError) {
        // A stale/illiquid holding must never block entries in other valid markets.
        engine.lastAction = 'SKIP_EXIT_NO_QUOTE:' + position.asset.slice(0, 8);
        engine.lastError = String(quoteError && (quoteError.code || quoteError.message) || 'PAPER_QUOTE_UNAVAILABLE').slice(0, 120);
        continue;
      }
      const confirmedTakeProfit = takeProfit && quote.priceUsd >= entryPrice * (1 + takeProfitPct / 100);
      if (!confirmedTakeProfit && !momentumExit) {
        engine.lastAction = 'HOLD_TAKE_PROFIT_NOT_CONFIRMED:' + position.asset.slice(0, 8);
        continue;
      }
      const notionalUsd = Number((position.quantity * quote.priceUsd * (1 - 50 / 10000)).toFixed(6));
      if (!(notionalUsd > 0)) continue;
      try {
        await updatePaperAccount(req, state => {
          if (engine.stopped || state.botEnabled !== true || state.status !== 'active') {
            return { noSave: true, value: { skipped: 'BOT_STOP_REQUESTED' } };
          }
          return paperTrading.placeOrder(state, {
            asset: position.asset, side: 'sell', referencePriceUsd: quote.priceUsd,
            notionalUsd, slippageBps: 50, closePosition: true,
            idempotencyKey: 'qx-paper-auto-sell-' + crypto.randomUUID()
          });
        });
      } catch (sellError) {
        if (sellError && sellError.code === 'NO_LIQUID_MARKET') {
          engine.lastAction = 'SKIP_EXIT_NO_LIQUID_MARKET:' + position.asset.slice(0, 8);
          engine.lastError = 'NO_LIQUID_MARKET';
          continue;
        }
        throw sellError;
      }
      engine.lastAction = (confirmedTakeProfit ? 'TAKE_PROFIT:' : 'MOMENTUM_EXIT:') + position.asset.slice(0, 8);
      engine.lastDecisionAt = new Date().toISOString();
      // Continue managing remaining positions and scan for entries in this cycle.
    }
    // Paper trading uses a deterministic market-data rule set so it keeps
    // working even when the optional OpenAI API has no credits. This never
    // signs, broadcasts, or moves real funds.
    const unheld = (scan.results || []).filter(item =>
      item.network === session.network &&
      !((account.positions || []).some(position => position.asset === item.tokenAddress)) &&
      Number.isFinite(item.priceUsd) && item.priceUsd > 0 &&
      Number.isFinite(item.liquidityUsd) && item.liquidityUsd >= MARKET_SCAN_CONFIG.minLiquidityUsd &&
      Number.isFinite(item.volume24hUsd) && item.volume24hUsd >= MARKET_SCAN_CONFIG.minVolume24hUsd &&
      (item.ageMinutes === null || (Number.isFinite(item.ageMinutes) && item.ageMinutes >= 1)) &&
      (Number(item.buys24h) + Number(item.sells24h)) >= MARKET_SCAN_CONFIG.minTransactions24h
    );
    const strictCandidates = unheld.filter(item =>
      Number.isFinite(item.change24h) && item.change24h >= -20 && item.change24h <= 100 &&
      (!Number.isFinite(item.change1h) || (item.change1h >= -10 && item.change1h <= 40)) &&
      (!Number.isFinite(item.change5m) || (item.change5m >= -8 && item.change5m <= 12)) &&
      Number(item.buys24h) >= Number(item.sells24h) * 0.55 &&
      Number(item.volumeLiquidityRatio) >= 0.01 && Number(item.volumeLiquidityRatio) <= 12
    );
    // If the strict momentum screen is empty, use a conservative fallback:
    // keep the same hard liquidity/volume floor, but tolerate balanced flow
    // and wider short-term movement. No synthetic prices or forced fills.
    const fallbackCandidates = strictCandidates.length ? [] : unheld.filter(item =>
      Number.isFinite(item.change24h) && item.change24h >= -30 && item.change24h <= 150 &&
      (!Number.isFinite(item.change1h) || (item.change1h >= -18 && item.change1h <= 60)) &&
      (!Number.isFinite(item.change5m) || (item.change5m >= -14 && item.change5m <= 18)) &&
      Number(item.buys24h) >= Number(item.sells24h) * 0.25 &&
      Number(item.volumeLiquidityRatio) >= 0.002 && Number(item.volumeLiquidityRatio) <= 24
    );
    // A wider activity tier prevents the engine from sitting idle merely
    // because short-window momentum is neutral. Hard market-data floors,
    // fresh verified prices, and a minimum buy-flow check still apply.
    const wideCandidates = strictCandidates.length || fallbackCandidates.length ? [] : unheld.filter(item =>
      Number.isFinite(item.change24h) && item.change24h >= -40 && item.change24h <= 180 &&
      (!Number.isFinite(item.change1h) || (item.change1h >= -25 && item.change1h <= 75)) &&
      (!Number.isFinite(item.change5m) || (item.change5m >= -20 && item.change5m <= 25)) &&
      Number(item.buys24h) >= Number(item.sells24h) * 0.15 &&
      Number(item.volumeLiquidityRatio) >= 0.001 && Number(item.volumeLiquidityRatio) <= 30
    );
    // Broad PAPER activity tier: tolerate stronger market swings so the
    // simulator can keep evaluating genuinely liquid assets during quiet or
    // volatile sessions. Verified prices, base liquidity/volume floors, and
    // minimum real buy flow remain mandatory; this does not create fake fills.
    const activityCandidates = strictCandidates.length || fallbackCandidates.length || wideCandidates.length
      ? [] : unheld.filter(item =>
        Number.isFinite(item.change24h) && item.change24h >= -80 && item.change24h <= 300 &&
        (!Number.isFinite(item.change1h) || (item.change1h >= -75 && item.change1h <= 150)) &&
        (!Number.isFinite(item.change5m) || (item.change5m >= -50 && item.change5m <= 50)) &&
        Number(item.buys24h) >= Math.max(1, Number(item.sells24h) * 0.05) &&
        Number(item.volumeLiquidityRatio) >= 0.0005 && Number(item.volumeLiquidityRatio) <= 75
      );
    // Guarded high-volatility lane: a very large 24h move is not an automatic
    // rejection when current momentum has stabilized. Require BOTH short
    // windows to be present and bounded, meaningful real buy flow, and a
    // non-extreme turnover ratio. Reject implausible 24h outliers above 100k%.
    const spikeGuardCandidates = strictCandidates.length || fallbackCandidates.length ||
      wideCandidates.length || activityCandidates.length ? [] : unheld.filter(item =>
        Number.isFinite(item.change24h) && item.change24h > 300 && item.change24h <= 100000 &&
        Number.isFinite(item.change1h) && item.change1h >= -5 && item.change1h <= 25 &&
        Number.isFinite(item.change5m) && item.change5m >= -3 && item.change5m <= 8 &&
        Number(item.buys24h) >= Math.max(2, Number(item.sells24h) * 0.75) &&
        Number.isFinite(item.volumeLiquidityRatio) &&
        item.volumeLiquidityRatio >= 0.01 && item.volumeLiquidityRatio <= 8
      );
    // A separate fast-volatility lane handles unusually active sessions without
    // accepting unlimited pumps: cap the daily move, require stronger buy flow,
    // and keep the existing verified liquidity/volume/price floors intact.
    const fastVolatilityCandidates = strictCandidates.length || fallbackCandidates.length ||
      wideCandidates.length || activityCandidates.length || spikeGuardCandidates.length ? [] : unheld.filter(item =>
        Number.isFinite(item.change24h) && item.change24h >= -80 && item.change24h <= 600 &&
        Number.isFinite(item.change1h) && item.change1h >= -50 && item.change1h <= 300 &&
        Number.isFinite(item.change5m) && item.change5m >= -25 && item.change5m <= 100 &&
        Number(item.buys24h) >= Math.max(3, Number(item.sells24h) * 0.5) &&
        Number.isFinite(item.volumeLiquidityRatio) &&
        item.volumeLiquidityRatio >= 0.005 && item.volumeLiquidityRatio <= 12
      );
    const selectedTier = strictCandidates.length ? 'STRICT' :
      fallbackCandidates.length ? 'FALLBACK' : wideCandidates.length ? 'WIDE' :
      activityCandidates.length ? 'ACTIVITY' : spikeGuardCandidates.length ? 'SPIKE_GUARD' :
      fastVolatilityCandidates.length ? 'FAST_VOLATILITY_GUARD' : 'NONE';
    const candidates = (strictCandidates.length ? strictCandidates :
      fallbackCandidates.length ? fallbackCandidates : wideCandidates.length ? wideCandidates :
      activityCandidates.length ? activityCandidates : spikeGuardCandidates.length ? spikeGuardCandidates :
      fastVolatilityCandidates)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20);
    if (!candidates.length) {
      const activityRejects = unheld.reduce((counts, item) => {
        const change24h = Number(item.change24h);
        const change1h = Number(item.change1h);
        const change5m = Number(item.change5m);
        const buys = Number(item.buys24h);
        const sells = Number(item.sells24h);
        const ratio = Number(item.volumeLiquidityRatio);
        if (!Number.isFinite(change24h) || change24h < -80 || change24h > 300) counts.change24h++;
        else if (Number.isFinite(change1h) && (change1h < -75 || change1h > 150)) counts.change1h++;
        else if (Number.isFinite(change5m) && (change5m < -50 || change5m > 50)) counts.change5m++;
        else if (!(buys >= Math.max(1, sells * 0.05))) counts.buyFlow++;
        else if (!(Number.isFinite(ratio) && ratio >= 0.0005 && ratio <= 75)) counts.turnover++;
        else counts.other++;
        return counts;
      }, { change24h: 0, change1h: 0, change5m: 0, buyFlow: 0, turnover: 0, other: 0 });
      const rejectionSamples = {
        change24h: unheld.filter(item => !Number.isFinite(Number(item.change24h)) || Number(item.change24h) < -80 || Number(item.change24h) > 300)
          .slice(0, 3).map(item => Number.isFinite(Number(item.change24h)) ? Number(item.change24h).toFixed(1) : 'NA'),
        change1h: unheld.filter(item => Number.isFinite(Number(item.change24h)) && Number(item.change24h) >= -80 && Number(item.change24h) <= 300 &&
          Number.isFinite(Number(item.change1h)) && (Number(item.change1h) < -75 || Number(item.change1h) > 150))
          .slice(0, 3).map(item => Number(item.change1h).toFixed(1)),
        change5m: unheld.filter(item => Number.isFinite(Number(item.change24h)) && Number(item.change24h) >= -80 && Number(item.change24h) <= 300 &&
          (!Number.isFinite(Number(item.change1h)) || (Number(item.change1h) >= -75 && Number(item.change1h) <= 150)) &&
          Number.isFinite(Number(item.change5m)) && (Number(item.change5m) < -50 || Number(item.change5m) > 50))
          .slice(0, 3).map(item => Number(item.change5m).toFixed(1))
      };
      // Rejected assets are skipped immediately. Keep the detailed rejection
      // counters in server diagnostics, while the dashboard shows an active
      // search state instead of a misleading HOLD/STOP-style status.
      engine.lastDiagnostic = 'NO_QUALIFIED_CANDIDATE:network=' + session.network +
        ',scanned=' + unheld.length + ',strict=' + strictCandidates.length +
        ',fallback=' + fallbackCandidates.length + ',wide=' + wideCandidates.length +
        ',activity=' + activityCandidates.length + ',tier=' + selectedTier +
        ',reject24h=' + activityRejects.change24h + ',reject1h=' + activityRejects.change1h +
        ',reject5m=' + activityRejects.change5m + ',rejectBuy=' + activityRejects.buyFlow +
        ',rejectTurnover=' + activityRejects.turnover + ',other=' + activityRejects.other +
        ',samples24h=' + rejectionSamples.change24h.join('/') +
        ',samples1h=' + rejectionSamples.change1h.join('/') +
        ',samples5m=' + rejectionSamples.change5m.join('/');
      engine.lastAction = 'SEARCHING_NEXT_BATCH:network=' + session.network +
        ',skipped=' + unheld.length + ',nextScanInMs=5000';
      engine.lastDecisionAt = new Date().toISOString();
      return;
    }
    let entryCandidates = candidates;
    if (process.env.QX_PAPER_AI_FILTER_ENABLED === 'true') {
      const ai = await runInternalAiAnalysis({ ...scan, results: candidates }, session.network);
      engine.lastAiDecision = ai.decision;
      engine.lastAiConfidence = ai.confidence;
      engine.lastAiRiskLevel = ai.riskLevel;
      engine.lastAiReason = ai.reason;
      engine.lastAiAt = ai.generatedAt;
      entryCandidates = selectAiApprovedPaperCandidates(candidates, ai, 75);
      if (!entryCandidates.length) {
        engine.lastAction = ai.decision === 'BUY' ? 'AI_HOLD_CANDIDATE_STALE_OR_UNQUALIFIED' :
          'AI_HOLD:' + String(ai.riskLevel || 'HIGH') + ':' + String(ai.confidence || 0);
        engine.lastDecisionAt = new Date().toISOString();
        return;
      }
      engine.lastAction = 'AI_APPROVED_PAPER_ENTRY';
    }
    if (selectedTier === 'STRICT') engine.lastAction = 'STRICT_MARKET_FILTER_ACTIVE:candidates=' + strictCandidates.length;
    if (selectedTier === 'FALLBACK') engine.lastAction = 'FALLBACK_MARKET_FILTER_ACTIVE:candidates=' + fallbackCandidates.length;
    if (selectedTier === 'WIDE') engine.lastAction = 'WIDE_MARKET_FILTER_ACTIVE:candidates=' + wideCandidates.length;
    if (selectedTier === 'ACTIVITY') engine.lastAction = 'ACTIVITY_MARKET_FILTER_ACTIVE:candidates=' + activityCandidates.length;
    if (selectedTier === 'SPIKE_GUARD') engine.lastAction = 'SPIKE_GUARD_FILTER_ACTIVE:candidates=' + spikeGuardCandidates.length;
    if (selectedTier === 'FAST_VOLATILITY_GUARD') engine.lastAction = 'FAST_VOLATILITY_GUARD_ACTIVE:candidates=' + fastVolatilityCandidates.length;
    // Open several independent positions in one engine cycle. Existing positions
    // remain open; every buy is separately checked against current cash/equity
    // and the hard 10% per-order cap.
    // The scanner already fetched and validated each pair's live provider price,
    // liquidity and activity. Reuse that timestamped quote for entries instead
    // of requesting the same token again from Jupiter/DexScreener/GeckoTerminal.
    // This avoids duplicate provider traffic and rate-limit failures per cycle.
    const quotedCandidates = entryCandidates.map(candidate => {
      const priceUsd = Number(candidate.priceUsd);
      const liquidityUsd = Number(candidate.liquidityUsd);
      const observedAt = Date.parse(candidate.observedAt || scan.scannedAt || '');
      const quoteAgeMs = Date.now() - observedAt;
      if (!Number.isFinite(priceUsd) || priceUsd <= 0 ||
          !Number.isFinite(liquidityUsd) || liquidityUsd < MARKET_SCAN_CONFIG.minLiquidityUsd ||
          !Number.isFinite(observedAt) || quoteAgeMs < -30000 || quoteAgeMs > 60000) {
        return { candidate, quote: null, error: 'STALE_OR_INVALID_SCAN_QUOTE' };
      }
      return {
        candidate,
        quote: {
          asset: candidate.tokenAddress,
          network: session.network,
          priceUsd,
          liquidityUsd,
          pairAddress: candidate.pairAddress || null,
          dexId: candidate.dex || null,
          source: 'MARKET_SCAN:' + String(scan.source || 'verified-provider-snapshot'),
          fetchedAt: new Date(observedAt).toISOString()
        },
        error: null
      };
    });
    // Commit all eligible buys in one versioned ledger write instead of one
    // Supabase read/write round-trip per token. This removes the main throughput bottleneck.
    let opened = 0;
    let skipped = 0;
    let lastEntryError = null;
    const batchResult = await updatePaperAccount(req, state => {
      opened = 0; skipped = 0; lastEntryError = null;
      for (const item of quotedCandidates) {
        const candidate = item.candidate;
        const quote = item.quote;
        if (!quote) { skipped++; lastEntryError = item.error || 'PAPER_QUOTE_UNAVAILABLE'; continue; }
        if (engine.stopped || state.botEnabled !== true || state.status !== 'active') break;
        if (state.positions && state.positions[candidate.tokenAddress]) { skipped++; continue; }
        if (Object.keys(state.positions || {}).length >= state.maxOpenPositions) break;
        const notionalUsd = Math.min(state.maxTradeUsd, state.cashUsd * 0.10, state.cashUsd / 1.01, paperTrading.equity(state) * 0.10);
        if (!(notionalUsd >= 0.01)) break;
        try {
          const order = paperTrading.placeOrder(state, {
            asset: candidate.tokenAddress, side: 'buy', referencePriceUsd: quote.priceUsd,
            notionalUsd, slippageBps: 50, idempotencyKey: 'qx-paper-auto-buy-' + crypto.randomUUID()
          });
          if (order && !order.skipped) {
            opened++;
            engine.lastOrderId = order && order.order && order.order.id;
          } else { skipped++; }
        } catch (orderError) {
          skipped++;
          lastEntryError = String(orderError && (orderError.code || orderError.message) || 'PAPER_ORDER_FAILED').slice(0, 120);
        }
      }
      return { value: { opened, skipped, lastEntryError } };
    });
    opened = Number(batchResult && batchResult.opened || opened);
    if (lastEntryError) engine.lastError = lastEntryError;
    engine.lastAction = opened ? 'MULTI_BUY_FILLED_PAPER:' + opened :
      (skipped ? 'CANDIDATES_SKIPPED:' + skipped : (engine.lastAction || 'HOLD_NO_QUALIFIED_MARKET'));
    engine.lastDecisionAt = new Date().toISOString();
  } catch (error) {
    cycleFailed = true;
    engine.consecutiveFailures = Number(engine.consecutiveFailures || 0) + 1;
    const retryMs = Math.min(30000, 1500 * (2 ** Math.min(5, engine.consecutiveFailures - 1)));
    engine.nextRetryAt = Date.now() + retryMs;
    engine.lastError = String(error && error.code || error && error.message || 'PAPER_AUTO_CYCLE_FAILED').slice(0, 120);
    engine.lastAction = 'RETRYING_AFTER_ERROR';
    // A transient provider/database failure must not stop the user's engine.
    // The normal timer remains armed and retries on the next cycle.
    engine.running = Boolean(engine.leaseHeld) && !engine.stopped;
    const now = Date.now();
    if (engine.lastLoggedError !== engine.lastError || now - Number(engine.lastErrorLoggedAt || 0) >= 30000) {
      console.error('QX paper auto cycle failed:', engine.lastError);
      engine.lastLoggedError = engine.lastError;
      engine.lastErrorLoggedAt = now;
    }
  } finally {
    if (!cycleFailed && !engine.stopped) {
      engine.consecutiveFailures = 0;
      engine.nextRetryAt = 0;
      engine.lastSuccessAt = new Date().toISOString();
      engine.lastError = null;
    }
    engine.inFlight = false;
  }
}
function startPaperAutoEngine(session) {
  const key = paperEngineKey(session);
  const existing = paperAutoEngines.get(key);
  if (existing && !existing.stopped && existing.session && existing.session.expiresAt > Date.now()) return existing;
  if (existing && existing.timer) clearInterval(existing.timer);
  if (existing) paperAutoEngines.delete(key);
  // A user explicitly starting the bot grants the paper engine a durable run lease.
  // Dashboard login tokens still expire after 12 hours, but that must not silently
  // terminate an already-started background simulation. Explicit STOP flips botEnabled.
  const engineSession = { ...session, expiresAt: Number.MAX_SAFE_INTEGER };
  const engine = { session: engineSession, ownerId: crypto.randomUUID(),
    leaseHeld: false, running: true, stopped: false, inFlight: false, timer: null,
    startedAt: new Date().toISOString(), lastAction: 'ACQUIRING_ENGINE_LEASE', lastError: null,
    consecutiveFailures: 0, nextRetryAt: 0, lastSuccessAt: null };
  paperAutoEngines.set(key, engine);
  runPaperAutoCycle(engineSession, engine).catch(error => {
    engine.lastError = String(error && error.message || 'PAPER_AUTO_START_FAILED').slice(0, 120);
  });
  engine.timer = setInterval(() => {
    runPaperAutoCycle(engineSession, engine).catch(error => {
      engine.lastError = String(error && error.message || 'PAPER_AUTO_CYCLE_FAILED').slice(0, 120);
    });
  }, PAPER_AUTO_INTERVAL_MS);
  if (engine.timer.unref) engine.timer.unref();
  return engine;
}
async function restorePaperAutoEngines() {
  // The paper run intent is persisted in Supabase. Rehydrate it after a Render
  // restart/deploy so an explicitly started demo bot does not silently vanish.
  try {
    const enabledAccounts = await supabaseRpc('qx_paper_enabled_accounts', {});
    const rows = Array.isArray(enabledAccounts) ? enabledAccounts : [];
    let restored = 0;
    for (const row of rows) {
      if (!row || !['solana', 'bsc'].includes(row.network) ||
          typeof row.wallet !== 'string' || row.wallet.length < 20 || row.wallet.length > 64) continue;
      startPaperAutoEngine({
        network: row.network,
        address: row.wallet,
        expiresAt: Number.MAX_SAFE_INTEGER
      });
      restored++;
    }
    console.log(`QX restored ${restored} persistent PAPER engine(s).`);
  } catch (error) {
    console.error('QX paper engine recovery failed; retrying in 15 seconds:', error.message);
    // A temporary database/network outage during startup must not permanently
    // lose a previously enabled paper run. Retry recovery until storage returns.
    const retry = setTimeout(() => restorePaperAutoEngines(), 15000);
    if (retry.unref) retry.unref();
  }
}
function stopPaperAutoEngine(session) {
  const key = paperEngineKey(session);
  const engine = paperAutoEngines.get(key);
  if (engine) {
    engine.stopped = true;
    engine.running = false;
    if (engine.timer) clearInterval(engine.timer);
    paperAutoEngines.delete(key);
    if (engine.leaseHeld) {
      supabaseRpc('qx_paper_engine_release', {
        p_network: session.network, p_wallet: session.address, p_owner_id: engine.ownerId
      }).catch(error => console.warn('Paper engine lease release failed:', String(error.message || error).slice(0, 100)));
    }
  }
}
app.get('/api/paper/engine/status', requireWalletSession, (req, res) => {
  const engine = paperAutoEngines.get(paperEngineKey(req.walletSession));
  return res.json({ ...paperEngineStatus(req.walletSession),
    startedAt: engine && engine.startedAt || null,
    lastAction: engine && engine.lastAction || null,
    lastError: engine && engine.lastError || null,
    lastDecisionAt: engine && engine.lastDecisionAt || null
  });
});
app.post('/api/paper/start', requireWalletSession, async (req, res) => {
  try {
    const state = await updatePaperAccount(req, account => {
      account.maxOpenPositions = 500;
      account.botEnabled = true;
      account.takeProfitPct = Math.min(Number(account.takeProfitPct) || 3.5, 3.5);
      return paperTrading.resumeAccount(account);
    });
    const engine = startPaperAutoEngine(req.walletSession);
    return res.json({ ok: true, ...state, engine: paperEngineStatus(req.walletSession),
      message: 'Autonomous paper engine started. Only simulated orders are permitted.' });
  } catch (error) {
    console.error('Paper auto start failed:', error.message);
    return res.status(503).json({ error: 'PAPER_AUTO_START_UNAVAILABLE',
      message: 'Paper engine could not start safely. No real transaction was attempted.' });
  }
});

app.get('/api/paper/account', requireWalletSession, async (req, res) => {
  try {
    if (req.query.view === 'dashboard') {
      // One coherent account snapshot: cash, marked positions, equity, P/L and
      // trade count come from the same persisted ledger version. This is read-only
      // with respect to bot state; it never starts or stops the engine.
      const account = await getPaperDashboardSnapshot(req);
      return res.json({ ...account, engine: paperEngineStatus(req.walletSession) });
    }
    const account = await refreshPaperAccountMarks(req);
    const loaded = await loadPaperAccount(req);
    return res.json({ ...account, totalTradeCount: Array.isArray(loaded.state.orders) ? loaded.state.orders.length : 0 });
  } catch (error) {
    console.error('Paper account load failed:', error.message);
    return res.status(503).json({ error: 'PAPER_LEDGER_UNAVAILABLE', message: 'Paper trading database is not ready. No real trade was attempted.' });
  }
});
app.post('/api/paper/account', requireWalletSession, async (req, res) => {
  try {
    const loaded = await loadPaperAccount(req);
    return res.status(200).json({ ...paperTrading.snapshot(loaded.state), version: loaded.version, created: loaded.version === 1 });
  } catch (error) {
    if (error.code) return res.status(400).json({ error: error.code, message: error.message });
    console.error('Paper account creation failed:', error.message);
    return res.status(503).json({ error: 'PAPER_LEDGER_UNAVAILABLE' });
  }
});
app.get('/api/paper/quote/:asset', requireWalletSession, async (req, res) => {
  try {
    const quote = await fetchPaperQuote(req.walletSession.network, req.params.asset);
    return res.json({ ...quote, mode: 'PAPER', execution: 'SIMULATED_ONLY' });
  } catch (error) {
    const known = new Set(['INVALID_ASSET','NO_LIQUID_MARKET']);
    return res.status(known.has(error.code) ? 422 : 503).json({
      error: known.has(error.code) ? error.code : 'PAPER_QUOTE_UNAVAILABLE',
      message: 'No sufficiently liquid verified market quote is available. No order was placed.'
    });
  }
});
app.post('/api/paper/order', requireWalletSession, async (req, res) => {
  try {
    const body = req.body || {};
    const quote = await fetchPaperQuote(req.walletSession.network, body.asset);
    const result = await updatePaperAccount(req, state => paperTrading.placeOrder(state, {
      asset: body.asset, side: body.side, notionalUsd: body.notionalUsd,
      slippageBps: body.slippageBps, idempotencyKey: body.idempotencyKey,
      referencePriceUsd: quote.priceUsd
    }));
    return res.status(result.created ? 201 : 200).json({
      ok: true, mode: 'PAPER', quote, ...result,
      realTradingEnabled: false, signed: false, broadcast: false, fundsMoved: false
    });
  } catch (error) {
    const known = new Set([
      'INVALID_ASSET','INVALID_ORDER','INVALID_IDEMPOTENCY_KEY','INVALID_SIDE',
      'INVALID_NOTIONALUSD','INVALID_SLIPPAGE','SLIPPAGE_LIMIT_EXCEEDED',
      'TRADE_LIMIT_EXCEEDED','DAILY_LOSS_LIMIT_REACHED','MAX_OPEN_POSITIONS_REACHED',
      'INSUFFICIENT_VIRTUAL_CASH','NO_PAPER_POSITION','SELL_EXCEEDS_POSITION',
      'PAPER_ACCOUNT_STOPPED','PAPER_ACCOUNT_REQUIRED'
    ]);
    if (known.has(error.code)) return res.status(400).json({ error: error.code, message: error.message });
    console.error('Paper order failed:', error.message);
    return res.status(503).json({ error: 'PAPER_ORDER_UNAVAILABLE', message: 'Paper order could not be safely recorded. No real transaction was attempted.' });
  }
});
app.get('/api/paper/orders', requireWalletSession, async (req, res) => {
  try {
    const loaded = await loadPaperAccount(req);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    return res.json({ mode: 'PAPER', totalTradeCount: Array.isArray(loaded.state.orders) ? loaded.state.orders.length : 0, version: loaded.version, orders: paperTrading.listOrders(loaded.state, limit) });
  } catch (error) {
    if (error.code) return res.status(400).json({ error: error.code, message: error.message });
    return res.status(503).json({ error: 'PAPER_LEDGER_UNAVAILABLE' });
  }
});
app.post('/api/paper/stop', requireWalletSession, async (req, res) => {
  // Stop the local timer immediately; never wait for the ledger write to halt new cycles.
  stopPaperAutoEngine(req.walletSession);
  try {
    const state = await updatePaperAccount(req, account => {
      account.botEnabled = false;
      return paperTrading.stopAccount(account);
    }, { maxAttempts: 25, retryDelayMs: 20 });
    return res.json({ ok: true, ...state, engine: paperEngineStatus(req.walletSession),
      message: 'Paper trading stopped. No new simulated orders are allowed.' });
  } catch (error) {
    console.error('Paper stop persistence failed:', error.message);
    return res.status(503).json({ error: 'PAPER_STOP_UNAVAILABLE',
      message: 'The engine was halted immediately, but the stop state could not be confirmed in storage. Retry once the service reconnects.' });
  }
});
app.post('/api/paper/resume', requireWalletSession, async (req, res) => {
  try {
    const state = await updatePaperAccount(req, account => {
      account.botEnabled = true;
      return paperTrading.resumeAccount(account);
    });
    startPaperAutoEngine(req.walletSession);
    return res.json({ ok: true, ...state, engine: paperEngineStatus(req.walletSession), message: 'Autonomous paper engine resumed. Simulated orders only.' });
  } catch (error) {
    return res.status(503).json({ error: 'PAPER_RESUME_UNAVAILABLE' });
  }
});

// Returns an unsigned Jupiter Swap V2 build. The fee token account is checked
// on-chain for mint + owner + initialization before requesting the build.

// Wallet-approved Jupiter Meta-Aggregator flow. The server only creates an
// unsigned order and forwards a wallet-signed, message-identical transaction.
// Private keys never leave the wallet; each execution requires an explicit
// wallet transaction-signing prompt.
const SOLANA_ORDER_TTL_MS = 90_000;
function verifySolanaOrderSignature(signedBytes, originalBytes, walletAddress) {
  const signed = VersionedTransaction.deserialize(signedBytes);
  const original = VersionedTransaction.deserialize(originalBytes);
  const signedMessage = Buffer.from(signed.message.serialize());
  const originalMessage = Buffer.from(original.message.serialize());
  if (!signedMessage.equals(originalMessage)) throw new Error('SIGNED_TRANSACTION_MESSAGE_MISMATCH');
  const required = signed.message.header.numRequiredSignatures;
  const signerKeys = signed.message.staticAccountKeys.slice(0, required);
  const signerIndex = signerKeys.findIndex(key => key.toBase58() === walletAddress);
  if (signerIndex < 0) throw new Error('CONNECTED_WALLET_NOT_A_REQUIRED_SIGNER');
  const signature = signed.signatures[signerIndex];
  if (!signature || signature.length !== 64 || signature.every(byte => byte === 0)) {
    throw new Error('WALLET_TRANSACTION_SIGNATURE_MISSING');
  }
  const publicKeyBytes = decodeBase58(walletAddress);
  if (publicKeyBytes.length !== 32) throw new Error('INVALID_SOLANA_ADDRESS_BYTES');
  const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([derPrefix, publicKeyBytes]), format: 'der', type: 'spki'
  });
  if (!crypto.verify(null, signedMessage, publicKey, Buffer.from(signature))) {
    throw new Error('WALLET_TRANSACTION_SIGNATURE_INVALID');
  }
  return signed;
}
app.post('/api/solana/order', requireWalletSession, (_req, res) => {
  return res.status(410).json({
    error: 'SOLANA_LEGACY_ORDER_FLOW_DISABLED',
    message: 'Use the fee-aware /api/solana/build and /api/solana/submit flow.'
  });
});
app.post('/api/solana/execute', requireWalletSession, (_req, res) => {
  return res.status(410).json({
    error: 'SOLANA_LEGACY_ORDER_FLOW_DISABLED',
    message: 'Jupiter /order transactions are not accepted because they cannot prove the full QX 0.50% settlement.'
  });
});

app.post('/api/solana/submit', requireWalletSession, async (req, res) => {
  if (!MANUAL_SOLANA_SWAP_ENABLED) return res.status(503).json({ error: 'LIVE_TRADING_NOT_ENABLED' });
  if (!req.walletSession || req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const { requestId, signedTransaction } = req.body || {};
  if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 200) {
    return res.status(400).json({ error: 'INVALID_ORDER_ID' });
  }
  if (typeof signedTransaction !== 'string' || signedTransaction.length > 250_000 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(signedTransaction)) {
    return res.status(400).json({ error: 'INVALID_SIGNED_TRANSACTION' });
  }
  const signedBytes = Buffer.from(signedTransaction, 'base64');
  if (!signedBytes.length ||
      signedBytes.toString('base64').replace(/=+$/, '') !== signedTransaction.replace(/=+$/, '')) {
    return res.status(400).json({ error: 'INVALID_SIGNED_TRANSACTION' });
  }

  let pending;
  try {
    const stored = await supabaseRpc('qx_solana_wallet_order_get', {
      p_request_id: requestId,
      p_wallet: req.walletSession.address
    });
    pending = Array.isArray(stored) ? stored[0] : stored;
  } catch (error) {
    console.error('Solana submit order lookup failed:', error.message);
    return res.status(503).json({ error: 'SOLANA_ORDER_STORE_UNAVAILABLE' });
  }
  if (!pending || pending.wallet !== req.walletSession.address ||
      typeof pending.originalTransaction !== 'string') {
    return res.status(410).json({ error: 'SOLANA_ORDER_EXPIRED_OR_UNKNOWN' });
  }
  if (pending.feeBps !== 50 || pending.feeMint !== SystemProgram.programId.toBase58() ||
      pending.feeAccount !== OWNER_FEE_WALLETS.solana ||
      !validUnsignedAmount(pending.feeBaseAmount) ||
      !validSolanaAddress(OWNER_FEE_WALLETS.solana) ||
      pending.wallet === pending.feeAccount) {
    return res.status(422).json({ error: 'SOLANA_ORDER_FEE_METADATA_INVALID' });
  }

  let signed;
  try {
    signed = verifySolanaOrderSignature(
      signedBytes,
      Buffer.from(pending.originalTransaction, 'base64'),
      req.walletSession.address
    );
    calculateNativeSolFeeLamports(pending.feeBaseAmount, pending.feeBps);
  } catch (error) {
    return res.status(422).json({
      error: error.code || error.message || 'SIGNED_TRANSACTION_VALIDATION_FAILED'
    });
  }

  const signedTxHash = crypto.createHash('sha256').update(signedBytes).digest('hex');
  const txSignature = signed.signatures && signed.signatures[0]
    ? encodeBase58(signed.signatures[0]) : '';
  if (!txSignature || txSignature.length < 80 || txSignature.length > 100) {
    return res.status(422).json({ error: 'TRANSACTION_SIGNATURE_UNAVAILABLE' });
  }

  // Atomically claim before broadcasting. No ambiguous outcome is retried.
  let claim;
  try {
    const claimed = await supabaseRpc('qx_solana_wallet_order_claim', {
      p_request_id: requestId,
      p_wallet: req.walletSession.address,
      p_signed_tx_hash: signedTxHash,
      p_signature: txSignature
    });
    claim = Array.isArray(claimed) ? claimed[0] : claimed;
  } catch (error) {
    console.error('Solana submit claim failed:', error.message);
    return res.status(503).json({ error: 'SOLANA_ORDER_STORE_UNAVAILABLE' });
  }
  if (!claim || claim.claimed !== true) {
    const state = claim && claim.state || 'unknown';
    return res.status(state === 'not_found' ? 410 : 409).json({
      error: 'SOLANA_ORDER_NOT_EXECUTABLE',
      state,
      signature: claim && claim.signature || null,
      message: 'This order is already consumed or in progress. Never submit it again automatically.'
    });
  }

  let finalState = 'unknown';
  let httpStatus = 502;
  let result = { signature: txSignature, feeBps: 50, feeSettled: false };
  try {
    const connection = new Connection(SOLANA_RPC_URL, 'confirmed');
    const sentSignature = await connection.sendRawTransaction(signedBytes, {
      skipPreflight: false,
      maxRetries: 0,
      preflightCommitment: 'confirmed'
    });
    if (sentSignature !== txSignature) throw new Error('RPC_SUBMISSION_SIGNATURE_MISMATCH');

    const confirmation = await waitForFinalizedTransaction({
      connection,
      signature: txSignature,
      timeoutMs: 45_000,
      pollIntervalMs: 1_000
    });
    if (confirmation.state === 'unknown') {
      result = { ...result, reason: confirmation.reason };
    } else if (confirmation.state === 'failed') {
      finalState = 'failed';
      httpStatus = 422;
      result = { ...result, reason: 'SOLANA_TRANSACTION_FAILED', chainError: confirmation.error };
    } else {
      const transaction = confirmation.transaction;
      if (!transaction.meta || transaction.meta.err !== null) {
        finalState = 'failed';
        httpStatus = 422;
        result = { ...result, transactionFinalized: true, reason: 'SOLANA_TRANSACTION_FAILED' };
      } else {
        try {
          const feeAmountLamports = calculateNativeSolFeeLamports(pending.feeBaseAmount, pending.feeBps);
          const settlement = verifyNativeSolFeeSettlement({
            transaction,
            feeWallet: pending.feeAccount,
            feePayer: pending.wallet,
            baseAmountLamports: pending.feeBaseAmount,
            feeAmountLamports,
            feeBps: pending.feeBps,
            finalized: true
          });
          finalState = 'succeeded';
          httpStatus = 200;
          result = {
            signature: txSignature,
            transactionFinalized: true,
            feeSettled: true,
            feeSettlement: settlement
          };
        } catch (feeError) {
          finalState = 'failed';
          httpStatus = 422;
          result = {
            signature: txSignature,
            transactionFinalized: true,
            feeSettled: false,
            reason: feeError.code || feeError.message || 'QX_FEE_SETTLEMENT_FAILED'
          };
        }
      }
    }
  } catch (error) {
    // RPC/send errors are ambiguous; save unknown and never auto-broadcast again.
    result = {
      signature: txSignature,
      feeBps: 50,
      feeSettled: false,
      reason: 'SOLANA_SUBMISSION_OR_CONFIRMATION_UNAVAILABLE'
    };
    console.error('Solana signed transaction outcome is ambiguous:', error.code || error.message);
  }

  try {
    await supabaseRpc('qx_solana_wallet_order_finish', {
      p_request_id: requestId,
      p_wallet: req.walletSession.address,
      p_signed_tx_hash: signedTxHash,
      p_state: finalState,
      p_result: result
    });
  } catch (error) {
    console.error('Solana finalized result persistence failed:', error.message);
    return res.status(502).json({
      error: 'SOLANA_EXECUTION_STATUS_UNKNOWN',
      state: 'unknown',
      signature: txSignature,
      message: 'The transaction may have been submitted. Reconcile this signature on-chain; do not retry.'
    });
  }

  return res.status(httpStatus).json({
    ...result,
    state: finalState,
    executionMode: 'wallet-approved-manual',
    message: finalState === 'succeeded'
      ? 'The swap finalized and QX received the verified 0.50% fee.'
      : finalState === 'failed'
        ? 'The transaction finalized, but the swap failed or QX fee settlement did not verify. Check its signature; do not retry automatically.'
        : 'Execution status is unknown. Reconcile the saved signature on-chain; do not retry.'
  });
});

app.get('/api/solana/order/:requestId/status', requireWalletSession, async (req, res) => {
  if (req.walletSession.network !== 'solana') {
    return res.status(403).json({ error: 'SOLANA_WALLET_SESSION_REQUIRED' });
  }
  const requestId = req.params.requestId;
  if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 200) {
    return res.status(400).json({ error: 'INVALID_ORDER_ID' });
  }
  try {
    const stored = await supabaseRpc('qx_solana_wallet_order_status', {
      p_request_id: requestId,
      p_wallet: req.walletSession.address
    });
    const status = Array.isArray(stored) ? stored[0] : stored;
    if (!status) return res.status(404).json({ error: 'SOLANA_ORDER_NOT_FOUND' });
    return res.json(status);
  } catch (error) {
    console.error('Solana order status lookup failed:', error.message);
    return res.status(503).json({ error: 'SOLANA_ORDER_STORE_UNAVAILABLE' });
  }
});

app.post('/api/solana/build', requireWalletSession, async (req, res) => {
  if (!MANUAL_SOLANA_SWAP_ENABLED) {
    return res.status(503).json({
      error: 'LIVE_TRADING_NOT_ENABLED',
      message: 'Solana execution remains locked until finalized native SOL fee settlement and wallet execution checks pass.'
    });
  }
  const { inputMint, outputMint, amount, taker } = req.body || {};
  const slippageBps = req.body && req.body.slippageBps !== undefined
    ? Number(req.body.slippageBps) : 50;
  const solMint = 'So11111111111111111111111111111111111111112';
  if (!sessionOwnsNetworkWallet(req, 'solana', taker)) {
    return res.status(403).json({ error: 'WALLET_SESSION_ADDRESS_MISMATCH' });
  }
  if (!validSolanaAddress(inputMint) || !validSolanaAddress(outputMint) ||
      inputMint === outputMint || !validUnsignedAmount(amount) ||
      !Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 500 ||
      ![inputMint, outputMint].includes(solMint)) {
    return res.status(400).json({ error: 'INVALID_NATIVE_SOL_SWAP_PARAMETERS' });
  }
  if (!validSolanaAddress(OWNER_FEE_WALLETS.solana) ||
      OWNER_FEE_WALLETS.solana === taker) {
    return res.status(503).json({ error: 'QX_NATIVE_SOL_FEE_WALLET_NOT_CONFIGURED' });
  }
  if (!JUPITER_API_KEY) return res.status(503).json({ error: 'JUPITER_API_KEY_MISSING' });

  const isBuy = inputMint === solMint;
  try {
    // No ATA creation or SOL wrapping: every SPL token account needed by
    // the swap must already exist on the connected wallet before Jupiter is called.
    if (isBuy) await findExistingUserTokenAccount(taker, solMint);
    await findExistingUserTokenAccount(taker, isBuy ? outputMint : inputMint);

    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount,
      taker,
      slippageBps: String(slippageBps),
      wrapAndUnwrapSol: isBuy ? 'false' : 'true',
      transactionVersion: '0'
    });
    if (!isBuy) params.set('nativeDestinationAccount', taker);
    const upstream = await fetch('https://api.jup.ag/swap/v2/build?' + params.toString(), {
      headers: { 'x-api-key': JUPITER_API_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000)
    });
    const build = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return res.status(502).json({ error: 'JUPITER_BUILD_FAILED', upstreamStatus: upstream.status });
    if (build.inputMint !== inputMint || build.outputMint !== outputMint ||
        build.inAmount !== amount || !validUnsignedAmount(build.outAmount) ||
        !validUnsignedAmount(build.otherAmountThreshold) ||
        BigInt(build.otherAmountThreshold) > BigInt(build.outAmount)) {
      return res.status(502).json({ error: 'JUPITER_QUOTE_RESPONSE_INVALID' });
    }

    // Buy fee basis is exact SOL input. Sell fee basis is the guaranteed
    // minimum native-SOL output after slippage, never the optimistic quote.
    const feeBaseAmount = isBuy ? amount : build.otherAmountThreshold;
    const nativeFee = buildNativeSolFeeInstruction({
      taker,
      feeWallet: OWNER_FEE_WALLETS.solana,
      baseAmountLamports: feeBaseAmount,
      feeBps: PLATFORM_FEE_BPS
    });
    const connection = new Connection(SOLANA_RPC_URL, 'confirmed');
    const assembled = await assembleAndSimulateJupiterBuild({
      build,
      taker,
      connection,
      nativeFee,
      feePlacement: isBuy ? 'before_swap' : 'after_swap',
      maxComputeUnitPriceMicroLamports: SOLANA_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS
    });
    const requestId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + SOLANA_ORDER_TTL_MS);
    await supabaseRpc('qx_solana_wallet_order_create_fee', {
      p_request_id: requestId,
      p_wallet: taker,
      p_original_transaction: assembled.serializedTransaction,
      p_expires_at: expiresAt.toISOString(),
      p_fee_account: OWNER_FEE_WALLETS.solana,
      p_fee_mint: SystemProgram.programId.toBase58(),
      p_fee_base_amount: feeBaseAmount,
      p_fee_bps: PLATFORM_FEE_BPS
    });
    return res.json({
      requestId,
      transaction: assembled.serializedTransaction,
      feeType: 'native_sol',
      feeBps: PLATFORM_FEE_BPS,
      feeAmountLamports: nativeFee.feeLamports,
      feeBaseAmountLamports: feeBaseAmount,
      feeBasis: isBuy ? 'exact_sol_input' : 'minimum_sol_output_after_slippage',
      feeWallet: OWNER_FEE_WALLETS.solana,
      simulatedComputeUnits: assembled.simulatedComputeUnits,
      computeUnitLimit: assembled.computeUnitLimit,
      priorityFeeMicroLamports: assembled.priorityFeeMicroLamports,
      lastValidBlockHeight: assembled.lastValidBlockHeight,
      expiresAt: expiresAt.toISOString(),
      requiresWalletSignature: true
    });
  } catch (error) {
    console.error('Solana native-fee build failed:', error.code || error.message);
    const code = error.code || error.message;
    const clientErrors = new Set([
      'FEE_TOKEN_ACCOUNT_NOT_FOUND',
      'FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT',
      'FEE_TOKEN_ACCOUNT_DATA_INVALID',
      'FEE_TOKEN_ACCOUNT_RESPONSE_INVALID',
      'FEE_TOKEN_ACCOUNT_MINT_MISMATCH',
      'FEE_TOKEN_ACCOUNT_OWNER_MISMATCH',
      'FEE_TOKEN_ACCOUNT_FROZEN',
      'FEE_TOKEN_ACCOUNT_NOT_INITIALIZED',
      'NATIVE_SOL_FEE_INPUT_INVALID',
      'NATIVE_SOL_FEE_AMOUNT_INVALID',
      'NATIVE_SOL_FEE_SELF_TRANSFER',
      'JUPITER_BUILD_SIMULATION_FAILED',
      'JUPITER_BUILD_SIMULATION_UNITS_INVALID',
      'JUPITER_BUILD_SIMULATION_UNAVAILABLE',
      'JUPITER_BUILD_INSTRUCTIONS_MISSING',
      'JUPITER_BUILD_INSTRUCTION_INVALID',
      'JUPITER_BUILD_COMPUTE_BUDGET_INVALID',
      'JUPITER_BUILD_BLOCKHASH_INVALID',
      'JUPITER_BUILD_UNEXPECTED_SIGNERS',
      'JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED',
      'JUPITER_BUILD_NATIVE_FEE_INVALID'
    ]);
    return res.status(503).json({
      error: clientErrors.has(code) ? code : 'SOLANA_BUILD_UNAVAILABLE',
      message: code === 'FEE_TOKEN_ACCOUNT_NOT_FOUND'
        ? 'Your wallet has no existing wSOL account. No account was created; this SOL-input buy cannot proceed.'
        : undefined
    });
  }
});

app.get('/api/config/public', (_req, res) => {
  res.json({
    networks: {
      solana: { name: 'Solana Mainnet' },
      bsc: { name: 'BNB Smart Chain', chainId: 56 }
    },
    manualSolanaSwapEnabled: MANUAL_SOLANA_SWAP_ENABLED,
    solanaQxFeeSettlementReady: SOLANA_QX_FEE_SETTLEMENT_READY,
    solanaLiveExecutionBlockReason: SOLANA_QX_FEE_SETTLEMENT_READY ? null : 'QX_050_PERCENT_FEE_SETTLEMENT_NOT_VERIFIED',
    serverSideSigningEnabled: false,
    bscLiveTradingEnabled: false,
    solanaBuildEndpoint: '/api/solana/build',
    bscBuildEnabled: false,
    bscBuildEndpoint: '/api/bsc/build'
  });
});

app.get('/', (_req, res, next) => {
  res.sendFile(path.join(__dirname, 'index.html'), error => { if (error) next(error); });
});
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API_ROUTE_NOT_FOUND' });
  return res.status(404).send('Not found');
});
app.use((error, _req, res, _next) => {
  console.error('QX server error:', error.message);
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});

app.listen(PORT, () => {
  console.log(`QX AI TRADER API listening on port ${PORT}`);
  startLiveMarketFeed();
  startInternalEngine();
  // Restore only accounts whose owner previously pressed START BOT and whose
  // persisted botEnabled flag is still true. Explicit STOP always disables restore.
  restorePaperAutoEngines().catch(error => {
    console.error('QX paper engine startup recovery failed:', error.message);
  });
  console.log('Persistent PAPER engine recovery is enabled for explicitly started runs.'); 
  console.log('Live market feed is enabled; market snapshots are pushed to connected dashboards.');
  console.log('Internal market discovery is enabled; token details are not exposed to the UI.');
  console.log('Live swaps are disabled until secure wallet-signed execution and fee settlement are implemented and tested.');
  console.log('BNB live swaps are disabled.');
  console.log('Server-side signing, broadcasting, and live swaps are disabled.');
});