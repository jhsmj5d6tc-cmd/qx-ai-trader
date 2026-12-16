'use strict';

const assert = require('node:assert/strict');
const { createSolanaAdapter, encodeBase58 } = require('./adapters/solana');

const wallet = '11111111111111111111111111111111';
const signatureBytes = Buffer.alloc(64, 7);
const signature = encodeBase58(signatureBytes);

class FakeTurnkey {
  constructor(config) { this.config = config; }
  apiClient() { return { fake: true }; }
}
class FakeTurnkeySigner {
  constructor(config) { this.config = config; }
  async signTransaction(transaction, address) {
    assert.equal(address, wallet);
    transaction.signatures = [signatureBytes];
    return transaction;
  }
}
class FakeConnection {
  constructor(url, commitment) { this.url = url; this.commitment = commitment; this.sent = null; }
  async isBlockhashValid() { return { value: true }; }
  async sendRawTransaction(bytes) { this.sent = bytes; return signature; }
  async confirmTransaction(sig) { assert.equal(sig, signature); return { value: { err: null } }; }
  async getSignatureStatuses() { return { value: [{ err: null, confirmationStatus: 'finalized' }] }; }
}
class FakeVersionedTransaction {
  static deserialize(bytes) {
    if (bytes.toString() !== 'unsigned transaction test data') throw new Error('not versioned');
    return { message: { recentBlockhash: '11111111111111111111111111111111', staticAccountKeys: [{ toBase58: () => wallet }, { toBase58: () => '11111111111111111111111111111111' }], compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [], data: Buffer.alloc(0) }], isAccountSigner(index) { return index === 0; }, isAccountWritable(index) { return index === 0; } }, signatures: [], serialize() { return Buffer.from('signed-tx'); } };
  }
}
class FakeTransaction {
  static from() { throw new Error('not legacy'); }
}

class FakeEmptyInstructionsVersionedTransaction {
  static deserialize() {
    return {
      message: {
        recentBlockhash: '11111111111111111111111111111111',
        staticAccountKeys: [{ toBase58: () => wallet }],
        compiledInstructions: [],
        isAccountSigner(index) { return index === 0; },
        isAccountWritable(index) { return index === 0; }
      },
      signatures: [],
      serialize() { return Buffer.from('signed-tx'); }
    };
  }
}
class FakeMissingLookupConnection extends FakeConnection {
  async getAddressLookupTable() { return { value: null }; }
}
class FakePublicKey {
  constructor(value) { this.value = value; }
}
class FakeLookupVersionedTransaction {
  static deserialize() {
    return {
      message: {
        recentBlockhash: '11111111111111111111111111111111',
        staticAccountKeys: [{ toBase58: () => wallet }],
        addressTableLookups: [{ accountKey: 'lookup-table-address' }]
      },
      signatures: [],
      serialize() { return Buffer.from('signed-tx'); }
    };
  }
}

class FakeLegacyTransaction {
  static from() {
    return {
      feePayer: { toBase58: () => wallet },
      recentBlockhash: '11111111111111111111111111111111',
      instructions: [{ programId: { toBase58: () => wallet }, keys: [], data: Buffer.alloc(0) }],
      signature: null,
      signatures: [{ signature: null }],
      serialize() { return Buffer.from('signed-legacy-transaction'); }
    };
  }
}
class FakeLegacySigner {
  constructor(config) { this.config = config; }
  async signTransaction(transaction, address) {
    assert.equal(address, wallet);
    transaction.signatures[0].signature = signatureBytes;
    transaction.signature = signatureBytes;
    return transaction;
  }
}

async function main() {
  assert.equal(encodeBase58(Buffer.alloc(32)), '1'.repeat(32));
  assert.equal(encodeBase58(signatureBytes), signature);

  const env = {
    TURNKEY_ORGANIZATION_ID: 'org-test',
    TURNKEY_API_PUBLIC_KEY: 'public-test',
    TURNKEY_API_PRIVATE_KEY: 'private-test',
    QX_SOLANA_CLUSTER: 'devnet',
    QX_TURNKEY_SIGNING_ENABLED: 'true'
  };
  const connection = new FakeConnection('https://api.devnet.solana.com', 'confirmed');
  let inspectedVersionedMessage = null;
  const adapter = createSolanaAdapter({
    env,
    Turnkey: FakeTurnkey,
    TurnkeySigner: FakeTurnkeySigner,
    Connection: FakeConnection,
    VersionedTransaction: FakeVersionedTransaction,
    Transaction: FakeTransaction,
    connection,
    validateTransactionPolicy: async context => {
      inspectedVersionedMessage = context.inspection;
      return { allowed: true };
    }
  });

  const prepared = await adapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: wallet })
  });
  assert.equal(inspectedVersionedMessage.accountKeys[0].address, wallet);
  assert.equal(inspectedVersionedMessage.accountKeys[0].signer, true);
  assert.equal(inspectedVersionedMessage.instructions.length, 1);
  assert.equal(inspectedVersionedMessage.instructions[0].programId, wallet);
  assert.equal(inspectedVersionedMessage.addressLookupTableCount, 0);
  assert.equal(prepared.txSignature, signature);
  assert.equal(prepared.serializedTransaction, Buffer.from('signed-tx').toString('base64'));

  const legacyAdapter = createSolanaAdapter({
    env,
    Turnkey: FakeTurnkey,
    TurnkeySigner: FakeLegacySigner,
    Connection: FakeConnection,
    VersionedTransaction: FakeVersionedTransaction,
    Transaction: FakeLegacyTransaction,
    connection,
    validateTransactionPolicy: async () => ({ allowed: true })
  });
  const legacyPrepared = await legacyAdapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('legacy transaction fixture bytes').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: wallet })
  });
  assert.equal(legacyPrepared.txSignature, signature);
  assert.equal(legacyPrepared.serializedTransaction, Buffer.from('signed-legacy-transaction').toString('base64'));

  assert.throws(() => createSolanaAdapter({
    env,
    Turnkey: FakeTurnkey, TurnkeySigner: FakeTurnkeySigner,
    Connection: FakeConnection, VersionedTransaction: FakeVersionedTransaction,
    Transaction: FakeTransaction, connection
  }), /SOLANA_TRANSACTION_POLICY_VALIDATOR_UNAVAILABLE/);


  const emptyInstructionsAdapter = createSolanaAdapter({
    env, Turnkey: FakeTurnkey, TurnkeySigner: FakeTurnkeySigner,
    Connection: FakeConnection, VersionedTransaction: FakeEmptyInstructionsVersionedTransaction,
    Transaction: FakeTransaction, connection,
    validateTransactionPolicy: async () => ({ allowed: true })
  });
  await assert.rejects(() => emptyInstructionsAdapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: wallet })
  }), /SOLANA_TRANSACTION_INSTRUCTIONS_MISSING/);

  const lookupAdapter = createSolanaAdapter({
    env,
    Turnkey: FakeTurnkey,
    TurnkeySigner: FakeTurnkeySigner,
    Connection: FakeMissingLookupConnection,
    VersionedTransaction: FakeLookupVersionedTransaction,
    Transaction: FakeTransaction,
    PublicKey: FakePublicKey,
    connection: new FakeMissingLookupConnection('https://api.devnet.solana.com', 'confirmed'),
    validateTransactionPolicy: async () => ({ allowed: true })
  });
  await assert.rejects(() => lookupAdapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: wallet })
  }), /SOLANA_ADDRESS_LOOKUP_TABLE_UNAVAILABLE/);

  const sent = await adapter.broadcast(prepared.serializedTransaction);
  assert.equal(sent.signature, signature);
  const confirmed = await adapter.confirm(signature);
  assert.equal(confirmed.verified, true);
  assert.equal(confirmed.status, 'finalized');

  await assert.rejects(() => adapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: 'wrong-wallet' },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: 'wrong-wallet' })
  }), /FEE_PAYER_SESSION_WALLET_MISMATCH/);

  await assert.rejects(() => adapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: 'different-wallet-address' })
  }), /TURNKEY_SESSION_WALLET_IDENTITY_MISMATCH/);

  const disabledAdapter = createSolanaAdapter({
    env: { ...env, QX_TURNKEY_SIGNING_ENABLED: 'false' },
    Turnkey: FakeTurnkey, TurnkeySigner: FakeTurnkeySigner,
    Connection: FakeConnection, VersionedTransaction: FakeVersionedTransaction,
    Transaction: FakeTransaction, connection
  });
  await assert.rejects(() => disabledAdapter.prepareAndSign({
    job: { network: 'solana', unsignedTransaction: Buffer.from('unsigned transaction test data').toString('base64') },
    session: { wallet_address: wallet },
    sessionSecret: JSON.stringify({ provider: 'turnkey', walletId: 'wallet-test', walletAddress: wallet })
  }), /TURNKEY_SIGNING_DISABLED/);

  await assert.rejects(() => disabledAdapter.broadcast(Buffer.from('arbitrary transaction').toString('base64')),
    /TURNKEY_BROADCAST_DISABLED/);

  assert.throws(() => createSolanaAdapter({ env: { ...env, QX_SOLANA_CLUSTER: 'mainnet' }, Turnkey: FakeTurnkey, TurnkeySigner: FakeTurnkeySigner, Connection: FakeConnection, VersionedTransaction: FakeVersionedTransaction, Transaction: FakeTransaction, connection }), /MAINNET_DISABLED/);

  console.log('QX Solana adapter tests: 14 assertions passed');
}

main().catch(error => {
  console.error('QX Solana adapter tests FAILED');
  console.error(error);
  process.exitCode = 1;
});
