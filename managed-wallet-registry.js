'use strict';

const { PublicKey } = require('@solana/web3.js');

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function normalizeManagedWalletRow(row, expectedOwnerWallet, expectedNetwork = 'solana') {
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('MANAGED_WALLET_NOT_FOUND');
  if (typeof expectedOwnerWallet !== 'string' || !expectedOwnerWallet.trim() ||
      row.owner_wallet !== expectedOwnerWallet || row.network !== expectedNetwork ||
      row.signer_provider !== 'turnkey' || row.status !== 'active') {
    fail('MANAGED_WALLET_OWNERSHIP_OR_STATUS_INVALID');
  }
  try { new PublicKey(expectedOwnerWallet); } catch (_) { fail('MANAGED_WALLET_OWNER_ADDRESS_INVALID'); }
  if (typeof row.turnkey_wallet_id !== 'string' || !row.turnkey_wallet_id.trim() ||
      row.turnkey_wallet_id.length > 200) fail('MANAGED_WALLET_TURNKEY_ID_INVALID');
  if (row.turnkey_account_id !== null && row.turnkey_account_id !== undefined &&
      (typeof row.turnkey_account_id !== 'string' || row.turnkey_account_id.length > 200)) {
    fail('MANAGED_WALLET_ACCOUNT_ID_INVALID');
  }
  if (typeof row.public_address !== 'string') fail('MANAGED_WALLET_ADDRESS_INVALID');
  try { new PublicKey(row.public_address); } catch (_) { fail('MANAGED_WALLET_ADDRESS_INVALID'); }

  return Object.freeze({
    ownerWallet: row.owner_wallet,
    network: row.network,
    provider: row.signer_provider,
    walletId: row.turnkey_wallet_id,
    accountId: row.turnkey_account_id || null,
    address: row.public_address
  });
}

function createManagedWalletResolver({ rpc, createSigner }) {
  if (!rpc || typeof rpc.call !== 'function' || typeof createSigner !== 'function') {
    throw new Error('MANAGED_WALLET_RESOLVER_CONFIG_INVALID');
  }

  return Object.freeze({
    async resolveForJob(job) {
      if (!job || typeof job.ownerWallet !== 'string' || !job.ownerWallet.trim()) {
        fail('MANAGED_WALLET_JOB_OWNER_REQUIRED');
      }
      const network = String(job.network || '').toLowerCase();
      if (network !== 'solana') fail('MANAGED_WALLET_NETWORK_UNSUPPORTED');

      const result = await rpc.call('qx_managed_wallet_get_for_execution', {
        p_owner_wallet: job.ownerWallet,
        p_network: network
      });
      const rows = Array.isArray(result) ? result : result ? [result] : [];
      if (rows.length !== 1) fail(rows.length ? 'MANAGED_WALLET_RESULT_AMBIGUOUS' : 'MANAGED_WALLET_NOT_FOUND');

      const wallet = normalizeManagedWalletRow(rows[0], job.ownerWallet, network);
      const signer = await createSigner({ walletAddress: wallet.address });
      if (!signer || signer.walletAddress !== wallet.address ||
          typeof signer.signVersionedTransaction !== 'function') {
        fail('MANAGED_WALLET_SIGNER_ADDRESS_MISMATCH');
      }
      return Object.freeze({ ...wallet, signer });
    }
  });
}

module.exports = { normalizeManagedWalletRow, createManagedWalletResolver };
