'use strict';

const assert = require('node:assert/strict');
const { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
const {
  getTurnkeyConfig,
  assertExpectedUnsignedTransaction,
  createTurnkeySolanaSigner,
  MAINNET_CAIP2,
  DEVNET_CAIP2
} = require('./turnkey-solana-signer');

const wallet = 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh';
const env = {
  TURNKEY_ORGANIZATION_ID: 'ee917997-ee56-437c-9e95-b670541ae573',
  TURNKEY_API_PUBLIC_KEY: 'a'.repeat(66),
  TURNKEY_API_PRIVATE_KEY: 'b'.repeat(64),
  TURNKEY_SOLANA_WALLET_ADDRESS: wallet,
  TURNKEY_SOLANA_NETWORK: 'mainnet'
};
let passed = 0;
function test(fn, message) { fn(); passed++; console.log('ok', message); }
function makeUnsigned(address = wallet) {
  const message = new TransactionMessage({
    payerKey: new PublicKey(address),
    recentBlockhash: '11111111111111111111111111111111',
    instructions: [SystemProgram.transfer({
      fromPubkey: new PublicKey(address),
      toPubkey: new PublicKey('11111111111111111111111111111112'),
      lamports: 1
    })]
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

async function main() {
  test(() => {
    const config = getTurnkeyConfig(env);
    assert.equal(config.walletAddress, wallet);
    assert.equal(config.caip2, MAINNET_CAIP2);
  }, 'valid mainnet configuration');

  test(() => {
    assert.equal(DEVNET_CAIP2, 'solana:EtWTRABZaY6iMfeYKouRu166VU2qa1wcaWoxPkrZBG');
    assert.equal(getTurnkeyConfig({ ...env, TURNKEY_SOLANA_NETWORK: 'devnet' }).caip2, DEVNET_CAIP2);
  }, "devnet CAIP-2 matches Turnkey's official Solana Devnet identifier");

  test(() => {
    const secondWallet = '11111111111111111111111111111112';
    const config = getTurnkeyConfig(env, secondWallet);
    assert.equal(config.walletAddress, secondWallet);
    assert.equal(config.caip2, MAINNET_CAIP2);
  }, 'supports a wallet address selected from the server-side user registry');

  test(() => {
    assert.throws(() => getTurnkeyConfig({ ...env, TURNKEY_API_PRIVATE_KEY: '' }), /MISSING_TURNKEY_CONFIG/);
    assert.throws(() => getTurnkeyConfig({ ...env, TURNKEY_SOLANA_NETWORK: 'testnet' }), /INVALID_TURNKEY_SOLANA_NETWORK/);
    assert.throws(() => getTurnkeyConfig({ ...env, TURNKEY_SOLANA_WALLET_ADDRESS: 'bad' }), /INVALID_TURNKEY_SOLANA_WALLET_ADDRESS/);
  }, 'rejects incomplete or invalid configuration');

  test(() => assertExpectedUnsignedTransaction(makeUnsigned(), wallet), 'accepts unsigned V0 tx for expected wallet');

  test(() => {
    assert.throws(() => assertExpectedUnsignedTransaction(makeUnsigned('11111111111111111111111111111112'), wallet),
      /TURNKEY_UNEXPECTED_SIGNER_OR_FEE_PAYER/);
    const legacyLike = { message: makeUnsigned().message };
    assert.throws(() => assertExpectedUnsignedTransaction(legacyLike, wallet), /TURNKEY_EXPECTED_VERSIONED_TRANSACTION/);
  }, 'rejects unexpected fee payer and non-versioned tx');

  const calls = [];
  class FakeTurnkey {
    constructor(input) { calls.push(['constructor', input]); }
    apiClient() { return { marker: true }; }
  }
  class FakeSigner {
    constructor(input) { calls.push(['signer', input]); }
    async signTransaction(tx, address, org) {
      calls.push(['sign', address, org]);
      tx.signatures[0] = new Uint8Array(64).fill(7);
      return tx;
    }
  }
  const remote = await createTurnkeySolanaSigner({ env, sdk: FakeTurnkey, signerClass: FakeSigner });
  const signed = await remote.signVersionedTransaction(makeUnsigned());
  assert.equal(signed.signatures[0][0], 7);
  assert.equal(calls.filter(x => x[0] === 'sign').length, 1);
  passed++;
  console.log('ok remote signer uses configured wallet and org');

  const secondWallet = '11111111111111111111111111111112';
  const secondRemote = await createTurnkeySolanaSigner({ env, walletAddress: secondWallet, sdk: FakeTurnkey, signerClass: FakeSigner });
  const secondSigned = await secondRemote.signVersionedTransaction(makeUnsigned(secondWallet));
  assert.equal(secondSigned.signatures[0][0], 7);
  assert.equal(secondRemote.walletAddress, secondWallet);
  passed++;
  console.log('ok remote signer signs a second user wallet without changing the global environment');

  await assert.rejects(() => remote.signVersionedTransaction(makeUnsigned(secondWallet)),
    /TURNKEY_UNEXPECTED_SIGNER_OR_FEE_PAYER/);
  passed++;
  console.log('ok remote signer refuses wallet substitution');

  console.log('Turnkey Solana signer tests:', passed, 'passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
