'use strict';

const crypto = require('node:crypto');

const RAYDIUM_DEVNET_CPMM = 'DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
]);
const SWAP_BASE_INPUT_DISCRIMINATOR = crypto
  .createHash('sha256').update('global:swap_base_input').digest().subarray(0, 8);

function reject(code) {
  return { allowed: false, code };
}

function decodeInstructionData(value) {
  if (typeof value !== 'string' || value.length > 256 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('RAYDIUM_POLICY_INSTRUCTION_DATA_INVALID');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) {
    throw new Error('RAYDIUM_POLICY_INSTRUCTION_DATA_INVALID');
  }
  return bytes;
}

function isSignerWritable(account, signer, writable) {
  return Boolean(account && account.signer === signer && account.writable === writable);
}

function validateRaydiumDevnetTransaction({ inspection, job, session, walletAddress, cluster }) {
  try {
    if (cluster !== 'devnet' || !inspection || !Array.isArray(inspection.accountKeys) ||
        !Array.isArray(inspection.instructions) || !job || !session) {
      return reject('RAYDIUM_POLICY_CONTEXT_INVALID');
    }
    const quote = job.quoteMetadata && typeof job.quoteMetadata === 'object'
      ? job.quoteMetadata : {};
    if (quote.provider !== 'raydium' || quote.cluster !== 'devnet' ||
        quote.swapType !== 'BaseIn' || quote.wallet !== walletAddress ||
        session.wallet_address !== walletAddress || !Array.isArray(quote.routePlan) ||
        quote.routePlan.length !== 1) {
      return reject('RAYDIUM_POLICY_QUOTE_NOT_SINGLE_HOP_CPMM');
    }
    const route = quote.routePlan[0];
    if (!route || route.poolId !== job.tokenMint && !route.poolId) {
      // The pool is checked against the decoded instruction below; tokenMint is
      // the traded asset and is intentionally not assumed to be the pool address.
      if (!route || typeof route.poolId !== 'string') return reject('RAYDIUM_POLICY_POOL_MISSING');
    }
    if (job.side === 'buy' && quote.outputMint !== job.tokenMint) {
      return reject('RAYDIUM_POLICY_BUY_MINT_MISMATCH');
    }
    if (job.side === 'sell' && quote.inputMint !== job.tokenMint) {
      return reject('RAYDIUM_POLICY_SELL_MINT_MISMATCH');
    }
    if (!['buy', 'sell'].includes(job.side) ||
        route.inputMint !== quote.inputMint || route.outputMint !== quote.outputMint ||
        quote.inputMint === quote.outputMint ||
        !/^[1-9][0-9]{0,29}$/.test(String(quote.inputAmount || '')) ||
        !/^[1-9][0-9]{0,29}$/.test(String(quote.minimumOutputAmount || ''))) {
      return reject('RAYDIUM_POLICY_QUOTE_FIELDS_INVALID');
    }

    const keys = inspection.accountKeys;
    if (!keys.length || keys.length > 128 || keys[0].address !== walletAddress ||
        !isSignerWritable(keys[0], true, true)) {
      return reject('RAYDIUM_POLICY_FEE_PAYER_INVALID');
    }
    if (keys.some((key, index) => index > 0 && key.signer === true)) {
      return reject('RAYDIUM_POLICY_EXTRA_SIGNER');
    }
    if (!Number.isInteger(inspection.addressLookupTableCount) ||
        inspection.addressLookupTableCount < 0 || inspection.addressLookupTableCount > 8) {
      return reject('RAYDIUM_POLICY_LOOKUP_TABLE_COUNT_INVALID');
    }

    let swapCount = 0;
    const computeBudgetTags = new Set();
    let swapInstruction = null;
    for (const instruction of inspection.instructions) {
      if (!instruction || typeof instruction.programId !== 'string') {
        return reject('RAYDIUM_POLICY_INSTRUCTION_INVALID');
      }
      if (instruction.programId === COMPUTE_BUDGET) {
        const data = decodeInstructionData(instruction.dataBase64);
        if (data.length === 0) return reject('RAYDIUM_POLICY_COMPUTE_BUDGET_INVALID');
        const tag = data[0];
        if (computeBudgetTags.has(tag)) return reject('RAYDIUM_POLICY_DUPLICATE_COMPUTE_BUDGET');
        computeBudgetTags.add(tag);
        if (tag === 2) {
          if (data.length !== 5 || data.readUInt32LE(1) < 1 || data.readUInt32LE(1) > 1400000) {
            return reject('RAYDIUM_POLICY_COMPUTE_UNIT_LIMIT_INVALID');
          }
        } else if (tag === 3) {
          if (data.length !== 9 || data.readBigUInt64LE(1) > 1000000n) {
            return reject('RAYDIUM_POLICY_COMPUTE_UNIT_PRICE_INVALID');
          }
        } else {
          return reject('RAYDIUM_POLICY_COMPUTE_BUDGET_OPCODE_UNSUPPORTED');
        }
        if (instruction.accounts.length !== 0) return reject('RAYDIUM_POLICY_COMPUTE_BUDGET_ACCOUNTS_INVALID');
        continue;
      }
      if (instruction.programId !== RAYDIUM_DEVNET_CPMM) {
        return reject('RAYDIUM_POLICY_PROGRAM_NOT_ALLOWLISTED');
      }
      swapCount += 1;
      if (swapCount !== 1 || !Array.isArray(instruction.accounts) || instruction.accounts.length !== 13) {
        return reject('RAYDIUM_POLICY_CPMM_INSTRUCTION_SHAPE_INVALID');
      }
      swapInstruction = instruction;
    }

    if (swapCount !== 1 || !swapInstruction) return reject('RAYDIUM_POLICY_SWAP_INSTRUCTION_MISSING');
    const data = decodeInstructionData(swapInstruction.dataBase64);
    if (data.length !== 24 || !data.subarray(0, 8).equals(SWAP_BASE_INPUT_DISCRIMINATOR)) {
      return reject('RAYDIUM_POLICY_SWAP_DISCRIMINATOR_INVALID');
    }
    const amountIn = data.readBigUInt64LE(8);
    const minimumOut = data.readBigUInt64LE(16);
    if (amountIn !== BigInt(quote.inputAmount) ||
        minimumOut !== BigInt(quote.minimumOutputAmount)) {
      return reject('RAYDIUM_POLICY_SWAP_AMOUNT_MISMATCH');
    }

    const accounts = swapInstruction.accounts;
    const expected = [
      [walletAddress, true, true],
      [null, false, false],
      [null, false, false],
      [route.poolId, false, true],
      [null, false, true],
      [null, false, true],
      [null, false, true],
      [null, false, true],
      [null, false, false],
      [null, false, false],
      [quote.inputMint, false, false],
      [quote.outputMint, false, false],
      [null, false, true]
    ];
    for (let i = 0; i < expected.length; i++) {
      const [address, signer, writable] = expected[i];
      const actual = accounts[i];
      if (!actual || (address && actual.address !== address) ||
          !isSignerWritable(actual, signer, writable)) {
        return reject('RAYDIUM_POLICY_CPMM_ACCOUNT_PRIVILEGE_OR_ORDER_INVALID');
      }
    }
    if (!TOKEN_PROGRAMS.has(accounts[8].address) || !TOKEN_PROGRAMS.has(accounts[9].address)) {
      return reject('RAYDIUM_POLICY_TOKEN_PROGRAM_INVALID');
    }
    if (accounts[8].address === accounts[9].address &&
        accounts[8].address !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') {
      return reject('RAYDIUM_POLICY_TOKEN_PROGRAM_COMBINATION_INVALID');
    }

    return {
      allowed: true,
      policy: 'raydium-devnet-cpmm-single-hop-v1',
      poolId: route.poolId,
      inputMint: quote.inputMint,
      outputMint: quote.outputMint,
      inputAmount: amountIn.toString(),
      minimumOutputAmount: minimumOut.toString()
    };
  } catch (error) {
    return reject(error && error.message ? error.message : 'RAYDIUM_POLICY_VALIDATION_FAILED');
  }
}

module.exports = {
  validateRaydiumDevnetTransaction,
  RAYDIUM_DEVNET_CPMM,
  COMPUTE_BUDGET,
  SWAP_BASE_INPUT_DISCRIMINATOR
};
