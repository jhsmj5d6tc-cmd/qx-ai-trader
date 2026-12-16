'use strict';

const { PublicKey, VersionedTransaction } = require('@solana/web3.js');

const MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET_CAIP2 = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

function requiredEnv(env, name) {
  const value = env[name];
  if (typeof value !== 'string' || !value.trim()) {
    const error = new Error('MISSING_TURNKEY_CONFIG_' + name);
    error.code = error.message;
    throw error;
  }
  return value.trim();
}

function getTurnkeyConfig(env = process.env, walletAddressOverride = null) {
  const organizationId = requiredEnv(env, 'TURNKEY_ORGANIZATION_ID');
  const apiPublicKey = requiredEnv(env, 'TURNKEY_API_PUBLIC_KEY');
  const apiPrivateKey = requiredEnv(env, 'TURNKEY_API_PRIVATE_KEY');
  const walletAddress = typeof walletAddressOverride === 'string' && walletAddressOverride.trim()
    ? walletAddressOverride.trim()
    : requiredEnv(env, 'TURNKEY_SOLANA_WALLET_ADDRESS');
  const network = (env.TURNKEY_SOLANA_NETWORK || 'mainnet').trim().toLowerCase();
  if (!['mainnet', 'devnet'].includes(network)) {
    throw new Error('INVALID_TURNKEY_SOLANA_NETWORK');
  }
  try { new PublicKey(walletAddress); } catch (_) {
    throw new Error('INVALID_TURNKEY_SOLANA_WALLET_ADDRESS');
  }
  if (!/^[0-9a-f]+$/i.test(apiPublicKey) || !/^[0-9a-f]+$/i.test(apiPrivateKey)) {
    throw new Error('INVALID_TURNKEY_API_KEY_HEX');
  }
  return Object.freeze({
    organizationId,
    apiPublicKey,
    apiPrivateKey,
    walletAddress,
    caip2: network === 'mainnet' ? MAINNET_CAIP2 : DEVNET_CAIP2
  });
}

function assertExpectedUnsignedTransaction(transaction, walletAddress) {
  if (!(transaction instanceof VersionedTransaction)) {
    throw new Error('TURNKEY_EXPECTED_VERSIONED_TRANSACTION');
  }
  const message = transaction.message;
  if (!message || message.header.numRequiredSignatures !== 1 ||
      message.staticAccountKeys[0].toBase58() !== walletAddress) {
    throw new Error('TURNKEY_UNEXPECTED_SIGNER_OR_FEE_PAYER');
  }
  if (transaction.signatures.some(signature => signature.some(byte => byte !== 0))) {
    throw new Error('TURNKEY_TRANSACTION_MUST_BE_UNSIGNED');
  }
}

async function createTurnkeySolanaSigner({
  env = process.env,
  walletAddress = null,
  sdk = null,
  signerClass = null
} = {}) {
  // walletAddress must come from the authenticated user's server-side managed-wallet
  // registry. Never pass a browser/request-body address into this function.
  const config = getTurnkeyConfig(env, walletAddress);
  let Turnkey = sdk;
  let TurnkeySigner = signerClass;
  if (!Turnkey || !TurnkeySigner) {
    const sdkModule = await import('@turnkey/sdk-server');
    const signerModule = await import('@turnkey/solana');
    Turnkey = Turnkey || sdkModule.Turnkey;
    TurnkeySigner = TurnkeySigner || signerModule.TurnkeySigner;
  }
  if (typeof Turnkey !== 'function' || typeof TurnkeySigner !== 'function') {
    throw new Error('TURNKEY_SDK_EXPORTS_UNAVAILABLE');
  }
  const turnkey = new Turnkey({
    apiBaseUrl: 'https://api.turnkey.com',
    apiPublicKey: config.apiPublicKey,
    apiPrivateKey: config.apiPrivateKey,
    defaultOrganizationId: config.organizationId
  });
  const client = turnkey.apiClient();
  const signer = new TurnkeySigner({ client, organizationId: config.organizationId });

  return Object.freeze({
    walletAddress: config.walletAddress,
    caip2: config.caip2,
    async signVersionedTransaction(transaction) {
      assertExpectedUnsignedTransaction(transaction, config.walletAddress);
      const signed = await signer.signTransaction(transaction, config.walletAddress, config.organizationId);
      if (!(signed instanceof VersionedTransaction) ||
          signed.message.staticAccountKeys[0].toBase58() !== config.walletAddress ||
          signed.signatures.length !== 1 ||
          signed.signatures[0].every(byte => byte === 0)) {
        throw new Error('TURNKEY_SIGNED_TRANSACTION_INVALID');
      }
      return signed;
    }
  });
}

module.exports = {
  MAINNET_CAIP2,
  DEVNET_CAIP2,
  getTurnkeyConfig,
  assertExpectedUnsignedTransaction,
  createTurnkeySolanaSigner
};
