'use strict';

const assert = require('node:assert/strict');
const {
  PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction
} = require('@solana/web3.js');

process.env.SOLANA_RPC_URL = 'http://127.0.0.1:8899';
process.env.JUPITER_API_KEY = 'test-jupiter-key';
process.env.QX_FEE_WALLET_SOLANA = '11111111111111111111111111111113';
process.env.SOLANA_QX_FEE_SETTLEMENT_READY = 'true';
process.env.TURNKEY_ORGANIZATION_ID = 'ee917997-ee56-437c-9e95-b670541ae573';
process.env.TURNKEY_API_PUBLIC_KEY = 'ab'.repeat(32);
process.env.TURNKEY_API_PRIVATE_KEY = 'cd'.repeat(32);

const { JUPITER_V6_PROGRAM_ID } = require('./solana-jupiter-build');
const {
  createSolanaManagedAdapter
} = require('./adapters/solana');

const ownerWallet = '11111111111111111111111111111112';
const managedAddress = 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh';
const feeWallet = process.env.QX_FEE_WALLET_SOLANA;
const tokenMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const wsolMint = 'So11111111111111111111111111111111111111112';
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ataProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const owner = new PublicKey(managedAddress);
const wsol = new PublicKey(wsolMint);
const token = new PublicKey(tokenMint);
const tokenProgramKey = new PublicKey(tokenProgram);
const [wsolAta] = PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgramKey.toBuffer(), wsol.toBuffer()], ataProgram);
const [tokenAta] = PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgramKey.toBuffer(), token.toBuffer()], ataProgram);
const amount = '1000000';
const blockhash = '11111111111111111111111111111111';

function raw(ix) {
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: ix.data.toString('base64')
  };
}
function ataCreate(mint, ata) {
  return new TransactionInstruction({
    programId: ataProgram,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgramKey, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  });
}
function syncNative() {
  return new TransactionInstruction({
    programId: tokenProgramKey,
    keys: [{ pubkey: wsolAta, isSigner: false, isWritable: true }],
    data: Buffer.from([17])
  });
}
function closeWsol() {
  return new TransactionInstruction({
    programId: tokenProgramKey,
    keys: [
      { pubkey: wsolAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false }
    ],
    data: Buffer.from([9])
  });
}
function buildResponse() {
  return {
    inputMint: wsolMint,
    outputMint: tokenMint,
    inAmount: amount,
    outAmount: '2000000',
    otherAmountThreshold: '1900000',
    blockhashWithMetadata: {
      blockhash: Array.from(new PublicKey(blockhash).toBytes()),
      lastValidBlockHeight: 123
    },
    addressesByLookupTableAddress: {},
    computeBudgetInstructions: [],
    setupInstructions: [
      raw(ataCreate(wsol, wsolAta)),
      raw(ataCreate(token, tokenAta)),
      raw(SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsolAta, lamports: 1000000n })),
      raw(syncNative())
    ],
    swapInstruction: {
      programId: JUPITER_V6_PROGRAM_ID,
      accounts: [],
      data: '5RfLl3rjrSo='
    },
    cleanupInstruction: raw(closeWsol()),
    otherInstructions: [],
    tipInstruction: null
  };
}

async function main() {
  let signedSignature = null;
  let fetchedUrl = null;
  let tokenAccountLookupCount = 0;
  let rawTransaction = null;
  const connection = {
    async getTokenAccountsByOwner() {
      tokenAccountLookupCount++;
      return { value: [] };
    },
    async getAccountInfo() {
      return { owner: new PublicKey(tokenProgram) };
    },
    async getSlot() { return 5000; },
    async simulateTransaction() {
      return { value: { err: null, unitsConsumed: 100000 } };
    },
    async sendRawTransaction(bytes) {
      rawTransaction = Buffer.from(bytes);
      return signedSignature;
    },
    async getSignatureStatuses() {
      return { value: [{ confirmationStatus: 'finalized', confirmations: null, err: null, slot: 44 }] };
    },
    async getTransaction(signature) {
      const tx = VersionedTransaction.deserialize(rawTransaction);
      const keys = tx.message.staticAccountKeys.map(key => key.toBase58());
      const index = keys.indexOf(feeWallet);
      const preBalances = keys.map(() => 1000000);
      const postBalances = [...preBalances];
      postBalances[index] += 5000;
      return {
        slot: 44,
        transaction: { signatures: [signature], message: tx.message },
        meta: { err: null, preBalances, postBalances, loadedAddresses: { writable: [], readonly: [] }, preTokenBalances: [], postTokenBalances: [{ owner: managedAddress, mint: tokenMint, uiTokenAmount: { amount: '2000000' } }] }
      };
    }
  };
  const adapter = createSolanaManagedAdapter({
    rpcUrl: 'http://127.0.0.1:8899',
    jupiterApiKey: 'test-jupiter-key',
    feeWallet,
    connection,
    fetchImpl: async url => {
      const requested = String(url);
      if (requested.includes('/price/v3?')) {
        return {
          ok: true,
          async json() {
            return {
              [wsolMint]: {
                usdPrice: 150, decimals: 9, blockId: 4990,
                createdAt: new Date().toISOString()
              }
            };
          }
        };
      }
      fetchedUrl = requested;
      return { ok: true, async json() { return buildResponse(); } };
    }
  });
  const signer = {
    walletAddress: managedAddress,
    async signVersionedTransaction(tx) {
      tx.signatures[0] = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
      return tx;
    }
  };
  const prepared = await adapter.prepareAndSign({
    job: {
      ownerWallet, network: 'solana', executionMode: 'managed_wallet',
      platformFeeBps: 50, side: 'buy', tokenMint, amountRaw: amount, slippageBps: 50,
      notionalUsd: '0.15', maxTradeUsd: '100', budgetUsd: '500',
      notionalUsd: '1', notionalUsd: '0.15', notionalUsd: '1', maxTradeUsd: '100', budgetUsd: '500'
    },
    managedWallet: { ownerWallet, address: managedAddress },
    signer
  });
  signedSignature = prepared.txSignature;
  assert.equal(prepared.metadata.feeBps, 50);
  assert.equal(prepared.metadata.feeBaseAmountLamports, amount);
  assert.equal(prepared.metadata.feeAmountLamports, '5000');
  assert.equal(prepared.metadata.actualNotionalUsd, '0.15000000');
  assert.equal(prepared.metadata.maxTradeUsd, '100');
  assert.equal(prepared.metadata.budgetUsd, '500');
  assert.equal(prepared.metadata.ownerWallet, ownerWallet);
  assert.equal(prepared.metadata.walletAddress, managedAddress);
  assert.equal(tokenAccountLookupCount, 1);
  assert.ok(fetchedUrl.includes('wrapAndUnwrapSol=true'));
  assert.ok(fetchedUrl.includes('inputMint=' + encodeURIComponent(wsolMint)));
  const broadcast = await adapter.broadcast(prepared.serializedTransaction);
  assert.equal(broadcast.signature, prepared.txSignature);
  assert.ok(rawTransaction && rawTransaction.length > 0);

  const confirmation = await adapter.confirm(prepared.txSignature, {
    ownerWallet,
    prepareMetadata: prepared.metadata
  });
  assert.equal(confirmation.verified, true);
  assert.equal(confirmation.status, 'finalized');
  assert.equal(confirmation.receipt.feeSettled, true);
  assert.equal(confirmation.positionChange.tokenMint, tokenMint);
  assert.equal(confirmation.positionChange.side, 'buy');
  assert.equal(confirmation.positionChange.deltaRaw, '2000000');
  assert.equal(confirmation.positionChange.balanceRaw, '2000000');
  assert.equal(confirmation.feeSettlement.settled, true);
  assert.equal(confirmation.feeSettlement.feeAmount, '5000');
  assert.equal(confirmation.feeSettlement.feeMint, wsolMint);

  let sellSignature = null;
  let sellTransaction = null;
  let sellUrl = null;
  const sellConnection = {
    async getTokenAccountsByOwner(ownerAddress, filter) {
      assert.equal(ownerAddress.toBase58(), managedAddress);
      assert.equal(filter.mint.toBase58(), tokenMint);
      return { value: [{ pubkey: tokenAta }] };
    },
    async getAccountInfo() { return { owner: new PublicKey(tokenProgram) }; },
    async getSlot() { return 5000; },
    async simulateTransaction() { return { value: { err: null, unitsConsumed: 120000 } }; },
    async sendRawTransaction(bytes) { sellTransaction = Buffer.from(bytes); return sellSignature; },
    async getSignatureStatuses() {
      return { value: [{ confirmationStatus: 'finalized', confirmations: null, err: null, slot: 45 }] };
    },
    async getTransaction(signature) {
      const tx = VersionedTransaction.deserialize(sellTransaction);
      const keys = tx.message.staticAccountKeys.map(key => key.toBase58());
      const index = keys.indexOf(feeWallet);
      const preBalances = keys.map(() => 1000000);
      const postBalances = [...preBalances];
      postBalances[index] += 4500000;
      return {
        slot: 45,
        transaction: { signatures: [signature], message: tx.message },
        meta: { err: null, preBalances, postBalances, loadedAddresses: { writable: [], readonly: [] },
          preTokenBalances: [{ owner: managedAddress, mint: tokenMint, uiTokenAmount: { amount } }],
          postTokenBalances: [{ owner: managedAddress, mint: tokenMint, uiTokenAmount: { amount: '0' } }] }
      };
    }
  };
  const sellAdapter = createSolanaManagedAdapter({
    rpcUrl: 'http://127.0.0.1:8899',
    jupiterApiKey: 'test-jupiter-key',
    feeWallet,
    connection: sellConnection,
    fetchImpl: async url => {
      const requested = String(url);
      if (requested.includes('/price/v3?')) {
        return {
          ok: true,
          async json() {
            return {
              [tokenMint]: {
                usdPrice: 1, decimals: 6, blockId: 4990,
                createdAt: new Date().toISOString()
              }
            };
          }
        };
      }
      sellUrl = requested;
      return {
        ok: true,
        async json() {
          return {
            inputMint: tokenMint, outputMint: wsolMint,
            inAmount: amount, outAmount: '1000000000',
            otherAmountThreshold: '900000000',
            blockhashWithMetadata: {
              blockhash: Array.from(new PublicKey(blockhash).toBytes()),
              lastValidBlockHeight: 123
            },
            addressesByLookupTableAddress: {},
            computeBudgetInstructions: [], setupInstructions: [],
            swapInstruction: {
              programId: JUPITER_V6_PROGRAM_ID,
              accounts: [], data: '5RfLl3rjrSo='
            },
            cleanupInstruction: null, otherInstructions: [], tipInstruction: null
          };
        }
      };
    }
  });
  const preparedSell = await sellAdapter.prepareAndSign({
    job: {
      ownerWallet, network: 'solana', executionMode: 'managed_wallet',
      platformFeeBps: 50, side: 'sell', tokenMint, amountRaw: amount, slippageBps: 50,
      notionalUsd: '1', maxTradeUsd: '100', budgetUsd: '500'
    },
    managedWallet: { ownerWallet, address: managedAddress },
    signer
  });
  sellSignature = preparedSell.txSignature;
  assert.equal(preparedSell.metadata.feeBaseAmountLamports, '900000000');
  assert.equal(preparedSell.metadata.feeAmountLamports, '4500000');
  assert.equal(preparedSell.metadata.actualNotionalUsd, '1.00000000');
  assert.equal(preparedSell.metadata.feeBasis, 'minimum_sol_output_after_slippage');
  assert.ok(sellUrl.includes('nativeDestinationAccount=' + encodeURIComponent(managedAddress)));
  await sellAdapter.broadcast(preparedSell.serializedTransaction);
  const sellConfirmation = await sellAdapter.confirm(preparedSell.txSignature, {
    ownerWallet, prepareMetadata: preparedSell.metadata
  });
  assert.equal(sellConfirmation.verified, true);
  assert.equal(sellConfirmation.feeSettlement.feeAmount, '4500000');

  const existingWsol = createSolanaManagedAdapter({
    rpcUrl: 'http://127.0.0.1:8899',
    jupiterApiKey: 'test-jupiter-key',
    feeWallet,
    connection: {
      async getTokenAccountsByOwner() { return { value: [{ pubkey: 'account' }] }; }
    },
    fetchImpl: async () => { throw new Error('Jupiter must not be called'); }
  });
  await assert.rejects(() => existingWsol.prepareAndSign({
    job: { ownerWallet, network: 'solana', executionMode: 'managed_wallet',
      platformFeeBps: 50, side: 'buy', tokenMint, amountRaw: amount, slippageBps: 50 },
    managedWallet: { ownerWallet, address: managedAddress },
    signer
  }), /MANAGED_SOLANA_WSOL_ACCOUNT_ALREADY_EXISTS/);

  console.log('Managed Solana adapter tests passed');
}

main().catch(error => {
  console.error('Managed Solana adapter tests FAILED');
  console.error(error);
  process.exitCode = 1;
});
