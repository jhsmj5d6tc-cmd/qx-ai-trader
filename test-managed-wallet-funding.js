'use strict';

const assert = require('node:assert/strict');
const {
  PublicKey, SystemInstruction, TransactionMessage, VersionedTransaction
} = require('@solana/web3.js');
const { buildManagedWalletFundingTransaction } = require('./managed-wallet-funding');

const sender = '11111111111111111111111111111112';
const recipient = 'EqSZsoz4JkbUr7tp3Uuu9wpK9Co82X59fUoS7dTmZ9Hh';
const blockhash = '11111111111111111111111111111111';

function main() {
  const built = buildManagedWalletFundingTransaction({
    ownerWallet: sender,
    managedWalletAddress: recipient,
    amountSol: '0.125000001',
    confirmedBalanceLamports: '500000000',
    feeReserveLamports: '10000',
    recentBlockhash: blockhash,
    lastValidBlockHeight: 123
  });
  assert.equal(built.sender, sender);
  assert.equal(built.recipient, recipient);
  assert.equal(built.lamports, '125000001');
  assert.equal(built.lastValidBlockHeight, 123);

  const tx = VersionedTransaction.deserialize(Buffer.from(built.serializedTransaction, 'base64'));
  assert.equal(tx.message.header.numRequiredSignatures, 1);
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), sender);
  assert.equal(tx.signatures.length, 1);
  assert.ok(tx.signatures[0].every(byte => byte === 0));
  const message = TransactionMessage.decompile(tx.message);
  assert.equal(message.instructions.length, 1);
  const transfer = SystemInstruction.decodeTransfer(message.instructions[0]);
  assert.equal(transfer.fromPubkey.toBase58(), sender);
  assert.equal(transfer.toPubkey.toBase58(), recipient);
  assert.equal(transfer.lamports, 125000001n);

  assert.throws(() => buildManagedWalletFundingTransaction({
    ownerWallet: sender, managedWalletAddress: sender, amountSol: '0.1',
    confirmedBalanceLamports: '500000000', feeReserveLamports: '10000',
    recentBlockhash: blockhash, lastValidBlockHeight: 123
  }), /MANAGED_FUNDING_SELF_TRANSFER/);
  assert.throws(() => buildManagedWalletFundingTransaction({
    ownerWallet: sender, managedWalletAddress: recipient, amountSol: '0.1',
    confirmedBalanceLamports: '5000', feeReserveLamports: '10000',
    recentBlockhash: blockhash, lastValidBlockHeight: 123
  }), /FUNDING_INSUFFICIENT_NETWORK_FEE_RESERVE/);
  assert.throws(() => buildManagedWalletFundingTransaction({
    ownerWallet: sender, managedWalletAddress: recipient, amountSol: '0.1',
    confirmedBalanceLamports: '500000000', feeReserveLamports: '10000',
    recentBlockhash: 'invalid', lastValidBlockHeight: 123
  }), /MANAGED_FUNDING_BLOCKHASH_INVALID/);
  assert.throws(() => buildManagedWalletFundingTransaction({
    ownerWallet: sender, managedWalletAddress: recipient, amountSol: '0.1',
    confirmedBalanceLamports: '500000000', feeReserveLamports: '10000',
    recentBlockhash: blockhash, lastValidBlockHeight: 0
  }), /MANAGED_FUNDING_BLOCKHASH_INVALID/);

  console.log('Managed wallet funding tests passed');
}

try { main(); } catch (error) {
  console.error('Managed wallet funding tests FAILED');
  console.error(error);
  process.exitCode = 1;
}
