'use strict';

const assert = require('node:assert/strict');
const {
  normalizeManagedWalletRow,
  createManagedWalletResolver
} = require('./managed-wallet-registry');

const ownerWallet = '11111111111111111111111111111112';
const row = {
  owner_wallet: ownerWallet,
  network: 'solana',
  signer_provider: 'turnkey',
  turnkey_wallet_id: 'wallet-123',
  turnkey_account_id: 'account-123',
  public_address: 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh',
  status: 'active'
};

async function main() {
  const normalized = normalizeManagedWalletRow(row, ownerWallet);
  assert.equal(normalized.ownerWallet, ownerWallet);
  assert.equal(normalized.walletId, 'wallet-123');
  assert.equal(normalized.address, row.public_address);
  assert.throws(() => normalizeManagedWalletRow({ ...row, owner_wallet: '11111111111111111111111111111113' }, ownerWallet),
    /MANAGED_WALLET_OWNERSHIP_OR_STATUS_INVALID/);
  assert.throws(() => normalizeManagedWalletRow({ ...row, status: 'provisioning' }, ownerWallet),
    /MANAGED_WALLET_OWNERSHIP_OR_STATUS_INVALID/);
  assert.throws(() => normalizeManagedWalletRow({ ...row, public_address: 'not-a-solana-address' }, ownerWallet),
    /MANAGED_WALLET_ADDRESS_INVALID/);
  assert.throws(() => normalizeManagedWalletRow({ ...row, signer_provider: 'local' }, ownerWallet),
    /MANAGED_WALLET_OWNERSHIP_OR_STATUS_INVALID/);
  assert.throws(() => normalizeManagedWalletRow({ ...row, owner_wallet: 'not-a-wallet-address' }, 'not-a-wallet-address'),
    /MANAGED_WALLET_OWNER_ADDRESS_INVALID/);

  const calls = [];
  const resolver = createManagedWalletResolver({
    rpc: {
      async call(name, args) {
        calls.push({ name, args });
        return [row];
      }
    },
    async createSigner({ walletAddress }) {
      return {
        walletAddress,
        async signVersionedTransaction(tx) { return tx; }
      };
    }
  });
  const wallet = await resolver.resolveForJob({ ownerWallet, network: 'solana' });
  assert.equal(wallet.ownerWallet, ownerWallet);
  assert.equal(wallet.address, row.public_address);
  assert.equal(wallet.signer.walletAddress, row.public_address);
  assert.deepEqual(calls, [{
    name: 'qx_managed_wallet_get_for_execution',
    args: { p_owner_wallet: ownerWallet, p_network: 'solana' }
  }]);

  const wrongSigner = createManagedWalletResolver({
    rpc: { async call() { return [row]; } },
    async createSigner() {
      return { walletAddress: '11111111111111111111111111111113', async signVersionedTransaction(tx) { return tx; } };
    }
  });
  await assert.rejects(() => wrongSigner.resolveForJob({ ownerWallet, network: 'solana' }),
    /MANAGED_WALLET_SIGNER_ADDRESS_MISMATCH/);

  const ambiguous = createManagedWalletResolver({
    rpc: { async call() { return [row, row]; } },
    async createSigner() { throw new Error('must not create signer for ambiguous rows'); }
  });
  await assert.rejects(() => ambiguous.resolveForJob({ ownerWallet, network: 'solana' }),
    /MANAGED_WALLET_RESULT_AMBIGUOUS/);

  console.log('Managed wallet registry tests passed');
}

main().catch(error => {
  console.error('Managed wallet registry tests FAILED');
  console.error(error);
  process.exitCode = 1;
});
