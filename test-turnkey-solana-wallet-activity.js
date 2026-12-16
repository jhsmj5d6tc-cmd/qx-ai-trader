'use strict';

const assert = require('node:assert/strict');
const {
  SOLANA_ACCOUNT,
  buildSolanaWalletCreateParams,
  extractSolanaWalletCreateResult
} = require('./turnkey-solana-wallet-activity');

const ownerWallet = '11111111111111111111111111111112';
const address = 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh';

function completedResponse(overrides = {}) {
  const inner = {
    id: 'activity-123',
    status: 'ACTIVITY_STATUS_COMPLETED',
    type: 'ACTIVITY_TYPE_CREATE_WALLET',
    organizationId: 'org-123',
    result: {
      createWalletResult: {
        walletId: 'wallet-123',
        addresses: [address]
      }
    },
    ...overrides
  };
  return {
    activity: {
      id: 'outer-activity',
      status: 'ACTIVITY_STATUS_COMPLETED',
      type: 'ACTIVITY_TYPE_CREATE_WALLET',
      organizationId: 'org-123',
      result: { activity: inner }
    }
  };
}

function main() {
  const params = buildSolanaWalletCreateParams(ownerWallet);
  assert.equal(params.accounts.length, 1);
  assert.deepEqual(params.accounts[0], SOLANA_ACCOUNT);
  assert.equal(params.accounts[0].curve, 'CURVE_ED25519');
  assert.equal(params.accounts[0].pathFormat, 'PATH_FORMAT_BIP32');
  assert.equal(params.accounts[0].path, "m/44'/501'/0'/0'");
  assert.equal(params.accounts[0].addressFormat, 'ADDRESS_FORMAT_SOLANA');
  assert.equal(params.walletName, buildSolanaWalletCreateParams(ownerWallet).walletName);
  assert.notEqual(params.walletName, buildSolanaWalletCreateParams('11111111111111111111111111111113').walletName);
  assert.throws(() => buildSolanaWalletCreateParams('not-a-wallet'), /MANAGED_WALLET_OWNER_INVALID/);

  const sdkCreated = extractSolanaWalletCreateResult({
    walletId: 'sdk-wallet-456',
    addresses: [address]
  }, 'org-123');
  assert.equal(sdkCreated.walletId, 'sdk-wallet-456');
  assert.equal(sdkCreated.address, address);
  assert.equal(sdkCreated.organizationId, 'org-123');

  const created = extractSolanaWalletCreateResult(completedResponse(), 'org-123');
  assert.equal(created.walletId, 'wallet-123');
  assert.equal(created.address, address);
  assert.equal(created.accountId, null);
  assert.equal(created.activityId, 'activity-123');
  assert.throws(() => extractSolanaWalletCreateResult(completedResponse({ status: 'ACTIVITY_STATUS_PENDING' }), 'org-123'),
    /TURNKEY_WALLET_CREATE_NOT_COMPLETED/);
  assert.throws(() => extractSolanaWalletCreateResult(completedResponse({ organizationId: 'other-org' }), 'org-123'),
    /TURNKEY_WALLET_CREATE_ORGANIZATION_MISMATCH/);
  assert.throws(() => extractSolanaWalletCreateResult(completedResponse({
    result: { createWalletResult: { walletId: 'wallet-123', addresses: [address, address] } }
  }), 'org-123'), /TURNKEY_WALLET_CREATE_RESULT_INVALID/);
  assert.throws(() => extractSolanaWalletCreateResult(completedResponse({
    result: { createWalletResult: { walletId: 'wallet-123', addresses: ['invalid'] } }
  }), 'org-123'), /TURNKEY_WALLET_CREATE_ADDRESS_INVALID/);

  console.log('Turnkey Solana wallet activity tests passed');
}

try { main(); } catch (error) {
  console.error('Turnkey Solana wallet activity tests FAILED');
  console.error(error);
  process.exitCode = 1;
}
