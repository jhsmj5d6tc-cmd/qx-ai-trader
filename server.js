'use strict';

// QX AI TRADER API
// Wallet connection + balance reads + verified unsigned Solana/BNB swap builds.
// Trading signer secrets, when configured, are read only from Render environment
// variables. This build exposes signer readiness only; it does not sign, broadcast,
// or transfer fees until delegated authorization and execution safeguards exist.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { verifyMessage, Wallet } = require('ethers');
const { Keypair } = require('@solana/web3.js');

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
  const notionalUsd = parsePositiveMoney(input.notionalUsd, 'notionalUsd');
  const riskProfile = input.riskProfile;
  if (!Object.prototype.hasOwnProperty.call(RISK_LIMITS, riskProfile)) {
    fail('INVALID_RISK_PROFILE', 'Risk profile must be low, medium, or high.');
  }
  const maxTradeUsd = Math.floor(budgetUsd * RISK_LIMITS[riskProfile] * 100) / 100;
  if (notionalUsd > maxTradeUsd) {
    fail('TRADE_EXCEEDS_RISK_CAP', `Trade exceeds the ${riskProfile} risk cap of ${maxTradeUsd.toFixed(2)} USD.`);
  }

  const dailyLossUsd = input.maxDailyLossUsd === undefined
    ? Math.round(budgetUsd * 0.03 * 100) / 100
    : parsePositiveMoney(input.maxDailyLossUsd, 'maxDailyLossUsd');
  if (dailyLossUsd > budgetUsd) {
    fail('DAILY_LOSS_EXCEEDS_BUDGET', 'Maximum daily loss cannot exceed the configured budget.');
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
    notionalUsd,
    riskProfile,
    maxTradeUsd,
    maxDailyLossUsd: dailyLossUsd,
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
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const QX_AI_MONTHLY_LIMIT_USD = 5;
// Reserve a conservative maximum per request before calling OpenAI. Actual
// usage is settled from the provider's token-usage report where available.
const QX_AI_RESERVATION_USD = 0.05;
const ZEROX_API_KEY = process.env.ZEROX_API_KEY || '';
// Optional delegated-trading signer secrets. These must be configured only in
// the Render environment; never place them in Supabase, GitHub, or the browser.
const QX_SOLANA_TRADING_SECRET_KEY = process.env.QX_SOLANA_TRADING_SECRET_KEY || '';
const QX_BSC_TRADING_PRIVATE_KEY = process.env.QX_BSC_TRADING_PRIVATE_KEY || '';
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

// Configure pre-created SPL token accounts owned by the Solana fee wallet.
// Example: SOLANA_FEE_ACCOUNTS='{"So11111111111111111111111111111111111111112":"<token-account>"}'
// Each account is verified against the RPC on every build. Never put secrets here.
let SOLANA_FEE_ACCOUNTS = {};
try {
  const parsed = JSON.parse(process.env.SOLANA_FEE_ACCOUNTS || '{}');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) SOLANA_FEE_ACCOUNTS = parsed;
} catch (_) {
  console.error('Invalid SOLANA_FEE_ACCOUNTS JSON. Solana fee builds will fail closed.');
}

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
const tradingAuthorizationChallenges = new Map();
const TRADING_AUTH_CHALLENGE_TTL_MS = 5 * 60 * 1000;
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
  for (const [key, item] of tradingAuthorizationChallenges) if (item.expiresAt <= now) tradingAuthorizationChallenges.delete(key);
  while (tradingAuthorizationChallenges.size > MAX_AUTH_RECORDS) tradingAuthorizationChallenges.delete(tradingAuthorizationChallenges.keys().next().value);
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

// Reports signer readiness without exposing secrets or authorizing execution.
app.get('/api/signer/status', requireWalletSession, (req, res) => {
  return res.json(getTradingSignerStatus(req.walletSession.network, req.walletSession.address));
});

function verifyWalletMessageSignature(network, address, message, signature) {
  try {
    if (network === 'bsc') return verifyMessage(message, signature).toLowerCase() === address.toLowerCase();
    const sig = Buffer.from(signature, 'base64');
    const pub = decodeBase58(address);
    if (sig.length !== 64 || pub.length !== 32) return false;
    const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const key = crypto.createPublicKey({ key: Buffer.concat([derPrefix, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch (_) {
    return false;
  }
}

app.post('/api/trading/authorization/challenge', requireWalletSession, (req, res) => {
  pruneAuthRecords();
  const { network, address } = req.walletSession;
  const signer = getTradingSignerStatus(network, address);
  if (!signer.configured || !signer.walletMatches) {
    return res.status(423).json({ error: 'TRADING_SIGNER_NOT_READY', message: signer.reason });
  }
  const body = req.body || {};
  const budgetUsd = Number(body.budgetUsd);
  const maxTradeUsd = Number(body.maxTradeUsd);
  const riskProfile = body.riskProfile;
  const maxDailyLossUsd = Number(body.maxDailyLossUsd);
  const maxSlippageBps = Number(body.maxSlippageBps);
  const stopLossPct = Number(body.stopLossPct);
  const takeProfitPct = Number(body.takeProfitPct);
  const maxOpenPositions = Number(body.maxOpenPositions);
  const riskCap = RISK_LIMITS[riskProfile];
  if (!Number.isFinite(budgetUsd) || budgetUsd < 50 || budgetUsd > 100000 ||
      !Number.isFinite(maxTradeUsd) || maxTradeUsd <= 0 || !riskCap || maxTradeUsd > budgetUsd * riskCap ||
      !Number.isFinite(maxDailyLossUsd) || maxDailyLossUsd <= 0 || maxDailyLossUsd > budgetUsd ||
      !Number.isInteger(maxSlippageBps) || maxSlippageBps < 10 || maxSlippageBps > MAX_SLIPPAGE_BPS ||
      !Number.isFinite(stopLossPct) || stopLossPct < 0.5 || stopLossPct > 50 ||
      !Number.isFinite(takeProfitPct) || takeProfitPct < 0.5 || takeProfitPct > 500 ||
      !Number.isInteger(maxOpenPositions) || maxOpenPositions < 1 || maxOpenPositions > 20) {
    return res.status(400).json({ error: 'INVALID_TRADING_LIMITS', message: 'One or more trading limits are invalid or exceed the selected risk profile.' });
  }
  const id = crypto.randomBytes(18).toString('base64url');
  const issuedAt = new Date().toISOString();
  const expiresAt = Date.now() + TRADING_AUTH_CHALLENGE_TTL_MS;
  const params = { budgetUsd, maxTradeUsd, riskProfile, maxDailyLossUsd, maxSlippageBps, stopLossPct, takeProfitPct, maxOpenPositions };
  const message = [
    'QX AI TRADER — EXPLICIT AUTONOMOUS TRADING AUTHORIZATION',
    'Domain: qx-ai-trader.onrender.com',
    `Network: ${network === 'bsc' ? 'BNB Smart Chain' : 'Solana Mainnet'}`,
    `Wallet: ${address}`,
    `Trading Budget USD: ${budgetUsd.toFixed(2)}`,
    `Maximum Per Trade USD: ${maxTradeUsd.toFixed(2)}`,
    `Risk Profile: ${riskProfile}`,
    `Maximum Daily Loss USD: ${maxDailyLossUsd.toFixed(2)}`,
    `Maximum Slippage BPS: ${maxSlippageBps}`,
    `Stop Loss Percent: ${stopLossPct}`,
    `Take Profit Percent: ${takeProfitPct}`,
    `Maximum Open Positions: ${maxOpenPositions}`,
    'Authorization Duration: 120 minutes from approval',
    'Platform Fee: 0.50% on each executed buy and 0.50% on each executed sell',
    'Permissions: Autonomous swap transactions only; no wallet withdrawals or arbitrary transfers.',
    'Signer: QX server signer must match this exact wallet address.',
    'Revocation: You may revoke this authorization at any time from the dashboard.',
    `Issued At: ${issuedAt}`,
    `Nonce: ${crypto.randomBytes(24).toString('base64url')}`,
    `Challenge Expires At: ${new Date(expiresAt).toISOString()}`,
    'By signing this exact message, I explicitly authorize QX AI TRADER to autonomously sign and submit swap transactions within the limits above for 120 minutes.',
    'This is NOT a simple wallet login signature.'
  ].join('\n');
  tradingAuthorizationChallenges.set(id, { id, network, address, params, message, expiresAt });
  pruneAuthRecords();
  return res.json({ challengeId: id, message, expiresAt: new Date(expiresAt).toISOString(), signerAddress: signer.signerAddress, limits: params, platformFeeBps: PLATFORM_FEE_BPS });
});

app.post('/api/trading/authorization/verify', requireWalletSession, async (req, res) => {
  pruneAuthRecords();
  const { challengeId, signature } = req.body || {};
  const challenge = typeof challengeId === 'string' ? tradingAuthorizationChallenges.get(challengeId) : null;
  if (!challenge || challenge.expiresAt <= Date.now()) return res.status(401).json({ error: 'TRADING_AUTH_CHALLENGE_EXPIRED', message: 'Request a new trading authorization message.' });
  tradingAuthorizationChallenges.delete(challengeId);
  if (challenge.network !== req.walletSession.network || challenge.address !== req.walletSession.address) {
    return res.status(403).json({ error: 'TRADING_AUTH_WALLET_MISMATCH' });
  }
  if (typeof signature !== 'string' || signature.length > 2048 || !verifyWalletMessageSignature(challenge.network, challenge.address, challenge.message, signature)) {
    return res.status(401).json({ error: 'TRADING_AUTH_SIGNATURE_INVALID', message: 'The explicit trading authorization signature is invalid.' });
  }
  const signer = getTradingSignerStatus(challenge.network, challenge.address);
  if (!signer.configured || !signer.walletMatches) return res.status(423).json({ error: 'TRADING_SIGNER_NOT_READY', message: signer.reason });
  const hash = crypto.createHash('sha256').update(challenge.message).digest('hex');
  try {
    const p = challenge.params;
    const authorization = await supabaseRpc('qx_create_trading_authorization', {
      p_network: challenge.network,
      p_wallet: challenge.address,
      p_budget_usd: p.budgetUsd,
      p_max_trade_usd: p.maxTradeUsd,
      p_risk_profile: p.riskProfile,
      p_max_daily_loss_usd: p.maxDailyLossUsd,
      p_max_slippage_bps: p.maxSlippageBps,
      p_stop_loss_pct: p.stopLossPct,
      p_take_profit_pct: p.takeProfitPct,
      p_max_open_positions: p.maxOpenPositions,
      p_authorization_message_hash: hash
    });
    return res.status(201).json({ ok: true, authorization, tradingEnabled: false, message: 'Delegated trading authorization is stored. Live execution remains disabled until the execution worker is installed and tested.' });
  } catch (error) {
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_STORAGE_FAILED', message: 'Authorization could not be stored safely. No trading was enabled.' });
  }
});

app.get('/api/trading/authorization/status', requireWalletSession, async (req, res) => {
  try {
    const authorization = await supabaseRpc('qx_get_trading_authorization', {
      p_network: req.walletSession.network,
      p_wallet: req.walletSession.address
    });
    return res.json({ ...authorization, tradingEnabled: false });
  } catch (_) {
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_STATUS_UNAVAILABLE' });
  }
});

app.post('/api/trading/authorization/revoke', requireWalletSession, async (req, res) => {
  try {
    const result = await supabaseRpc('qx_revoke_trading_authorization', {
      p_network: req.walletSession.network,
      p_wallet: req.walletSession.address
    });
    return res.json({ ...result, tradingEnabled: false });
  } catch (_) {
    return res.status(503).json({ error: 'TRADING_AUTHORIZATION_REVOKE_FAILED' });
  }
});


function readSolanaTradingSigner() {
  if (!QX_SOLANA_TRADING_SECRET_KEY) return null;
  try {
    let secret;
    if (QX_SOLANA_TRADING_SECRET_KEY.trim().startsWith('[')) {
      const parsed = JSON.parse(QX_SOLANA_TRADING_SECRET_KEY);
      if (!Array.isArray(parsed) || parsed.length !== 64 || parsed.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      secret = Uint8Array.from(parsed);
    } else {
      secret = Uint8Array.from(decodeBase58(QX_SOLANA_TRADING_SECRET_KEY.trim()));
    }
    if (secret.length !== 64) return null;
    const keypair = Keypair.fromSecretKey(secret);
    return { keypair, address: keypair.publicKey.toBase58() };
  } catch (_) {
    return null;
  }
}

function readBscTradingSigner() {
  if (!QX_BSC_TRADING_PRIVATE_KEY) return null;
  try {
    const wallet = new Wallet(QX_BSC_TRADING_PRIVATE_KEY.trim());
    return { wallet, address: wallet.address.toLowerCase() };
  } catch (_) {
    return null;
  }
}

function getTradingSignerStatus(network, walletAddress) {
  if (network === 'solana') {
    const signer = readSolanaTradingSigner();
    return {
      network,
      configured: Boolean(signer),
      signerAddress: signer ? signer.address : null,
      walletMatches: Boolean(signer && signer.address === walletAddress),
      signingAllowed: false,
      reason: signer && signer.address === walletAddress
        ? 'Signer matches the connected wallet; explicit delegated-trading authorization and execution safeguards are still required.'
        : signer ? 'Configured Solana signer does not match the connected wallet.' : 'Solana trading signer is not configured or the secret format is invalid.'
    };
  }
  if (network === 'bsc') {
    const signer = readBscTradingSigner();
    return {
      network,
      configured: Boolean(signer),
      signerAddress: signer ? signer.address : null,
      walletMatches: Boolean(signer && signer.address === walletAddress.toLowerCase()),
      signingAllowed: false,
      reason: signer && signer.address === walletAddress.toLowerCase()
        ? 'Signer matches the connected wallet; explicit delegated-trading authorization and execution safeguards are still required.'
        : signer ? 'Configured BNB signer does not match the connected wallet.' : 'BNB trading signer is not configured or the private key is invalid.'
    };
  }
  return { network, configured: false, signerAddress: null, walletMatches: false, signingAllowed: false, reason: 'Unsupported network.' };
}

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
function feeAccountForMint(mint) {
  const account = SOLANA_FEE_ACCOUNTS[mint];
  return validSolanaAddress(account) ? account : null;
}

// Check that the provider's integer fee is within one smallest token unit
// of the requested basis-point rate, using the amount denominated in feeToken.
function feeMatchesBps(feeAmount, baseAmount, bps) {
  if (typeof feeAmount !== 'string' || !/^[0-9]+$/.test(feeAmount) ||
      typeof baseAmount !== 'string' || !/^[1-9][0-9]*$/.test(baseAmount)) return false;
  const actual = BigInt(feeAmount) * 10000n;
  const expected = BigInt(baseAmount) * BigInt(bps);
  const difference = actual > expected ? actual - expected : expected - actual;
  return difference <= 10000n;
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

async function verifySolanaFeeTokenAccount(accountAddress, expectedMint) {
  const result = await rpcRequest(SOLANA_RPC_URL, 'getAccountInfo', [accountAddress, { encoding: 'base64', commitment: 'confirmed' }]);
  const value = result && result.value;
  if (!value || !Array.isArray(value.data) || typeof value.data[0] !== 'string') {
    throw new Error('FEE_TOKEN_ACCOUNT_NOT_FOUND');
  }
  if (!TOKEN_PROGRAMS.has(value.owner)) throw new Error('FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT');
  const raw = Buffer.from(value.data[0], 'base64');
  // SPL token account base layout: mint[0..32], owner[32..64], state[108].
  if (raw.length < 165) throw new Error('FEE_TOKEN_ACCOUNT_DATA_INVALID');
  const mintBytes = decodeBase58(expectedMint);
  const ownerBytes = decodeBase58(OWNER_FEE_WALLETS.solana);
  if (mintBytes.length !== 32 || ownerBytes.length !== 32) throw new Error('INVALID_SOLANA_ADDRESS_BYTES');
  if (!raw.subarray(0, 32).equals(mintBytes)) throw new Error('FEE_TOKEN_ACCOUNT_MINT_MISMATCH');
  if (!raw.subarray(32, 64).equals(ownerBytes)) throw new Error('FEE_TOKEN_ACCOUNT_OWNER_MISMATCH');
  if (raw[108] !== 1 && raw[108] !== 2) throw new Error('FEE_TOKEN_ACCOUNT_NOT_INITIALIZED');
  return { account: accountAddress, mint: expectedMint, owner: OWNER_FEE_WALLETS.solana, tokenProgram: value.owner };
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
    serverSideSigningEnabled: false, serverSideBroadcastEnabled: false, signerConfigurationAvailable: Boolean(QX_SOLANA_TRADING_SECRET_KEY || QX_BSC_TRADING_PRIVATE_KEY), walletConnection: true, walletSignatureAuthEnabled: true, walletSessionHours: 12, delegatedTradingAuthorizationEnabled: false, balanceReading: true,
    networks: ['Solana', 'BNB Chain'],
    solanaSwapBuildReady: false, manualSolanaSwapEnabled: false,
    solanaDryRunIntentRecordingEnabled: Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY && OWNER_FEE_WALLETS.solana),
    bscSwapBuildReady: false, bscLiveTradingEnabled: false,
    notice: 'Internal market discovery and AI analysis only. Token details are hidden; live order execution is disabled on both networks.'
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
  minLiquidityUsd: Math.max(0, Number(process.env.QX_MIN_LIQUIDITY_USD || 10000)),
  minVolume24hUsd: Math.max(0, Number(process.env.QX_MIN_VOLUME24H_USD || 25000)),
  minTransactions24h: Math.max(0, Number(process.env.QX_MIN_TXNS24H || 20)),
  maxResults: Math.min(30, Math.max(1, Number(process.env.QX_MARKET_MAX_RESULTS || 15))),
  batchSize: 30
});
let marketScanCache = { at: 0, data: null }; // Full candidate data stays server-side only.
let marketScanInFlight = null;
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
  const marketCap = finiteNumber(pair.marketCap || pair.fdv);
  const createdAt = finiteNumber(pair.pairCreatedAt);
  const ageMinutes = createdAt > 0 ? Math.max(0, (Date.now() - createdAt) / 60000) : null;
  if (!Number.isFinite(price) || price <= 0 || !pair.baseToken || !pair.baseToken.address || !pair.pairAddress) return null;
  if (liquidity < MARKET_SCAN_CONFIG.minLiquidityUsd || volume24h < MARKET_SCAN_CONFIG.minVolume24hUsd || buys + sells < MARKET_SCAN_CONFIG.minTransactions24h) return null;
  if (ageMinutes !== null && ageMinutes < 10) return null;
  const quoteSymbol = pair.quoteToken && pair.quoteToken.symbol || '';
  const volumeLiquidityRatio = liquidity > 0 ? volume24h / liquidity : 0;
  const activity = buys + sells;
  const score = Math.round(Math.min(100,
    Math.log10(Math.max(1, liquidity)) * 7 +
    Math.log10(Math.max(1, volume24h)) * 6 +
    Math.min(20, activity / 10) +
    Math.max(-10, Math.min(10, change24h / 3))
  ));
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

async function fetchDexJson(url) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'QX-AI-TRADER/1.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (response.status === 429) throw new Error('DEXSCREENER_RATE_LIMITED');
  if (!response.ok) throw new Error(`DEXSCREENER_HTTP_${response.status}`);
  return response.json();
}

async function performMarketScan() {
  const profiles = await fetchDexJson('https://api.dexscreener.com/token-profiles/latest/v1');
  const candidates = (Array.isArray(profiles) ? profiles : [])
    .filter(item => item && ['solana', 'bsc'].includes(String(item.chainId || '').toLowerCase()) &&
      typeof item.tokenAddress === 'string' && item.tokenAddress.length > 10);
  const addressesByChain = {
    solana: [...new Set(candidates.filter(x => String(x.chainId || '').toLowerCase() === 'solana').map(x => x.tokenAddress))],
    bsc: [...new Set(candidates.filter(x => String(x.chainId || '').toLowerCase() === 'bsc').map(x => x.tokenAddress))]
  };
  const pairResults = [];
  for (const chain of ['solana', 'bsc']) {
    const addresses = addressesByChain[chain];
    for (let i = 0; i < addresses.length; i += MARKET_SCAN_CONFIG.batchSize) {
      const batch = addresses.slice(i, i + MARKET_SCAN_CONFIG.batchSize);
      if (!batch.length) continue;
      const data = await fetchDexJson(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.map(encodeURIComponent).join(',')}`);
      if (Array.isArray(data)) pairResults.push(...data);
    }
  }
  const byPair = new Map();
  for (const pair of pairResults) {
    const item = normalizeMarketPair(pair);
    if (!item) continue;
    const old = byPair.get(item.pairAddress);
    if (!old || item.liquidityUsd > old.liquidityUsd) byPair.set(item.pairAddress, item);
  }
  const results = [...byPair.values()]
    .sort((a, b) => b.score - a.score || b.liquidityUsd - a.liquidityUsd)
    .slice(0, MARKET_SCAN_CONFIG.maxResults);
  return {
    source: 'DEX Screener public API',
    scannedAt: new Date().toISOString(),
    networks: ['solana', 'bsc'],
    candidatesDiscovered: candidates.length,
    pairsEvaluated: pairResults.length,
    qualifyingPairs: results.length,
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
      marketScanInFlight = performMarketScan();
      try { data = await marketScanInFlight; }
      finally { marketScanInFlight = null; }
    }
    marketScanCache = { at: Date.now(), data };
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
async function runInternalAiAnalysis(scanOverride = null) {
  if (!OPENAI_API_KEY) throw new Error('AI_NOT_CONFIGURED');
  if (internalAnalysisCache.data && Date.now() - internalAnalysisCache.at < 60000) {
    return { ...internalAnalysisCache.data, cached: true };
  }
  if (internalAnalysisInFlight) return { ...(await internalAnalysisInFlight), sharedRequest: true };
  const today = new Date().toISOString().slice(0, 10);
  if (internalAnalysisDaily.day !== today) internalAnalysisDaily = { day: today, count: 0 };
  if (internalAnalysisDaily.count >= INTERNAL_AI_DAILY_LIMIT) throw new Error('AI_DAILY_LIMIT_REACHED');
  internalAnalysisDaily.count += 1;

  internalAnalysisInFlight = (async () => {
    let scan = scanOverride || marketScanCache.data;
    if (!scan || (!scanOverride && Date.now() - marketScanCache.at > 30000)) {
      if (marketScanInFlight) scan = await marketScanInFlight;
      else {
        marketScanInFlight = performMarketScan();
        try {
          scan = await marketScanInFlight;
          marketScanCache = { at: Date.now(), data: scan };
        } finally { marketScanInFlight = null; }
      }
    }
    const candidate = (scan.results || []).find(item =>
      Number.isFinite(item.priceUsd) && item.priceUsd > 0 &&
      Number.isFinite(item.liquidityUsd) && item.liquidityUsd >= MARKET_SCAN_CONFIG.minLiquidityUsd &&
      Number.isFinite(item.volume24hUsd) && item.volume24hUsd >= MARKET_SCAN_CONFIG.minVolume24hUsd &&
      Number.isFinite(item.ageMinutes) && item.ageMinutes >= 10
    );
    if (!candidate) {
      return {
        decision: 'HOLD', confidence: 0, riskLevel: 'HIGH',
        reason: 'No candidate passed the internal market-data filters.',
        candidatesEvaluated: 0, qualifyingPairs: scan.qualifyingPairs,
        generatedAt: new Date().toISOString(), execution: 'DISABLED', tokenDetailsReturned: false,
        internalCandidate: null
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
        },
        required: ['decision', 'confidence', 'riskLevel', 'reason']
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
  } finally { internalAnalysisInFlight = null; }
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

    const analysis = await runInternalAiAnalysis();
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
      notionalUsd, riskProfile,
      maxDailyLossUsd: body.maxDailyLossUsd,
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
      maxDailyLossUsd: intent.maxDailyLossUsd,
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
      p_max_daily_loss_usd: intent.maxDailyLossUsd,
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
      maxDailyLossUsd: intent.maxDailyLossUsd,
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

// Returns an unsigned Jupiter Swap V2 build. The fee token account is checked
// on-chain for mint + owner + initialization before requesting the build.
app.post('/api/solana/build', requireWalletSession, async (req, res) => {
  if (!sessionOwnsNetworkWallet(req, 'solana', req.body && req.body.taker)) return res.status(403).json({ error: 'WALLET_SESSION_ADDRESS_MISMATCH' });
  return res.status(503).json({ error: 'LIVE_TRADING_NOT_ENABLED', message: 'Solana live trading is disabled until SOL-native fee settlement and transaction verification are implemented.' });
  if (!OWNER_FEE_WALLETS.solana || !validSolanaAddress(OWNER_FEE_WALLETS.solana)) return res.status(503).json({ error: 'SOLANA_FEE_WALLET_NOT_CONFIGURED' });
  if (!JUPITER_API_KEY) {
    return res.status(503).json({ error: 'JUPITER_API_KEY_MISSING', message: 'Configure JUPITER_API_KEY in the server environment.' });
  }
  const { inputMint, outputMint, amount, taker, feeMint, slippageBps = 50 } = req.body || {};
  if (!validSolanaAddress(inputMint) || !validSolanaAddress(outputMint) || inputMint === outputMint ||
      !validSolanaAddress(taker) || !validUnsignedAmount(amount)) {
    return res.status(400).json({ error: 'INVALID_SWAP_PARAMETERS' });
  }
  if (feeMint !== inputMint && feeMint !== outputMint) {
    return res.status(400).json({ error: 'INVALID_FEE_MINT', message: 'feeMint must be the input or output token mint.' });
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 10 || slippageBps > 300) {
    return res.status(400).json({ error: 'INVALID_SLIPPAGE', message: 'Slippage must be between 10 and 300 bps.' });
  }
  const feeAccount = feeAccountForMint(feeMint);
  if (!feeAccount) {
    return res.status(503).json({ error: 'FEE_TOKEN_ACCOUNT_NOT_CONFIGURED', feeMint,
      message: 'No configured fee token account for this mint. No swap build was requested.' });
  }
  try {
    const verifiedFeeAccount = await verifySolanaFeeTokenAccount(feeAccount, feeMint);
    const params = new URLSearchParams({
      inputMint, outputMint, amount, taker, feeAccount,
      platformFeeBps: String(PLATFORM_FEE_BPS),
      slippageBps: String(slippageBps), transactionVersion: '0'
    });
    const upstream = await fetch(`https://api.jup.ag/swap/v2/build?${params.toString()}`, {
      headers: { 'x-api-key': JUPITER_API_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return res.status(502).json({ error: 'JUPITER_BUILD_FAILED', upstreamStatus: upstream.status, details: payload });
    if (!payload.swapInstruction || !payload.blockhashWithMetadata) {
      return res.status(502).json({ error: 'INVALID_JUPITER_BUILD_RESPONSE' });
    }
    return res.json({
      mode: 'unsigned-build-only', realTradingEnabled: false,
      platformFeeBps: PLATFORM_FEE_BPS, platformFeePercent: 0.50,
      feeMint, verifiedFeeAccount, build: payload,
      warning: 'Unsigned instructions only. Client must inspect, simulate, and obtain explicit wallet signature before broadcast.'
    });
  } catch (error) {
    const known = new Set([
      'FEE_TOKEN_ACCOUNT_NOT_FOUND', 'FEE_ACCOUNT_NOT_SPL_TOKEN_ACCOUNT',
      'FEE_TOKEN_ACCOUNT_DATA_INVALID', 'FEE_TOKEN_ACCOUNT_MINT_MISMATCH',
      'FEE_TOKEN_ACCOUNT_OWNER_MISMATCH', 'FEE_TOKEN_ACCOUNT_NOT_INITIALIZED',
      'INVALID_SOLANA_ADDRESS_BYTES'
    ]);
    const status = known.has(error.message) ? 422 : 502;
    return res.status(status).json({ error: known.has(error.message) ? error.message : 'SOLANA_BUILD_UNAVAILABLE', message: error.message });
  }
});

app.get('/api/config/public', (_req, res) => {
  res.json({
    networks: {
      solana: { name: 'Solana Mainnet' },
      bsc: { name: 'BNB Smart Chain', chainId: 56 }
    },
    manualSolanaSwapEnabled: false,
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
  startInternalEngine();
  console.log('Internal market discovery is enabled; token details are not exposed to the UI.');
  console.log('Live swaps are disabled until secure wallet-signed execution and fee settlement are implemented and tested.');
  console.log('BNB live swaps are disabled.');
  console.log('Server-side signing, broadcasting, and live swaps are disabled.');
});
