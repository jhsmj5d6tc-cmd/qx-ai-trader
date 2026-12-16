'use strict';

const assert = require('node:assert/strict');
const {
  PublicKey, SystemProgram, TransactionInstruction
} = require('@solana/web3.js');
const { validateManagedWalletSetup, assertManagedSwapProgram, JUPITER_V6_PROGRAM_ID } = require('./solana-jupiter-build');

const taker = '11111111111111111111111111111112';
const wsolMint = 'So11111111111111111111111111111111111111112';
const outputMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ataProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const owner = new PublicKey(taker);
const wsol = new PublicKey(wsolMint);
const output = new PublicKey(outputMint);
const token = new PublicKey(tokenProgram);
const [wsolAta] = PublicKey.findProgramAddressSync([owner.toBuffer(), token.toBuffer(), wsol.toBuffer()], ataProgram);
const [outputAta] = PublicKey.findProgramAddressSync([owner.toBuffer(), token.toBuffer(), output.toBuffer()], ataProgram);
const amount = '1000000';

function raw(ix) {
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map(k => ({
      pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable
    })),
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
      { pubkey: token, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  });
}
function syncNative() {
  return new TransactionInstruction({
    programId: token,
    keys: [{ pubkey: wsolAta, isSigner: false, isWritable: true }],
    data: Buffer.from([17])
  });
}
function closeWsol(destination = owner) {
  return new TransactionInstruction({
    programId: token,
    keys: [
      { pubkey: wsolAta, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false }
    ],
    data: Buffer.from([9])
  });
}
function build() {
  return {
    inputMint: wsolMint,
    outputMint,
    inAmount: amount,
    setupInstructions: [
      raw(ataCreate(wsol, wsolAta)),
      raw(ataCreate(output, outputAta)),
      raw(SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsolAta, lamports: 1000000n })),
      raw(syncNative())
    ],
    cleanupInstruction: raw(closeWsol()),
    otherInstructions: [],
    tipInstruction: null,
    swapInstruction: {
      programId: JUPITER_V6_PROGRAM_ID,
      accounts: [],
      data: '5RfLl3rjrSo='
    }
  };
}
const options = {
  side: 'buy',
  inputMint: wsolMint,
  outputMint,
  amount,
  tokenProgramsByMint: { [wsolMint]: tokenProgram, [outputMint]: tokenProgram }
};

function main() {
  const validated = validateManagedWalletSetup(build(), taker, options);
  assertManagedSwapProgram(build());
  const unexpectedSwap = build();
  unexpectedSwap.swapInstruction.programId = '11111111111111111111111111111112';
  assert.throws(() => assertManagedSwapProgram(unexpectedSwap),
    /JUPITER_MANAGED_SWAP_PROGRAM_NOT_ALLOWED/);
  const unexpectedInstruction = build();
  unexpectedInstruction.swapInstruction.data = 'AAAA';
  assert.throws(() => assertManagedSwapProgram(unexpectedInstruction),
    /JUPITER_MANAGED_SWAP_INSTRUCTION_NOT_ALLOWED/);
  assert.throws(() => assertManagedSwapProgram({ swapInstruction: { programId: '11111111111111111111111111111112' } }),
    /JUPITER_MANAGED_SWAP_PROGRAM_NOT_ALLOWED/);

  assert.equal(validated.setup.length, 4);
  assert.ok(validated.cleanup instanceof TransactionInstruction);

  const wrongAmount = build();
  wrongAmount.setupInstructions[2] = raw(SystemProgram.transfer({
    fromPubkey: owner, toPubkey: wsolAta, lamports: 1000001n
  }));
  assert.throws(() => validateManagedWalletSetup(wrongAmount, taker, options),
    /JUPITER_MANAGED_SETUP_NATIVE_WRAP_INVALID/);

  const wrongClose = build();
  wrongClose.cleanupInstruction = raw(closeWsol(new PublicKey('11111111111111111111111111111113')));
  assert.throws(() => validateManagedWalletSetup(wrongClose, taker, options),
    /JUPITER_MANAGED_SETUP_CLEANUP_INVALID/);

  const wrongOwner = build();
  const wrongOwnerAta = new PublicKey('11111111111111111111111111111113');
  wrongOwner.setupInstructions[0] = raw(new TransactionInstruction({
    programId: ataProgram,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: wrongOwnerAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey('11111111111111111111111111111113'), isSigner: false, isWritable: false },
      { pubkey: wsol, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: token, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  }));
  assert.throws(() => validateManagedWalletSetup(wrongOwner, taker, options),
    /JUPITER_MANAGED_SETUP_ATA_NOT_ALLOWED|JUPITER_MANAGED_SETUP_ATA_ADDRESS_MISMATCH/);

  const extra = build();
  extra.setupInstructions.push(raw(SystemProgram.transfer({
    fromPubkey: owner, toPubkey: wsolAta, lamports: 1n
  })));
  assert.throws(() => validateManagedWalletSetup(extra, taker, options),
    /JUPITER_MANAGED_SETUP_NATIVE_WRAP_INVALID/);

  const sell = {
    inputMint: outputMint, outputMint: wsolMint, inAmount: amount,
    setupInstructions: [], cleanupInstruction: null, otherInstructions: [],
    tipInstruction: null
  };
  const sellResult = validateManagedWalletSetup(sell, taker, {
    side: 'sell', inputMint: outputMint, outputMint: wsolMint, amount,
    tokenProgramsByMint: { [outputMint]: tokenProgram, [wsolMint]: tokenProgram }
  });
  assert.equal(sellResult.setup.length, 0);
  assert.equal(sellResult.cleanup, null);

  assert.throws(() => validateManagedWalletSetup({ ...sell, cleanupInstruction: raw(closeWsol()) }, taker, {
    side: 'sell', inputMint: outputMint, outputMint: wsolMint, amount,
    tokenProgramsByMint: { [outputMint]: tokenProgram, [wsolMint]: tokenProgram }
  }), /JUPITER_MANAGED_SETUP_SELL_MUST_NOT_WRAP/);

  console.log('Managed Jupiter setup validation tests passed');
}

try { main(); } catch (error) {
  console.error('Managed Jupiter setup validation tests FAILED');
  console.error(error);
  process.exitCode = 1;
}
