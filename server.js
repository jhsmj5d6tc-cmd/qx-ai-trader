QX AI TRADER — COMPLETE UPDATED SOURCE
IMPORTANT: These files add wallet-signature authentication for dashboard controls only. Live trading remains disabled.

===== FILE: package.json =====
{
  "name": "qx-ai-trader",
  "version": "0.3.0",
  "private": true,
  "description": "QX AI TRADER wallet authentication and internal market discovery API",
  "main": "server.js",
  "scripts": { "start": "node server.js" },
  "engines": { "node": ">=18" },
  "dependencies": { "ethers": "6.15.0", "express": "^4.21.2" }
}

===== END FILE: package.json =====

===== FILE: server.js =====
'use strict';

// QX AI TRADER API
// Wallet connection + balance reads + verified unsigned Solana/BNB swap builds.
// This server NEVER stores wallet private keys, signs transactions, broadcasts
// swaps, or transfers platform fees. The connected wallet must review and sign.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { verifyMessage } = require('ethers');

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
const BSC_CHAIN_ID = 56;
const BSC_NATIVE_TOKEN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const BSC_ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';
const PLATFORM_FEE_BPS = 50; // 50 bps = 0.50% per executed swap, when fee config is valid.
const OWNER_FEE_WALLETS = Object.freeze({
  solana: '5QC95swKERfFsRCj3pD7eqP3WqEcuq1L2kEZafJRhPtj',
  bsc: '0x8d0b6F852D7bBE5B9c97c52C38D3e9184Edb10CE'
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
async function settleAiBudget(requestId, usage) {
  let actualUsd = QX_AI_RESERVATION_USD; // Conservative fallback if usage is absent.
  if (usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)) {
    const inputTokens = Math.max(0, usage.input_tokens);
    const outputTokens = Math.max(0, usage.output_tokens);
    const cachedTokens = Math.min(inputTokens, Math.max(0,
      Number(usage.input_tokens_details && usage.input_tokens_details.cached_tokens) || 0));
    // Standard GPT-6.2 Sol rates per 1M tokens: input $2, cached input $0.10,
    // output $10. Add a 10% cushion for price/usage rounding.
    actualUsd = (((inputTokens - cachedTokens) * 2) + (cachedTokens * 0.10) + (outputTokens * 10)) / 1000000;
    actualUsd = Math.ceil(actualUsd * 1.10 * 100000000) / 100000000;
    actualUsd = Math.min(QX_AI_RESERVATION_USD, Math.max(0.00000001, actualUsd));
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
    settlementAttempted = true;
    await settleAiBudget(requestId, payload.usage);
    return { upstream, payload };
  } catch (error) {
    if (!settlementAttempted) {
      settlementAttempted = true;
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
    mode: 'internal-ai-analysis-only',
    aiEngineConfigured: Boolean(OPENAI_API_KEY),
    aiBudgetGuardConfigured: aiBudgetConfigured(),
    aiMonthlyBudgetUsd: QX_AI_MONTHLY_LIMIT_USD,
    serverSideSigningEnabled: false, serverSideBroadcastEnabled: false, walletConnection: true, walletSignatureAuthEnabled: true, walletSessionHours: 12, delegatedTradingAuthorizationEnabled: false, balanceReading: true,
    networks: ['Solana', 'BNB Chain'],
    solanaSwapBuildReady: false, manualSolanaSwapEnabled: false,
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
app.post('/api/ai/analyze', async (req, res) => {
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
  riskProfile: 'medium'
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
app.post('/api/ai/internal-scan', async (req, res) => {
  if (!OPENAI_API_KEY) {
    return res.status(503).json({ error: 'AI_NOT_CONFIGURED', message: 'AI analysis is not configured on the server.' });
  }
  if (internalAnalysisCache.data && Date.now() - internalAnalysisCache.at < 60000) {
    return res.json({ ...internalAnalysisCache.data, cached: true });
  }
  if (internalAnalysisInFlight) {
    try { return res.json({ ...(await internalAnalysisInFlight), cached: false, sharedRequest: true }); }
    catch (_error) { return res.status(502).json({ error: 'INTERNAL_ANALYSIS_UNAVAILABLE', message: 'Internal analysis is temporarily unavailable.' }); }
  }
  const today = new Date().toISOString().slice(0, 10);
  if (internalAnalysisDaily.day !== today) internalAnalysisDaily = { day: today, count: 0 };
  if (internalAnalysisDaily.count >= INTERNAL_AI_DAILY_LIMIT) {
    return res.status(429).json({ error: 'AI_DAILY_LIMIT_REACHED', message: 'The daily internal AI analysis limit has been reached.' });
  }
  internalAnalysisDaily.count += 1;

  internalAnalysisInFlight = (async () => {
    let scan = marketScanCache.data;
    if (!scan || Date.now() - marketScanCache.at > 30000) {
      if (marketScanInFlight) scan = await marketScanInFlight;
      else {
        marketScanInFlight = performMarketScan();
        try {
          scan = await marketScanInFlight;
          marketScanCache = { at: Date.now(), data: scan };
        } finally {
          marketScanInFlight = null;
        }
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
        generatedAt: new Date().toISOString(), execution: 'DISABLED', tokenDetailsReturned: false
      };
    }

    const snapshot = {
      network: candidate.network,
      price: candidate.priceUsd,
      change24h: candidate.change24h,
      volume24h: candidate.volume24hUsd,
      liquidity: candidate.liquidityUsd,
      marketCap: candidate.marketCapUsd,
      ageMinutes: candidate.ageMinutes == null ? 0 : candidate.ageMinutes,
      transactions24h: candidate.transactions24h,
      volumeLiquidityRatio: candidate.volumeLiquidityRatio
    };
    const { upstream, payload } = await callOpenAIWithBudget({
        model: OPENAI_MODEL,
        store: false,
        max_output_tokens: 300,
        instructions: 'You are the risk-first internal opportunity filter for QX AI TRADER. Evaluate only this anonymous numeric market snapshot. Return HOLD if evidence is incomplete, risk is elevated, liquidity or activity is weak, or the signal is not compelling. Never promise profit. This is not an order and cannot execute trades. Return only the JSON schema.',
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
    // A BUY label is informational only; the execution gate always remains closed.
    return {
      decision: analysis.decision,
      confidence: analysis.confidence,
      riskLevel: analysis.riskLevel,
      reason: analysis.reason.slice(0, 400),
      candidatesEvaluated: 1,
      qualifyingPairs: scan.qualifyingPairs,
      generatedAt: new Date().toISOString(),
      execution: 'DISABLED',
      tokenDetailsReturned: false
    };
  })();

  try {
    const data = await internalAnalysisInFlight;
    internalAnalysisCache = { at: Date.now(), data };
    return res.json({ ...data, cached: false });
  } catch (error) {
    console.error('Internal AI scan failed:', error.message);
    internalAnalysisDaily.count = Math.max(0, internalAnalysisDaily.count - 1);
    if (error.code === 'AI_MONTHLY_BUDGET_EXHAUSTED') {
      return res.status(429).json({ error: 'AI_MONTHLY_BUDGET_EXHAUSTED', message: 'The $5 monthly AI budget has been reached.' });
    }
    if (['AI_BUDGET_GUARD_NOT_CONFIGURED','AI_BUDGET_SERVICE_UNAVAILABLE','AI_BUDGET_SETTLEMENT_FAILED'].includes(error.message)) {
      return res.status(503).json({ error: 'AI_BUDGET_GUARD_UNAVAILABLE', message: 'Internal AI analysis is paused because the monthly budget guard is unavailable.' });
    }
    return res.status(502).json({ error: 'INTERNAL_ANALYSIS_UNAVAILABLE', message: 'Internal AI analysis is temporarily unavailable. No trade was placed.' });
  } finally {
    internalAnalysisInFlight = null;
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

// Returns an unsigned Jupiter Swap V2 build. The fee token account is checked
// on-chain for mint + owner + initialization before requesting the build.
app.post('/api/solana/build', requireWalletSession, async (req, res) => {
  if (!sessionOwnsNetworkWallet(req, 'solana', req.body && req.body.taker)) return res.status(403).json({ error: 'WALLET_SESSION_ADDRESS_MISMATCH' });
  return res.status(503).json({ error: 'LIVE_TRADING_NOT_ENABLED', message: 'Solana live trading is disabled until SOL-native fee settlement and transaction verification are implemented.' });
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
===== END FILE: server.js =====

===== FILE: index.html =====
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#080811">
<title>QX AI TRADER</title>
<style>
:root{--bg:#080811;--panel:#11111f;--panel2:#19172b;--border:#302b46;--purple:#9865ff;--green:#32d6a0;--red:#ff647c;--muted:#9996ad;--white:#fff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--white);font-family:Arial,sans-serif}button,input,select{font:inherit}button{cursor:pointer}
.app{max-width:1450px;margin:auto;padding:0 22px}header{height:75px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center}
.brand{font-size:25px;font-weight:900;color:var(--purple);letter-spacing:2px}.brand span{color:white}.header-right{display:flex;align-items:center;gap:12px}
.pill{border:1px solid var(--border);padding:8px 12px;border-radius:30px;color:var(--muted);font-size:11px}.dot{display:inline-block;width:7px;height:7px;background:var(--green);border-radius:50%;margin-right:6px}
select,input{background:#0b0b15;color:white;border:1px solid var(--border);border-radius:8px;padding:12px;min-width:0}main{padding:30px 0 55px}
.top{display:flex;justify-content:space-between;align-items:center;gap:15px;flex-wrap:wrap}h1{font-size:29px;margin:0 0 8px}.sub{color:var(--muted);font-size:13px}
.mode{color:#c8aaff;background:#1b1530;border:1px solid #49366e;padding:10px 14px;border-radius:9px;font-size:11px}
.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-top:25px}.card{background:var(--panel);border:1px solid var(--border);border-radius:15px;padding:19px;min-width:0}
.label{font-size:10px;color:var(--muted);letter-spacing:1px;margin-bottom:13px}.big{font-size:26px;font-weight:800;overflow-wrap:anywhere}.green{color:var(--green)}.red{color:var(--red)}.purple{color:var(--purple)}
.layout{display:grid;grid-template-columns:1fr;gap:16px;margin-top:17px}.section{margin-top:18px}.section-title{font-size:16px;font-weight:700;margin:0 0 15px}
.engine{display:flex;align-items:center;justify-content:space-between;gap:12px}.engine-status{font-size:23px;font-weight:800}.actions{display:flex;gap:10px;margin-top:18px}
.btn{padding:13px 18px;border:0;border-radius:9px;font-size:12px;font-weight:800}.primary{background:var(--purple);color:white}.secondary{background:#29263a;color:white;border:1px solid #3b3652}.btn:disabled{opacity:.4;cursor:not-allowed}
.note{font-size:11px;line-height:1.7;color:var(--muted);margin-top:14px}.networks{display:flex;gap:10px;flex-wrap:wrap}.network{background:var(--panel2);border:1px solid var(--border);padding:12px 15px;border-radius:9px;font-size:12px}
.trade-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.field{display:flex;flex-direction:column;gap:8px}.field label{font-size:10px;color:var(--muted)}.full{grid-column:1/-1}input,select{width:100%}
.summary{display:flex;justify-content:space-between;color:var(--muted);font-size:12px;margin-top:14px}table{width:100%;border-collapse:collapse;min-width:600px}th,td{text-align:left;padding:12px 9px;border-bottom:1px solid var(--border);font-size:11px;white-space:nowrap}th{color:var(--muted);font-weight:500}
.table-wrap{overflow-x:auto}.empty{text-align:center;color:var(--muted);padding:25px}.signal{background:var(--panel2);border:1px solid var(--border);padding:14px;border-radius:10px;margin-top:11px}.signal strong{display:block;margin-bottom:7px;font-size:12px}.signal p{font-size:11px;color:var(--muted);line-height:1.7;margin:0}
.toast{font-size:12px;color:#c7b1ff;margin-top:12px;min-height:18px}footer{text-align:center;color:var(--muted);font-size:10px;padding:23px;border-top:1px solid var(--border)}
.mini-btn{padding:7px 10px;background:#29263a;border:1px solid #3b3652;color:white;border-radius:7px;font-size:10px}
@media(max-width:850px){.metrics{grid-template-columns:repeat(2,1fr)}.layout{grid-template-columns:1fr}}
@media(max-width:480px){.app{padding:0 12px}header{height:65px}.brand{font-size:21px}h1{font-size:24px}.card{padding:15px}.big{font-size:22px}.actions .btn{flex:1;padding:13px 8px}}


</style>

</head>
<body>
<div class="app">
<header><div class="brand">QX <span>AI TRADER</span></div><div class="header-right"><div class="pill"><span class="dot"></span><span id="systemState">API CONNECTING</span></div><select id="language" aria-label="Language"><option value="en">EN</option><option value="ar">AR</option></select></div></header>
<main>
<div class="top"><div><h1>QX AI TRADER</h1><div class="sub">AI-powered automated trading workspace</div></div><div class="mode">AI BOT · NON-CUSTODIAL</div></div>


<div class="section card" id="qxWalletPanel">
 <div class="market-head"><div><div class="section-title" style="margin-bottom:5px">Connect Wallet</div><div class="note" style="margin:0">One connection flow · choose Solana or BNB Chain, then choose your wallet</div></div><span class="market-status">NON-CUSTODIAL CONNECTION</span></div>
 <div class="signal" style="margin-top:14px">
  <strong>BACKEND API</strong>
  <p id="qxApiState">Connecting to QX backend…</p>
 </div>
 <div class="trade-form" style="margin-top:14px">
  <div class="field"><label for="qxNetwork">1 · NETWORK</label><select id="qxNetwork"><option value="solana">Solana</option><option value="bsc">BNB Chain</option></select></div>
  <div class="field"><label for="qxProvider">2 · COMPATIBLE WALLET</label><select id="qxProvider"><option value="">Detecting wallets…</option></select></div>
 </div>
 <div class="actions"><button class="btn primary" id="qxConnect">CONNECT WALLET</button><button class="btn secondary" id="qxRefresh">REFRESH WALLETS</button></div>
 <div class="toast" id="qxWalletMessage" aria-live="polite">Choose a network and a compatible wallet. This page never asks for your recovery phrase or private key.</div>
 <div class="trade-form" style="margin-top:12px">
  <div class="signal"><strong>◎ SOLANA</strong><p id="qxSolState">NOT CONNECTED</p><p id="qxSolAddress">—</p><p id="qxSolBalance">— SOL</p><button class="mini-btn" id="qxSolDisconnect">DISCONNECT</button></div>
  <div class="signal"><strong>◆ BNB CHAIN</strong><p id="qxBscState">NOT CONNECTED</p><p id="qxBscAddress">—</p><p id="qxBscBalance">— BNB</p><button class="mini-btn" id="qxBscDisconnect">DISCONNECT</button></div>
 </div>
 <div class="note">Wallet connection only reads public addresses and native balances. AI analysis is separate; live trading stays disabled until market data and secure execution are verified.</div>
</div>


<div class="layout"><div>
<div class="card"><div class="section-title">AI BOT</div>
<div class="engine"><div><div class="label">ENGINE STATUS</div><div class="engine-status purple" id="engineStatus">NOT READY</div></div><div class="pill" id="aiStatusPill">AI CHECKING</div></div>
<div class="trade-form" style="margin-top:16px">
 <div class="field"><label for="botAmount">TRADE SIZE (USD)</label><input id="botAmount" type="number" min="5" step="1" value="25"></div>
 <div class="field"><label for="botRisk">RISK LEVEL</label><select id="botRisk"><option value="low">LOW</option><option value="medium" selected>MEDIUM</option><option value="high">HIGH</option></select></div>
</div>
<div class="actions"><button class="btn primary" id="startBtn" type="button">START ENGINE</button><button class="btn secondary" id="stopBtn" type="button" disabled>STOP ENGINE</button></div>
<div class="toast" id="engineMessage">Internal engine status is loading…</div><div class="note" id="engineMetrics">Internal evaluations: waiting for backend metrics</div>
<div class="note">The engine discovers and evaluates market pairs internally. No token list or manual coin selection is shown. These controls start and stop discovery only; live trading is not enabled.</div></div>
</div>

</div></div>

</main><footer>QX AI TRADER · AI AUTOMATED TRADING</footer></div>

<script>
(()=>{'use strict';
const API_BASE='https://qx-ai-trader.onrender.com';const apiUrl=path=>API_BASE+path;const authTokens={solana:null,bsc:null};
const $=id=>document.getElementById(id),providers={solana:[],bsc:[]},connected={solana:null,bsc:null},balances={solana:null,bsc:null};
const short=a=>a?a.slice(0,6)+'…'+a.slice(-5):'—';
function addSol(name,p){if(!p||typeof p.connect!=='function'||providers.solana.some(x=>x.provider===p))return;providers.solana.push({id:'sol-'+providers.solana.length,name,provider:p})}
function addEvm(name,p){if(!p||typeof p.request!=='function'||providers.bsc.some(x=>x.provider===p))return;providers.bsc.push({id:'evm-'+providers.bsc.length,name,provider:p})}
function scanSol(){providers.solana.length=0;const w=window;addSol('Phantom',w.phantom?.solana);addSol('Solflare',w.solflare);addSol('Backpack',w.backpack);addSol('Glow',w.glowSolana);addSol('Coin98',w.coin98?.solana);addSol('OKX Wallet',w.okxwallet?.solana);addSol('Trust Wallet',w.trustwallet?.solana);addSol('Solana Wallet',w.solana);if(Array.isArray(w.solana?.providers))w.solana.providers.forEach((p,i)=>addSol(p.name||'Solana provider '+(i+1),p))}
function scanEvm(){providers.bsc.length=0;const w=window,root=w.ethereum;if(root?.providers?.length)root.providers.forEach((p,i)=>addEvm(p.isMetaMask?'MetaMask':p.isCoinbaseWallet?'Coinbase Wallet':p.isRabby?'Rabby':p.isTrust?'Trust Wallet':p.isBinance?'Binance Wallet':p.isBraveWallet?'Brave Wallet':'EVM wallet '+(i+1),p));addEvm('MetaMask',root?.isMetaMask?root:null);addEvm('Coinbase Wallet',w.coinbaseWalletExtension);addEvm('Trust Wallet',w.trustwallet?.ethereum);addEvm('Binance Wallet',w.BinanceChain);addEvm('OKX Wallet',w.okxwallet?.ethereum||w.okxwallet);addEvm('Rabby',w.rabby);addEvm('Brave Wallet',root?.isBraveWallet?root:null)}
function registerStandardWallet(wallet){if(!wallet||!Array.isArray(wallet.accounts)||!wallet.features?.['standard:connect'])return;const adapter={connect:async()=>{const result=await wallet.features['standard:connect'].connect();const account=result?.accounts?.[0]||wallet.accounts?.[0];return{publicKey:{toString:()=>account?.address||''}}},disconnect:async()=>{try{await wallet.features['standard:disconnect']?.disconnect()}catch(_){}}};addSol(wallet.name||'Solana wallet',adapter);if($('qxNetwork').value==='solana')renderChoices()}
function renderChoices(){const n=$('qxNetwork').value,list=providers[n],sel=$('qxProvider'),old=sel.value;sel.innerHTML='';if(!list.length){const o=document.createElement('option');o.value='';o.textContent='No compatible wallet detected';sel.append(o);return}list.forEach(p=>{const o=document.createElement('option');o.value=p.id;o.textContent=p.name;sel.append(o)});if(list.some(p=>p.id===old))sel.value=old}
function discover(){scanSol();scanEvm();renderChoices();window.dispatchEvent(new Event('eip6963:requestProvider'));setTimeout(renderChoices,450)}
async function authenticateWallet(network,provider,address){
 const challengeResponse=await fetch(apiUrl('/api/auth/challenge'),{method:'POST',headers:{accept:'application/json','content-type':'application/json'},body:JSON.stringify({network,address})});
 const challenge=await challengeResponse.json().catch(()=>({}));if(!challengeResponse.ok)throw Error(challenge.message||challenge.error||'Wallet authentication challenge failed');
 let signature;
 if(network==='solana'){
  if(typeof provider.signMessage!=='function')throw Error('This Solana wallet does not support message signing. Choose a wallet with signMessage support.');
  const bytes=new TextEncoder().encode(challenge.message);const signed=await provider.signMessage(bytes);
  const raw=signed?.signature||signed;if(!raw)throw Error('Wallet did not return a message signature');
  signature= btoa(String.fromCharCode(...new Uint8Array(raw)));
 }else{
  signature=await provider.request({method:'personal_sign',params:[challenge.message,address]});
 }
 const verifyResponse=await fetch(apiUrl('/api/auth/verify'),{method:'POST',headers:{accept:'application/json','content-type':'application/json'},body:JSON.stringify({challengeId:challenge.challengeId,signature})});
 const verified=await verifyResponse.json().catch(()=>({}));if(!verifyResponse.ok)throw Error(verified.message||verified.error||'Wallet signature verification failed');
 authTokens[network]=verified.token;return verified;
}
function activeAuthNetwork(){return authTokens.bsc?'bsc':authTokens.solana?'solana':null}
function authHeaders(network,extra={}){return {...extra,...(authTokens[network]?{authorization:'Bearer '+authTokens[network]}:{})}}
async function revokeWalletSession(network){const token=authTokens[network];authTokens[network]=null;if(!token)return;try{await fetch(apiUrl('/api/auth/logout'),{method:'POST',headers:{authorization:'Bearer '+token,accept:'application/json'}})}catch(_){}}
async function readBalance(n){const w=connected[n];if(!w)return;try{const r=await fetch(apiUrl('/api/wallet/'+(n==='solana'?'solana':'bsc')+'/'+encodeURIComponent(w.address)),{cache:'no-store',headers:{accept:'application/json'}}),j=await r.json();if(!r.ok)throw Error(j.message||j.error||'Balance unavailable');balances[n]=j;$(n==='solana'?'qxSolBalance':'qxBscBalance').textContent=Number(j.balance).toFixed(6)+' '+j.unit}catch(e){$(n==='solana'?'qxSolBalance':'qxBscBalance').textContent='Balance unavailable';$('qxWalletMessage').textContent=e.message}}
function render(){for(const n of ['solana','bsc']){const w=connected[n],pre=n==='solana'?'qxSol':'qxBsc';$(pre+'State').textContent=w?'CONNECTED · '+w.name:'NOT CONNECTED';$(pre+'Address').textContent=w?short(w.address):'—';$(pre+'Balance').textContent=balances[n]?Number(balances[n].balance).toFixed(6)+' '+balances[n].unit:(n==='solana'?'— SOL':'— BNB')}}
async function connect(){const n=$('qxNetwork').value,chosen=providers[n].find(x=>x.id===$('qxProvider').value);if(!chosen){$('qxWalletMessage').textContent='No compatible wallet found. Open the wallet browser or extension, then refresh.';return}try{let address='';if(n==='solana'){const result=await chosen.provider.connect();address=result?.publicKey?.toString?.()||chosen.provider.publicKey?.toString?.();if(!address)throw Error('Wallet did not return a public address')}else{const accounts=await chosen.provider.request({method:'eth_requestAccounts'});address=accounts?.[0];if(!address)throw Error('Wallet did not return an account');let chain=await chosen.provider.request({method:'eth_chainId'});if(chain!=='0x38'){try{await chosen.provider.request({method:'wallet_switchEthereumChain',params:[{chainId:'0x38'}]})}catch(e){if(e.code===4902)throw Error('Add BNB Smart Chain to this wallet, then reconnect.');throw e}chain=await chosen.provider.request({method:'eth_chainId'})}if(chain!=='0x38')throw Error('Switch wallet to BNB Chain to continue')}connected[n]={provider:chosen.provider,name:chosen.name,address};balances[n]=null;render();$('qxWalletMessage').textContent='Verifying wallet ownership with a one-time signature…';await authenticateWallet(n,chosen.provider,address);$('qxWalletMessage').textContent='Wallet authenticated. Reading native balance…';await readBalance(n);$('qxWalletMessage').textContent='Wallet connected and authenticated. No private key is shared.';if(chosen.provider.on){chosen.provider.on('accountsChanged',accounts=>{if(connected[n]?.provider!==chosen.provider)return;if(!accounts?.length){disconnect(n);return}connected[n].address=accounts[0];balances[n]=null;revokeWalletSession(n);authTokens[n]=null;render();authenticateWallet(n,chosenProviderFor(n),accounts[0]).then(()=>readBalance(n)).catch(e=>$('qxWalletMessage').textContent=e.message)});if(n==='bsc')chosen.provider.on('chainChanged',chain=>{if(chain!=='0x38'&&connected[n]?.provider===chosen.provider)disconnect(n)})}}catch(e){$('qxWalletMessage').textContent=e.code===4001?'Connection request rejected.':(e.message||'Wallet connection failed')}}
function chosenProviderFor(n){return connected[n]?.provider||null}
function disconnect(n){const old=connected[n];revokeWalletSession(n);if(n==='solana'&&old?.provider?.disconnect){try{old.provider.disconnect()}catch(_){}}connected[n]=null;balances[n]=null;render();$('qxWalletMessage').textContent='Wallet disconnected.'}
window.addEventListener('eip6963:announceProvider',e=>{if(e.detail?.provider?.request){addEvm(e.detail.info?.name||'EVM wallet',e.detail.provider);if($('qxNetwork').value==='bsc')renderChoices()}});
window.addEventListener('wallet-standard:register-wallet',e=>registerStandardWallet(e.detail));window.dispatchEvent(new CustomEvent('wallet-standard:app-ready',{detail:registerStandardWallet}));

async function refreshEngineStatus(){
 try{
  const r=await fetch(apiUrl('/api/engine/status'),{cache:'no-store',headers:{accept:'application/json'}});
  if(!r.ok)throw Error('Engine status unavailable');
  const e=await r.json();
  $('engineStatus').textContent=e.enabled?(e.running?'SCANNING':'ENGINE ON'):'ENGINE OFF';
  if(Number.isFinite(Number(e.tradeSizeUsd)))$('botAmount').value=String(e.tradeSizeUsd);
  if(['low','medium','high'].includes(e.riskProfile))$('botRisk').value=e.riskProfile;
  $('engineMetrics').textContent='Real provider pairs evaluated today: '+Number(e.pairsEvaluatedToday||0).toLocaleString()+' · Qualified: '+Number(e.pairsQualifiedToday||0).toLocaleString()+' · Cycles: '+Number(e.cyclesToday||0).toLocaleString()+' · Interval: '+Math.round((e.intervalMs||60000)/1000)+'s';
  $('startBtn').disabled=!!e.enabled;
  $('stopBtn').disabled=!e.enabled;
  $('engineMessage').textContent=e.lastError?'Market feed issue: '+e.lastError:(e.enabled?'Internal market discovery is running. Counts include actual provider pairs only. Live trading is disabled.':'Internal market discovery is stopped. Live trading is disabled.');
 }catch(_){$('engineMetrics').textContent='Internal engine metrics unavailable';}
}

async function saveEngineConfig(){
 const authNetwork=activeAuthNetwork();if(!authNetwork)throw Error('Connect and authenticate a wallet before controlling the engine.');
 const amount=Number($('botAmount').value),risk=$('botRisk').value;
 const response=await fetch(apiUrl('/api/engine/config'),{method:'POST',headers:authHeaders(authNetwork,{accept:'application/json','content-type':'application/json'}),body:JSON.stringify({tradeSizeUsd:amount,riskProfile:risk})});
 const result=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(result.message||result.error||'Could not save preferences');
 $('engineMessage').textContent='Preferences saved for this server session. They do not authorize or execute trades.';
 return result;
}

async function setEngine(action){
 const authNetwork=activeAuthNetwork();if(!authNetwork){$('engineMessage').textContent='Connect and authenticate a wallet before controlling the engine.';return}
 const start=$('startBtn'),stop=$('stopBtn');start.disabled=true;stop.disabled=true;
 try{
  if(action==='start')await saveEngineConfig();
  const response=await fetch(apiUrl('/api/engine/'+action),{method:'POST',headers:authHeaders(authNetwork,{accept:'application/json','content-type':'application/json'}),body:'{}'});
  const result=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(result.message||result.error||'Engine control failed');
  $('engineMessage').textContent=result.message||'Engine state updated.';
  await refreshEngineStatus();
 }catch(error){$('engineMessage').textContent=error.message||'Engine control failed';start.disabled=false;stop.disabled=false;}
}

async function checkBackend(){
 const state=$('qxApiState');
 try{
  const response=await fetch(apiUrl('/api/status'),{cache:'no-store',headers:{accept:'application/json'}});
  if(!response.ok)throw Error('HTTP '+response.status);
  const data=await response.json();
  if(data.project!=='QX AI TRADER'||data.status!=='online')throw Error('Unexpected API response');
  state.textContent='CONNECTED · QX AI TRADER API · ONLINE';
  $('qxWalletMessage').textContent='Backend connected. Choose a network and compatible wallet.';
  const aiResponse=await fetch(apiUrl('/api/ai/status'),{cache:'no-store',headers:{accept:'application/json'}});
  const ai=await aiResponse.json();
  if(!aiResponse.ok)throw Error('AI status unavailable');
  $('aiStatusPill').textContent=ai.configured?'AI API CONNECTED':'AI API NOT CONFIGURED';
  await refreshEngineStatus();
 }catch(error){
  state.textContent='BACKEND CONNECTION FAILED · '+(error.message||'Please refresh the page');
  $('qxWalletMessage').textContent='Backend connection failed. Wallet balance reads are unavailable until the API responds.';
 }
}
checkBackend();
setInterval(refreshEngineStatus,30000);
$('startBtn').addEventListener('click',()=>setEngine('start'));$('stopBtn').addEventListener('click',()=>setEngine('stop'));
$('botAmount').addEventListener('change',()=>saveEngineConfig().catch(e=>$('engineMessage').textContent=e.message));
$('botRisk').addEventListener('change',()=>saveEngineConfig().catch(e=>$('engineMessage').textContent=e.message));
$('qxConnect').addEventListener('click',connect);$('qxRefresh').addEventListener('click',discover);$('qxNetwork').addEventListener('change',renderChoices);$('qxSolDisconnect').addEventListener('click',()=>disconnect('solana'));$('qxBscDisconnect').addEventListener('click',()=>disconnect('bsc'));discover();
})();
</script>

</body></html>
===== END FILE: index.html =====
