'use strict';

const express = require('express');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const BSC_RPC_URL = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org';
const OWNER_FEE_WALLETS = Object.freeze({
  solana: '5QC95swKERfFsRCj3pD7eqP3WqEcuq1L2kEZafJRhPtj',
  bsc: '0x8d0b6F852D7bBE5B9c97c52C38D3e9184Edb10CE'
});

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

function validSolanaAddress(value) {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function validEvmAddress(value) {
  return typeof value === 'string' && /^0x[a-fA-F0-9]{40}$/.test(value);
}

async function rpcRequest(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`RPC_HTTP_${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || 'RPC_ERROR');
  return payload.result;
}

app.get('/api/status', (_req, res) => {
  res.json({
    project: 'QX AI TRADER',
    status: 'online',
    mode: 'wallet-connect-and-balance',
    realTradingEnabled: false,
    walletConnection: true,
    balanceReading: true,
    networks: ['Solana', 'BNB Chain'],
    fees: { buy: 0.50, sell: 0.50, unit: 'percent' },
    feeWallets: OWNER_FEE_WALLETS,
    notice: 'Wallet connection and balance reading only. No live orders or fee transfers are enabled.'
  });
});

app.get('/api/wallet/solana/:address', async (req, res) => {
  const address = req.params.address;
  if (!validSolanaAddress(address)) return res.status(400).json({ error: 'INVALID_SOLANA_ADDRESS' });
  try {
    const result = await rpcRequest(SOLANA_RPC_URL, 'getBalance', [address, { commitment: 'confirmed' }]);
    res.set('Cache-Control', 'no-store');
    res.json({ network: 'Solana', address, lamports: result.value, balance: result.value / 1e9, unit: 'SOL' });
  } catch (error) {
    res.status(502).json({ error: 'SOLANA_RPC_UNAVAILABLE', message: error.message });
  }
});

app.get('/api/wallet/bsc/:address', async (req, res) => {
  const address = req.params.address;
  if (!validEvmAddress(address)) return res.status(400).json({ error: 'INVALID_BSC_ADDRESS' });
  try {
    const result = await rpcRequest(BSC_RPC_URL, 'eth_getBalance', [address, 'latest']);
    const wei = BigInt(result);
    const whole = wei / 10n ** 18n;
    const fraction = wei % 10n ** 18n;
    const balance = `${whole}.${fraction.toString().padStart(18, '0').replace(/0+$/, '') || '0'}`;
    res.set('Cache-Control', 'no-store');
    res.json({ network: 'BNB Chain', chainId: 56, address, balance, unit: 'BNB' });
  } catch (error) {
    res.status(502).json({ error: 'BSC_RPC_UNAVAILABLE', message: error.message });
  }
});

app.get('/api/config/public', (_req, res) => {
  res.json({
    networks: {
      solana: { name: 'Solana Mainnet', feeWallet: OWNER_FEE_WALLETS.solana },
      bsc: { name: 'BNB Smart Chain', chainId: 56, feeWallet: OWNER_FEE_WALLETS.bsc }
    },
    platformFees: { buyPercent: 0.50, sellPercent: 0.50 },
    liveTradingEnabled: false
  });
});

app.get('/', (_req, res, next) => {
  res.sendFile(path.join(__dirname, 'index.html'), error => {
    if (error) next(error);
  });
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
  console.log(`QX AI TRADER server listening on port ${PORT}`);
  console.log('Wallet connection and balance endpoints are enabled. Live trading remains disabled.');
});
