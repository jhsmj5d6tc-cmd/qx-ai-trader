#!/usr/bin/env node
'use strict';

// Read-only Jupiter V2 /build capture for CPI schema research.
// Uses a supplied public taker/PDA address or a fresh unfunded keypair; no secret is accepted.
// This does NOT submit transactions or prove a route is executable by the QX router.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PublicKey } = require('@solana/web3.js');

const API_BASE = 'https://api.jup.ag/swap/v2/build';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LAZORKIT_V2_DEVNET_PROGRAM = new PublicKey('57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv');

function fail(message) {
  process.stderr.write(message + '\n');
  process.exitCode = 1;
}

function assertInstruction(ix, label) {
  if (!ix || typeof ix.programId !== 'string' || !Array.isArray(ix.accounts) ||
      typeof ix.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(ix.data)) {
    throw new Error(label + ' is missing or has an unexpected shape');
  }
  for (const [index, account] of ix.accounts.entries()) {
    if (!account || typeof account.pubkey !== 'string' ||
        typeof account.isSigner !== 'boolean' || typeof account.isWritable !== 'boolean') {
      throw new Error(label + ' account[' + index + '] has an unexpected shape');
    }
  }
}

async function capture({ inputMint, outputMint, amount, taker, label }) {
  const url = new URL(API_BASE);
  for (const [key, value] of Object.entries({
    inputMint, outputMint, amount, taker,
    slippageBps: '50',
    wrapAndUnwrapSol: 'true',
    transactionVersion: '1',
    maxAccounts: '30',
    ...(process.env.JUPITER_DEXES ? { dexes: process.env.JUPITER_DEXES } : { dexes: 'Raydium' })
  })) url.searchParams.set(key, value);

  const headers = { accept: 'application/json' };
  if (process.env.JUPITER_API_KEY) headers['x-api-key'] = process.env.JUPITER_API_KEY;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(label + ' /build returned HTTP ' + response.status + ': ' + raw.slice(0, 1000));
  }

  let build;
  try { build = JSON.parse(raw); }
  catch (_) { throw new Error(label + ' /build returned invalid JSON'); }

  assertInstruction(build.swapInstruction, label + '.swapInstruction');
  const lists = ['computeBudgetInstructions', 'setupInstructions', 'otherInstructions'];
  for (const field of lists) {
    if (!Array.isArray(build[field])) throw new Error(label + '.' + field + ' is not an array');
    build[field].forEach((ix, index) => assertInstruction(ix, label + '.' + field + '[' + index + ']'));
  }
  if (build.cleanupInstruction) assertInstruction(build.cleanupInstruction, label + '.cleanupInstruction');
  if (build.tipInstruction) assertInstruction(build.tipInstruction, label + '.tipInstruction');

  return {
    label,
    capturedAt: new Date().toISOString(),
    endpoint: '/swap/v2/build',
    request: { inputMint, outputMint, amount, taker, slippageBps: 50, transactionVersion: '1', maxAccounts: 30, dexes: process.env.JUPITER_DEXES || 'Raydium' },
    response: {
      router: build.router ?? null,
      inputMint: build.inputMint ?? null,
      outputMint: build.outputMint ?? null,
      inAmount: build.inAmount ?? null,
      outAmount: build.outAmount ?? null,
      otherAmountThreshold: build.otherAmountThreshold ?? null,
      swapMode: build.swapMode ?? null,
      computeUnitPrice: build.computeUnitPrice ?? null,
      computeBudgetInstructions: build.computeBudgetInstructions,
      setupInstructions: build.setupInstructions,
      swapInstruction: build.swapInstruction,
      cleanupInstruction: build.cleanupInstruction ?? null,
      otherInstructions: build.otherInstructions,
      tipInstruction: build.tipInstruction ?? null,
      addressesByLookupTableAddress: build.addressesByLookupTableAddress ?? {},
      blockhashWithMetadata: build.blockhashWithMetadata ?? null
    }
  };
}

async function main() {
  // A caller may provide a public PDA address only. No private key is accepted.
  // Without it, use a fresh unfunded keypair for API schema capture only.
  const configuredTaker = process.env.JUPITER_TAKER;
  let taker;
  let takerSource;
  if (configuredTaker) {
    try {
      taker = new PublicKey(configuredTaker).toBase58();
    } catch (_) {
      throw new Error('JUPITER_TAKER must be a valid base58 Solana public key (public address only)');
    }
    if (taker !== configuredTaker) throw new Error('JUPITER_TAKER must use canonical base58 encoding');
    takerSource = 'JUPITER_TAKER public address';
  } else {
    const userSeed = crypto.createHash('sha256').update('QX AI Trader LazorKit V2 Devnet CPI capture fixture').digest();
    const [walletPda] = PublicKey.findProgramAddressSync([Buffer.from('lk2:wallet'), userSeed], LAZORKIT_V2_DEVNET_PROGRAM);
    const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from('lk2:vault'), walletPda.toBuffer()], LAZORKIT_V2_DEVNET_PROGRAM);
    taker = vaultPda.toBase58();
    takerSource = 'deterministic, uncreated LazorKit V2 Devnet vault PDA fixture';
  }
  const captures = [];
  captures.push(await capture({
    label: 'sol-to-usdc',
    inputMint: WSOL,
    outputMint: USDC,
    amount: '9950000', // 0.00995 SOL after 50 bps fee from a 0.01 SOL gross budget
    taker
  }));
  // Jupiter's public keyless tier is limited; pace the second request conservatively.
  await new Promise(resolve => setTimeout(resolve, 2200));
  captures.push(await capture({
    label: 'usdc-to-sol',
    inputMint: USDC,
    outputMint: WSOL,
    amount: '1000000', // 1 USDC
    taker
  }));

  const outDir = path.join(process.cwd(), 'artifacts', 'jupiter-cpi-captures');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'jupiter-v2-build-capture-' + Date.now() + '.json');
  fs.writeFileSync(outFile, JSON.stringify({
    purpose: 'Read-only Jupiter V2 /build instruction-schema capture using a deterministic, uncreated LazorKit V2 Devnet vault PDA fixture; not a transaction or CPI safety proof.',
    network: 'Jupiter production API / Solana mainnet routing',
    routingRestriction: process.env.JUPITER_DEXES || 'Raydium',
    taker,
    takerSource,
    captures
  }, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write('Saved instruction captures to ' + outFile + '\n');
  process.stdout.write('No transaction was signed or submitted. Inspect discriminator, account order, flags, and setup/cleanup before any CPI implementation.\n');
}

main().catch(error => fail(error.message));
