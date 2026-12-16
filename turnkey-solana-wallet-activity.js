'use strict';

const crypto = require('node:crypto');
const { PublicKey } = require('@solana/web3.js');

const SOLANA_ACCOUNT = Object.freeze({
  curve: 'CURVE_ED25519',
  pathFormat: 'PATH_FORMAT_BIP32',
  path: "m/44'/501'/0'/0'",
  addressFormat: 'ADDRESS_FORMAT_SOLANA',
  name: 'QX Solana'
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function buildSolanaWalletCreateParams(ownerWallet) {
  if (typeof ownerWallet !== 'string') fail('MANAGED_WALLET_OWNER_INVALID');
  try { new PublicKey(ownerWallet); } catch (_) { fail('MANAGED_WALLET_OWNER_INVALID'); }
  const ownerTag = crypto.createHash('sha256').update(ownerWallet).digest('hex').slice(0, 16);
  return Object.freeze({
    walletName: 'QX-SOL-' + ownerTag,
    accounts: [SOLANA_ACCOUNT],
    mnemonicLength: 12
  });
}

function extractSolanaWalletCreateResult(response, expectedOrganizationId) {
  const outer = response && response.activity;
  const activity = outer && outer.result && outer.result.activity
    ? outer.result.activity
    : outer;
  if (!activity || activity.status !== 'ACTIVITY_STATUS_COMPLETED' ||
      activity.type !== 'ACTIVITY_TYPE_CREATE_WALLET') {
    fail('TURNKEY_WALLET_CREATE_NOT_COMPLETED');
  }
  if (expectedOrganizationId && activity.organizationId !== expectedOrganizationId) {
    fail('TURNKEY_WALLET_CREATE_ORGANIZATION_MISMATCH');
  }
  const result = activity.result && activity.result.createWalletResult;
  if (!result || typeof result.walletId !== 'string' || !result.walletId.trim() ||
      !Array.isArray(result.addresses) || result.addresses.length !== 1 ||
      typeof result.addresses[0] !== 'string') {
    fail('TURNKEY_WALLET_CREATE_RESULT_INVALID');
  }
  try { new PublicKey(result.addresses[0]); } catch (_) { fail('TURNKEY_WALLET_CREATE_ADDRESS_INVALID'); }
  return Object.freeze({
    walletId: result.walletId,
    address: result.addresses[0],
    accountId: null,
    activityId: typeof activity.id === 'string' ? activity.id : null,
    organizationId: activity.organizationId
  });
}

module.exports = {
  SOLANA_ACCOUNT,
  buildSolanaWalletCreateParams,
  extractSolanaWalletCreateResult
};
