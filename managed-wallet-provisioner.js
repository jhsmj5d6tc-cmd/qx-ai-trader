'use strict';

const {
  buildSolanaWalletCreateParams,
  extractSolanaWalletCreateResult
} = require('./turnkey-solana-wallet-activity');

function firstRow(value) {
  return Array.isArray(value) ? value[0] : value;
}

function createManagedWalletProvisioner({ rpc, createWallet, organizationId }) {
  if (!rpc || typeof rpc.call !== 'function' || typeof createWallet !== 'function' ||
      typeof organizationId !== 'string' || !organizationId.trim()) {
    throw new Error('MANAGED_WALLET_PROVISIONER_CONFIG_INVALID');
  }

  return Object.freeze({
    async provision(ownerWallet) {
      const params = buildSolanaWalletCreateParams(ownerWallet);
      const claim = firstRow(await rpc.call('qx_managed_wallet_provision_claim', {
        p_owner_wallet: ownerWallet,
        p_wallet_name: params.walletName
      }));
      if (!claim || typeof claim.status !== 'string') {
        throw new Error('MANAGED_WALLET_PROVISION_CLAIM_INVALID');
      }
      if (claim.status === 'active') {
        return Object.freeze({
          status: 'active',
          address: claim.address,
          existing: true
        });
      }
      if (claim.status === 'creating') {
        return Object.freeze({ status: 'in_progress' });
      }
      if (claim.status === 'uncertain') {
        return Object.freeze({ status: 'reconciliation_required' });
      }
      if (claim.status !== 'claimed') {
        throw new Error('MANAGED_WALLET_PROVISION_CLAIM_REJECTED');
      }

      let created;
      try {
        const response = await createWallet(params);
        created = extractSolanaWalletCreateResult(response, organizationId);
      } catch (error) {
        await rpc.call('qx_managed_wallet_provision_mark_uncertain', {
          p_owner_wallet: ownerWallet,
          p_error_code: error && (error.code || error.message) || 'TURNKEY_CREATE_OUTCOME_UNKNOWN'
        }).catch(() => null);
        throw new Error('TURNKEY_WALLET_CREATE_OUTCOME_UNCERTAIN');
      }

      try {
        const registered = firstRow(await rpc.call('qx_managed_wallet_register', {
          p_owner_wallet: ownerWallet,
          p_turnkey_wallet_id: created.walletId,
          p_turnkey_account_id: created.accountId,
          p_public_address: created.address
        }));
        if (!registered || registered.status !== 'active' ||
            registered.ownerWallet !== ownerWallet || registered.address !== created.address ||
            registered.walletId !== created.walletId) {
          throw new Error('MANAGED_WALLET_REGISTRATION_MISMATCH');
        }
        return Object.freeze({
          status: 'active',
          address: registered.address,
          existing: false
        });
      } catch (_) {
        await rpc.call('qx_managed_wallet_provision_mark_uncertain', {
          p_owner_wallet: ownerWallet,
          p_error_code: 'MANAGED_WALLET_REGISTRATION_AFTER_CREATE_FAILED'
        }).catch(() => null);
        throw new Error('MANAGED_WALLET_CREATED_REGISTRATION_UNCERTAIN');
      }
    }
  });
}

module.exports = { createManagedWalletProvisioner };
