'use strict';

const {
  Connection, PublicKey, VersionedTransaction
} = require('@solana/web3.js');
const {
  assembleAndSimulateJupiterBuild,
  DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS
} = require('../solana-jupiter-build');
const {
  buildNativeSolFeeInstruction,
  verifyNativeSolFeeSettlement
} = require('../solana-native-fee');
const { waitForFinalizedTransaction } = require('../solana-confirmation');
const { verifyJobNotional } = require('../solana-notional');

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TOKEN_PROGRAMS = new Set([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
const DEFAULT_PRIORITY_FEE_CAP = 100000;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validUnsignedAmount(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) &&
    BigInt(value) <= 18446744073709551615n;
}

function tokenBalanceRaw(entries, owner, mint) {
  if (!Array.isArray(entries)) fail('MANAGED_SOLANA_TOKEN_BALANCE_PROOF_MISSING');
  let total = 0n;
  for (const entry of entries) {
    if (entry.owner !== owner || entry.mint !== mint) continue;
    const amount = entry.uiTokenAmount && entry.uiTokenAmount.amount;
    if (typeof amount !== 'string' || !/^[0-9]{1,40}$/.test(amount)) {
      fail('MANAGED_SOLANA_TOKEN_BALANCE_PROOF_INVALID');
    }
    total += BigInt(amount);
  }
  return total;
}

function extractPositionChange(transaction, metadata) {
  if (!transaction || !transaction.meta || !metadata ||
      !['buy','sell'].includes(metadata.side) ||
      typeof metadata.walletAddress !== 'string' ||
      typeof metadata.tokenMint !== 'string' ||
      !validUnsignedAmount(metadata.amountRaw)) {
    fail('MANAGED_SOLANA_POSITION_PROOF_INPUT_INVALID');
  }
  const pre = tokenBalanceRaw(transaction.meta.preTokenBalances,
    metadata.walletAddress, metadata.tokenMint);
  const post = tokenBalanceRaw(transaction.meta.postTokenBalances,
    metadata.walletAddress, metadata.tokenMint);
  const delta = post - pre;
  if (metadata.side === 'buy' && delta <= 0n) fail('MANAGED_SOLANA_BUY_TOKEN_DELTA_INVALID');
  if (metadata.side === 'sell' && (delta >= 0n || -delta !== BigInt(metadata.amountRaw))) {
    fail('MANAGED_SOLANA_SELL_TOKEN_DELTA_INVALID');
  }
  return {
    tokenMint: metadata.tokenMint,
    side: metadata.side,
    preBalanceRaw: pre.toString(),
    deltaRaw: delta.toString(),
    balanceRaw: post.toString()
  };
}

function encodeBase58(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) fail('MANAGED_SOLANA_SIGNATURE_INVALID');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const byte of bytes) number = number * 256n + BigInt(byte);
  let encoded = '';
  while (number > 0n) {
    const remainder = Number(number % 58n);
    encoded = alphabet[remainder] + encoded;
    number /= 58n;
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + (encoded || '');
}

function createSolanaManagedAdapter({
  rpcUrl,
  jupiterApiKey,
  feeWallet,
  fetchImpl = global.fetch,
  connection = null,
  maxComputeUnitPriceMicroLamports = DEFAULT_PRIORITY_FEE_CAP
} = {}) {
  if (typeof rpcUrl !== 'string' || !rpcUrl.trim() ||
      typeof jupiterApiKey !== 'string' || !jupiterApiKey.trim() ||
      typeof feeWallet !== 'string' ||
      !Number.isSafeInteger(maxComputeUnitPriceMicroLamports) ||
      maxComputeUnitPriceMicroLamports < 0 || maxComputeUnitPriceMicroLamports > 1000000 ||
      typeof fetchImpl !== 'function') {
    throw new Error('MANAGED_SOLANA_ADAPTER_CONFIG_INVALID');
  }
  try { new PublicKey(feeWallet); } catch (_) { throw new Error('MANAGED_SOLANA_FEE_WALLET_INVALID'); }
  const conn = connection || new Connection(rpcUrl, 'confirmed');

  async function mintProgram(mint) {
    const info = await conn.getAccountInfo(new PublicKey(mint), 'confirmed');
    if (!info || !info.owner) fail('MANAGED_SOLANA_MINT_NOT_FOUND');
    const program = info.owner.toBase58();
    if (!TOKEN_PROGRAMS.has(program)) fail('MANAGED_SOLANA_TOKEN_PROGRAM_UNSUPPORTED');
    return program;
  }

  async function assertTokenAccountState(owner, mint, mustExist) {
    const response = await conn.getTokenAccountsByOwner(
      new PublicKey(owner), { mint: new PublicKey(mint) }, 'confirmed'
    );
    const count = response && Array.isArray(response.value) ? response.value.length : -1;
    if (count < 0) fail('MANAGED_SOLANA_TOKEN_ACCOUNT_LOOKUP_FAILED');
    if (mustExist && count === 0) fail('MANAGED_SOLANA_INPUT_TOKEN_ACCOUNT_NOT_FOUND');
    if (!mustExist && count !== 0) fail('MANAGED_SOLANA_WSOL_ACCOUNT_ALREADY_EXISTS');
  }

  async function prepareAndSign({ job, managedWallet, signer }) {
    if (!job || job.executionMode !== 'managed_wallet' ||
        String(job.network).toLowerCase() !== 'solana' ||
        !managedWallet || !signer ||
        managedWallet.ownerWallet !== job.ownerWallet ||
        managedWallet.address !== signer.walletAddress ||
        typeof signer.signVersionedTransaction !== 'function') {
      fail('MANAGED_SOLANA_JOB_OR_SIGNER_INVALID');
    }
    if (Number(job.platformFeeBps) !== 50) fail('MANAGED_SOLANA_PLATFORM_FEE_INVALID');
    if (!['buy','sell'].includes(job.side) || !validUnsignedAmount(job.amountRaw) ||
        !Number.isInteger(Number(job.slippageBps)) ||
        Number(job.slippageBps) < 10 || Number(job.slippageBps) > 100) {
      fail('MANAGED_SOLANA_JOB_PARAMETERS_INVALID');
    }

    const taker = managedWallet.address;
    const tokenMint = new PublicKey(job.tokenMint).toBase58();
    if (tokenMint === SOL_MINT) fail('MANAGED_SOLANA_TOKEN_MINT_INVALID');
    const isBuy = job.side === 'buy';
    const inputMint = isBuy ? SOL_MINT : tokenMint;
    const outputMint = isBuy ? tokenMint : SOL_MINT;
    const amount = job.amountRaw;

    const tokenProgramsByMint = { [SOL_MINT]: TOKEN_PROGRAM };
    if (isBuy) {
      // Jupiter closes the temporary WSOL ATA in the same transaction.
      // Never let that cleanup close a pre-existing account or user funds.
      await assertTokenAccountState(taker, SOL_MINT, false);
      tokenProgramsByMint[tokenMint] = await mintProgram(tokenMint);
    } else {
      await assertTokenAccountState(taker, tokenMint, true);
      tokenProgramsByMint[tokenMint] = await mintProgram(tokenMint);
    }

    const notionalProof = await verifyJobNotional({
      job, inputMint, connection: conn, fetchImpl, apiKey: jupiterApiKey
    });

    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount,
      taker,
      slippageBps: String(Number(job.slippageBps)),
      wrapAndUnwrapSol: 'true',
      transactionVersion: '0'
    });
    if (!isBuy) params.set('nativeDestinationAccount', taker);

    const response = await fetchImpl('https://api.jup.ag/swap/v2/build?' + params.toString(), {
      headers: { 'x-api-key': jupiterApiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(20000)
    });
    const build = await response.json().catch(() => ({}));
    if (!response.ok) fail('JUPITER_BUILD_HTTP_' + response.status);
    if (build.inputMint !== inputMint || build.outputMint !== outputMint ||
        build.inAmount !== amount || !validUnsignedAmount(build.outAmount) ||
        !validUnsignedAmount(build.otherAmountThreshold) ||
        BigInt(build.otherAmountThreshold) > BigInt(build.outAmount)) {
      fail('JUPITER_BUILD_QUOTE_INVALID');
    }

    const feeBaseAmountLamports = isBuy ? amount : build.otherAmountThreshold;
    const nativeFee = buildNativeSolFeeInstruction({
      taker,
      feeWallet,
      baseAmountLamports: feeBaseAmountLamports,
      feeBps: 50
    });
    const assembled = await assembleAndSimulateJupiterBuild({
      build,
      taker,
      connection: conn,
      nativeFee,
      feePlacement: isBuy ? 'before_swap' : 'after_swap',
      maxComputeUnitPriceMicroLamports,
      managedWalletSetup: {
        side: job.side,
        inputMint,
        outputMint,
        amount,
        tokenProgramsByMint
      }
    });

    const signed = await signer.signVersionedTransaction(assembled.transaction);
    if (!(signed instanceof VersionedTransaction) ||
        signed.message.staticAccountKeys[0].toBase58() !== taker ||
        signed.signatures.length !== 1 ||
        signed.signatures[0].every(byte => byte === 0)) {
      fail('MANAGED_SOLANA_SIGNED_TRANSACTION_INVALID');
    }
    const signature = encodeBase58(signed.signatures[0]);
    const serializedTransaction = Buffer.from(signed.serialize()).toString('base64');
    if (!serializedTransaction || serializedTransaction.length > 200000) {
      fail('MANAGED_SOLANA_SIGNED_TRANSACTION_SIZE_INVALID');
    }

    return {
      serializedTransaction,
      txSignature: signature,
      metadata: {
        feeBps: 50,
        actualNotionalUsd: notionalProof.actualNotionalUsd,
        maxTradeUsd: String(job.maxTradeUsd),
        budgetUsd: String(job.budgetUsd),
        priceProof: notionalProof,
        ownerWallet: job.ownerWallet,
        walletAddress: taker,
        feeWallet,
        feePayer: taker,
        feeBaseAmountLamports,
        feeAmountLamports: nativeFee.feeLamports,
        feeBasis: isBuy ? 'exact_sol_input' : 'minimum_sol_output_after_slippage',
        side: job.side,
        tokenMint,
        inputMint,
        outputMint,
        amountRaw: amount,
        lastValidBlockHeight: assembled.lastValidBlockHeight,
        recentBlockhash: assembled.recentBlockhash,
        computeUnitLimit: assembled.computeUnitLimit,
        priorityFeeMicroLamports: assembled.priorityFeeMicroLamports
      }
    };
  }

  async function broadcast(serializedTransaction) {
    if (typeof serializedTransaction !== 'string' || serializedTransaction.length < 100 ||
        serializedTransaction.length > 200000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(serializedTransaction)) {
      fail('MANAGED_SOLANA_BROADCAST_TRANSACTION_INVALID');
    }
    const signature = await conn.sendRawTransaction(
      Buffer.from(serializedTransaction, 'base64'),
      { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2 }
    );
    return { signature };
  }

  async function confirm(signature, context = {}) {
    const confirmation = await waitForFinalizedTransaction({
      connection: conn,
      signature,
      timeoutMs: 45000,
      pollIntervalMs: 1000
    });
    if (confirmation.state === 'unknown') {
      return { verified: false, signature, status: 'unknown', receipt: { reason: confirmation.reason } };
    }
    if (confirmation.state === 'failed') {
      return {
        verified: true, signature, status: 'failed',
        receipt: { chainError: confirmation.error, finalized: true }
      };
    }
    const metadata = context.prepareMetadata || context.prepare_metadata;
    if (!metadata || metadata.feeBps !== 50 ||
        metadata.ownerWallet !== context.ownerWallet ||
        metadata.walletAddress !== metadata.feePayer) {
      return { verified: false, signature, status: 'unknown', receipt: { reason: 'MANAGED_SOLANA_CONFIRM_METADATA_MISSING' } };
    }
    try {
      const positionChange = extractPositionChange(confirmation.transaction, metadata);
      const settlement = verifyNativeSolFeeSettlement({
        transaction: confirmation.transaction,
        feeWallet: metadata.feeWallet,
        feePayer: metadata.feePayer,
        baseAmountLamports: metadata.feeBaseAmountLamports,
        feeAmountLamports: metadata.feeAmountLamports,
        feeBps: metadata.feeBps,
        finalized: true
      });
      const feeSettlement = {
        settled: true,
        feeBps: settlement.feeBps,
        feeAmount: settlement.feeAmountLamports,
        feeAccount: settlement.feeWallet,
        feeMint: SOL_MINT,
        baseAmountLamports: settlement.baseAmountLamports,
        feePayer: settlement.feePayer
      };
      return {
        verified: true, signature, status: 'finalized', feeSettlement, positionChange,
        receipt: { feeSettled: true, feeSettlement, positionChange, finalized: true }
      };
    } catch (error) {
      return {
        verified: false, signature, status: 'unknown',
        receipt: { feeSettled: false, reason: error.code || error.message }
      };
    }
  }

  return { prepareAndSign, broadcast, confirm };
}

function fromEnvironment(env = process.env) {
  if (env.SOLANA_QX_FEE_SETTLEMENT_READY !== 'true' ||
      !env.TURNKEY_ORGANIZATION_ID || !env.TURNKEY_API_PUBLIC_KEY || !env.TURNKEY_API_PRIVATE_KEY) {
    throw new Error('MANAGED_SOLANA_EXECUTION_PREREQUISITES_NOT_READY');
  }
  const configuredCap = Number(env.SOLANA_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS);
  return createSolanaManagedAdapter({
    rpcUrl: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    jupiterApiKey: env.JUPITER_API_KEY || '',
    feeWallet: env.QX_FEE_WALLET_SOLANA || '',
    maxComputeUnitPriceMicroLamports:
      Number.isSafeInteger(configuredCap) && configuredCap >= 0 && configuredCap <= 1000000
        ? configuredCap : DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS
  });
}

const adapter = fromEnvironment();
module.exports = Object.assign(adapter, { createSolanaManagedAdapter, fromEnvironment });
