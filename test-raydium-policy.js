'use strict';

const assert = require('node:assert/strict');
const {
  validateRaydiumDevnetTransaction,
  RAYDIUM_DEVNET_CPMM,
  SWAP_BASE_INPUT_DISCRIMINATOR
} = require('./adapters/raydium-policy');

const wallet = '11111111111111111111111111111111';
const inputMint = 'So11111111111111111111111111111111111111112';
const outputMint = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const poolId = 'SysvarRent111111111111111111111111111111111';
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function account(address, signer = false, writable = false) {
  return { address, signer, writable };
}

function fixture() {
  const quoteMetadata = {
    provider: 'raydium',
    cluster: 'devnet',
    swapType: 'BaseIn',
    wallet,
    inputMint,
    outputMint,
    inputAmount: '1000000',
    outputAmount: '2000000',
    minimumOutputAmount: '1990000',
    slippageBps: 50,
    routePlan: [{ poolId, inputMint, outputMint }],
    quotedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20000).toISOString()
  };
  const keys = [
    account(wallet, true, true),
    account(poolId, false, true)
  ];
  const accounts = [
    account(wallet, true, true),
    account('SysvarRent111111111111111111111111111111111'),
    account('SysvarRent111111111111111111111111111111111'),
    account(poolId, false, true),
    account('SysvarRent111111111111111111111111111111111', false, true),
    account('SysvarRent111111111111111111111111111111111', false, true),
    account('SysvarRent111111111111111111111111111111111', false, true),
    account('SysvarRent111111111111111111111111111111111', false, true),
    account(tokenProgram),
    account(tokenProgram),
    account(inputMint),
    account(outputMint),
    account('SysvarRent111111111111111111111111111111111', false, true)
  ];
  const data = Buffer.alloc(24);
  SWAP_BASE_INPUT_DISCRIMINATOR.copy(data, 0);
  data.writeBigUInt64LE(1000000n, 8);
  data.writeBigUInt64LE(1990000n, 16);
  return {
    inspection: {
      accountKeys: keys,
      addressLookupTableCount: 0,
      instructions: [{ programId: RAYDIUM_DEVNET_CPMM, accounts, dataBase64: data.toString('base64') }]
    },
    job: { network: 'solana', side: 'buy', tokenMint: outputMint, quoteMetadata },
    session: { wallet_address: wallet },
    walletAddress: wallet,
    cluster: 'devnet'
  };
}

const valid = fixture();
assert.equal(validateRaydiumDevnetTransaction(valid).allowed, true);

// The reverse direction is independently checked as a sell intent.
const validSell = fixture();
validSell.job.side = 'sell';
validSell.job.tokenMint = validSell.job.quoteMetadata.inputMint;
assert.equal(validateRaydiumDevnetTransaction(validSell).allowed, true);

const badAmount = fixture();
const badData = Buffer.from(badAmount.inspection.instructions[0].dataBase64, 'base64');
badData.writeBigUInt64LE(999999n, 8);
badAmount.inspection.instructions[0].dataBase64 = badData.toString('base64');
assert.equal(validateRaydiumDevnetTransaction(badAmount).code, 'RAYDIUM_POLICY_SWAP_AMOUNT_MISMATCH');

const badProgram = fixture();
badProgram.inspection.instructions[0].programId = '11111111111111111111111111111111';
assert.equal(validateRaydiumDevnetTransaction(badProgram).code, 'RAYDIUM_POLICY_PROGRAM_NOT_ALLOWLISTED');

const extraSigner = fixture();
extraSigner.inspection.accountKeys.push(account('SysvarRent111111111111111111111111111111111', true, false));
assert.equal(validateRaydiumDevnetTransaction(extraSigner).code, 'RAYDIUM_POLICY_EXTRA_SIGNER');

const wrongWallet = fixture();
wrongWallet.walletAddress = 'Vote111111111111111111111111111111111111111';
assert.equal(validateRaydiumDevnetTransaction(wrongWallet).code, 'RAYDIUM_POLICY_QUOTE_NOT_SINGLE_HOP_CPMM');

console.log('Raydium transaction policy tests passed.');
