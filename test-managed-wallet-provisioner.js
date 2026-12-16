'use strict';

const assert = require('node:assert/strict');
const { createManagedWalletProvisioner } = require('./managed-wallet-provisioner');

const ownerWallet = '11111111111111111111111111111112';
const address = 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh';

async function main() {
  const calls = [];
  const rpc = {
    async call(name, args) {
      calls.push({ name, args });
      if (name === 'qx_managed_wallet_provision_claim') return { status: 'claimed' };
      if (name === 'qx_managed_wallet_register') return {
        status: 'active', ownerWallet, walletId: 'wallet-123', address
      };
      throw new Error('unexpected rpc ' + name);
    }
  };
  let createParams;
  const provisioner = createManagedWalletProvisioner({
    rpc,
    organizationId: 'org-123',
    async createWallet(params) {
      createParams = params;
      return { walletId: 'wallet-123', addresses: [address] };
    }
  });
  const result = await provisioner.provision(ownerWallet);
  assert.equal(result.status, 'active');
  assert.equal(result.address, address);
  assert.equal(result.existing, false);
  assert.equal(createParams.accounts.length, 1);
  assert.equal(createParams.accounts[0].curve, 'CURVE_ED25519');
  assert.equal(createParams.accounts[0].addressFormat, 'ADDRESS_FORMAT_SOLANA');
  assert.equal(calls[0].name, 'qx_managed_wallet_provision_claim');
  assert.equal(calls[0].args.p_owner_wallet, ownerWallet);
  assert.equal(calls[1].name, 'qx_managed_wallet_register');
  assert.equal(calls[1].args.p_turnkey_wallet_id, 'wallet-123');
  assert.equal(calls[1].args.p_public_address, address);

  for (const [status, expected] of [
    ['active', 'active'],
    ['creating', 'in_progress'],
    ['uncertain', 'reconciliation_required']
  ]) {
    let created = false;
    const p = createManagedWalletProvisioner({
      organizationId: 'org-123',
      rpc: { async call() { return { status, address }; } },
      async createWallet() { created = true; return { walletId: 'w', addresses: [address] }; }
    });
    const response = await p.provision(ownerWallet);
    assert.equal(response.status, expected);
    assert.equal(created, false);
  }

  const failureCalls = [];
  const failed = createManagedWalletProvisioner({
    organizationId: 'org-123',
    rpc: { async call(name) { failureCalls.push(name); return { status: 'claimed' }; } },
    async createWallet() { throw new Error('Turnkey timeout'); }
  });
  await assert.rejects(() => failed.provision(ownerWallet), /TURNKEY_WALLET_CREATE_OUTCOME_UNCERTAIN/);
  assert.deepEqual(failureCalls, [
    'qx_managed_wallet_provision_claim',
    'qx_managed_wallet_provision_mark_uncertain'
  ]);

  const badRegisterCalls = [];
  const badRegister = createManagedWalletProvisioner({
    organizationId: 'org-123',
    rpc: { async call(name) {
      badRegisterCalls.push(name);
      if (name === 'qx_managed_wallet_provision_claim') return { status: 'claimed' };
      if (name === 'qx_managed_wallet_register') return { status: 'active', ownerWallet, walletId: 'other-wallet', address };
      return true;
    } },
    async createWallet() { return { walletId: 'wallet-123', addresses: [address] }; }
  });
  await assert.rejects(() => badRegister.provision(ownerWallet), /MANAGED_WALLET_CREATED_REGISTRATION_UNCERTAIN/);
  assert.equal(badRegisterCalls.at(-1), 'qx_managed_wallet_provision_mark_uncertain');

  console.log('Managed wallet provisioner tests passed');
}

main().catch(error => {
  console.error('Managed wallet provisioner tests FAILED');
  console.error(error);
  process.exitCode = 1;
});
