'use strict';

const {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SystemProgram,
  TransactionInstruction, TransactionMessage, VersionedTransaction
} = require('@solana/web3.js');
const MAX_COMPUTE_UNITS = 1_400_000;
const DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 100_000;
const COMPUTE_BUDGET_PROGRAM = ComputeBudgetProgram.programId.toBase58();
const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUPITER_V6_PROGRAM_ID = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const JUPITER_EXACT_IN_ROUTE_DISCRIMINATORS = new Set([
  'e517cb977ae3ad2a', // route
  '96564774a75d0e68', // route_with_token_ledger
  'c1209b3341d69c81', // shared_accounts_route
  'e6798f50779f6aaa'  // shared_accounts_route_with_token_ledger
]);
const U64_MAX = 18446744073709551615n;
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function toInstruction(value) {
  if (!value || typeof value !== 'object' || typeof value.programId !== 'string' ||
      !Array.isArray(value.accounts) || typeof value.data !== 'string' ||
      value.data.length > 100_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) fail('JUPITER_BUILD_INSTRUCTION_INVALID');
  let programId;
  try { programId = new PublicKey(value.programId); } catch (_) { fail('JUPITER_BUILD_INSTRUCTION_INVALID'); }
  if (value.accounts.length > 256) fail('JUPITER_BUILD_INSTRUCTION_INVALID');
  const keys = value.accounts.map(account => {
    if (!account || typeof account.pubkey !== 'string' || typeof account.isSigner !== 'boolean' ||
        typeof account.isWritable !== 'boolean') fail('JUPITER_BUILD_INSTRUCTION_INVALID');
    try { return { pubkey: new PublicKey(account.pubkey), isSigner: account.isSigner, isWritable: account.isWritable }; }
    catch (_) { fail('JUPITER_BUILD_INSTRUCTION_INVALID'); }
  });
  return new TransactionInstruction({ programId, keys, data: Buffer.from(value.data, 'base64') });
}
function validateNativeFee(nativeFee, taker, placement) {
  if (nativeFee === null || nativeFee === undefined) return null;
  if (!nativeFee || !(nativeFee.instruction instanceof TransactionInstruction) ||
      nativeFee.instruction.programId.toBase58() !== SystemProgram.programId.toBase58() ||
      !['before_swap', 'after_swap'].includes(placement) ||
      nativeFee.payer !== taker || typeof nativeFee.feeWallet !== 'string' ||
      typeof nativeFee.feeLamports !== 'string') fail('JUPITER_BUILD_NATIVE_FEE_INVALID');
  const ix = nativeFee.instruction;
  if (ix.keys.length !== 2 || ix.keys[0].pubkey.toBase58() !== taker ||
      !ix.keys[0].isSigner || !ix.keys[0].isWritable ||
      ix.keys[1].pubkey.toBase58() !== nativeFee.feeWallet ||
      ix.keys[1].isSigner || !ix.keys[1].isWritable ||
      ix.data.length !== 12 || ix.data.readUInt32LE(0) !== 2 ||
      ix.data.readBigUInt64LE(4) !== BigInt(nativeFee.feeLamports)) fail('JUPITER_BUILD_NATIVE_FEE_INVALID');
  return ix;
}
function providerPriorityPrice(instructions, cap) {
  if (!Array.isArray(instructions) || instructions.length > 8) fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
  let requested = 0n;
  for (const raw of instructions) {
    const instruction = toInstruction(raw);
    if (instruction.programId.toBase58() !== COMPUTE_BUDGET_PROGRAM) fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
    const data = instruction.data;
    if (data.length === 5 && data[0] === 2) continue;
    if (data.length === 9 && data[0] === 3) { const price = data.readBigUInt64LE(1); if (price > requested) requested = price; continue; }
    fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
  }
  const maximum = BigInt(cap);
  return requested > maximum ? maximum : requested;
}
async function makeLookupTables(value, connection) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
  const entries = Object.entries(value);
  if (entries.length > 32) fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
  if (entries.length && (!connection || typeof connection.getAddressLookupTable !== 'function')) {
    fail('JUPITER_BUILD_LOOKUP_TABLE_FETCH_UNAVAILABLE');
  }
  return Promise.all(entries.map(async ([address, rawAddresses]) => {
    if (!Array.isArray(rawAddresses) || rawAddresses.length > 256) fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
    let key, expectedAddresses;
    try {
      key = new PublicKey(address);
      expectedAddresses = rawAddresses.map(item => new PublicKey(item));
    } catch (_) {
      fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
    }

    let response;
    try {
      response = await connection.getAddressLookupTable(key, { commitment: 'confirmed' });
    } catch (_) {
      fail('JUPITER_BUILD_LOOKUP_TABLE_FETCH_FAILED');
    }
    const table = response && response.value;
    if (!table || !table.key || !table.state || table.key.toBase58() !== key.toBase58()) {
      fail('JUPITER_BUILD_LOOKUP_TABLE_NOT_FOUND');
    }
    // Never trust the provider's fabricated address list when compiling v0
    // indexes. Use the actual on-chain ALT and require an exact ordered match.
    if (table.state.deactivationSlot !== U64_MAX) {
      fail('JUPITER_BUILD_LOOKUP_TABLE_INACTIVE');
    }
    const actualAddresses = table.state.addresses;
    if (!Array.isArray(actualAddresses) ||
        actualAddresses.length !== expectedAddresses.length ||
        actualAddresses.some((item, index) => !item.equals(expectedAddresses[index]))) {
      fail('JUPITER_BUILD_LOOKUP_TABLE_CONTENT_MISMATCH');
    }
    return table;
  }));
}
function assertMeta(ix, index, address, signer, writable) {
  const meta = ix.keys[index];
  return Boolean(meta && meta.pubkey.toBase58() === address &&
    meta.isSigner === signer && meta.isWritable === writable);
}

function validateManagedWalletSetup(build, taker, options) {
  if (!options || !['buy','sell'].includes(options.side) ||
      typeof options.inputMint !== 'string' || typeof options.outputMint !== 'string' ||
      typeof options.amount !== 'string' || !/^[1-9][0-9]{0,19}$/.test(options.amount) ||
      !options.tokenProgramsByMint || typeof options.tokenProgramsByMint !== 'object') {
    fail('JUPITER_MANAGED_SETUP_CONFIG_INVALID');
  }
  if (build.inputMint !== options.inputMint || build.outputMint !== options.outputMint ||
      build.inAmount !== options.amount || !Array.isArray(build.setupInstructions) ||
      !Array.isArray(build.otherInstructions) || build.otherInstructions.length !== 0 ||
      build.tipInstruction) fail('JUPITER_MANAGED_SETUP_BUILD_INVALID');

  const owner = new PublicKey(taker);
  const associatedProgram = new PublicKey(ASSOCIATED_TOKEN_PROGRAM);
  const systemProgram = SystemProgram.programId;
  const wsolMint = new PublicKey(WRAPPED_SOL_MINT);
  const wsolTokenProgram = new PublicKey(TOKEN_PROGRAM);
  const [wsolAta] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), wsolTokenProgram.toBuffer(), wsolMint.toBuffer()],
    associatedProgram
  );
  const wsolAddress = wsolAta.toBase58();
  const seenAtas = new Set();
  let wrappedAtaCreated = false;
  let nativeTransferSeen = false;
  let syncNativeSeen = false;
  const setup = [];

  for (const raw of build.setupInstructions) {
    const ix = toInstruction(raw);
    const program = ix.programId.toBase58();

    if (program === ASSOCIATED_TOKEN_PROGRAM) {
      if (ix.data.length !== 1 || ix.data[0] !== 1 || ix.keys.length !== 6) {
        fail('JUPITER_MANAGED_SETUP_ATA_INVALID');
      }
      const payer = taker;
      const ata = ix.keys[1].pubkey.toBase58();
      const tokenOwner = ix.keys[2].pubkey.toBase58();
      const mint = ix.keys[3].pubkey.toBase58();
      const tokenProgram = ix.keys[5].pubkey.toBase58();
      const expectedTokenProgram = options.tokenProgramsByMint[mint];
      if (!assertMeta(ix,0,payer,true,true) ||
          !assertMeta(ix,1,ata,false,true) ||
          !assertMeta(ix,2,taker,false,false) ||
          !assertMeta(ix,3,mint,false,false) ||
          !assertMeta(ix,4,systemProgram.toBase58(),false,false) ||
          !assertMeta(ix,5,tokenProgram,false,false) ||
          ![TOKEN_PROGRAM,TOKEN_2022_PROGRAM].includes(tokenProgram) ||
          expectedTokenProgram !== tokenProgram ||
          ![WRAPPED_SOL_MINT, options.outputMint].includes(mint) ||
          seenAtas.has(mint)) {
        fail('JUPITER_MANAGED_SETUP_ATA_NOT_ALLOWED');
      }
      const mintKey = new PublicKey(mint);
      const tokenProgramKey = new PublicKey(tokenProgram);
      const [derivedAta] = PublicKey.findProgramAddressSync(
        [owner.toBuffer(), tokenProgramKey.toBuffer(), mintKey.toBuffer()],
        associatedProgram
      );
      if (derivedAta.toBase58() !== ata) fail('JUPITER_MANAGED_SETUP_ATA_ADDRESS_MISMATCH');
      seenAtas.add(mint);
      if (mint === WRAPPED_SOL_MINT) wrappedAtaCreated = true;
      setup.push(ix);
      continue;
    }

    if (program === SystemProgram.programId.toBase58()) {
      if (options.side !== 'buy' || nativeTransferSeen || ix.keys.length !== 2 ||
          ix.data.length !== 12 || ix.data.readUInt32LE(0) !== 2 ||
          !assertMeta(ix,0,taker,true,true) ||
          !assertMeta(ix,1,wsolAddress,false,true) ||
          ix.data.readBigUInt64LE(4) !== BigInt(options.amount)) {
        fail('JUPITER_MANAGED_SETUP_NATIVE_WRAP_INVALID');
      }
      nativeTransferSeen = true;
      setup.push(ix);
      continue;
    }

    if (program === TOKEN_PROGRAM) {
      if (options.side !== 'buy' || syncNativeSeen || ix.data.length !== 1 ||
          ix.data[0] !== 17 || ix.keys.length !== 1 ||
          !assertMeta(ix,0,wsolAddress,false,true)) {
        fail('JUPITER_MANAGED_SETUP_SYNC_NATIVE_INVALID');
      }
      syncNativeSeen = true;
      setup.push(ix);
      continue;
    }

    fail('JUPITER_MANAGED_SETUP_PROGRAM_NOT_ALLOWED');
  }

  let cleanup = null;
  if (options.side === 'buy') {
    if (!wrappedAtaCreated || !nativeTransferSeen || !syncNativeSeen ||
        !build.cleanupInstruction) fail('JUPITER_MANAGED_SETUP_WRAP_INCOMPLETE');
    cleanup = toInstruction(build.cleanupInstruction);
    if (cleanup.programId.toBase58() !== TOKEN_PROGRAM ||
        cleanup.data.length !== 1 || cleanup.data[0] !== 9 || cleanup.keys.length !== 3 ||
        !assertMeta(cleanup,0,wsolAddress,false,true) ||
        !assertMeta(cleanup,1,taker,false,true) ||
        !assertMeta(cleanup,2,taker,true,false)) {
      fail('JUPITER_MANAGED_SETUP_CLEANUP_INVALID');
    }
  } else {
    if (build.setupInstructions.length !== 0 || build.cleanupInstruction) {
      fail('JUPITER_MANAGED_SETUP_SELL_MUST_NOT_WRAP');
    }
  }
  return Object.freeze({ setup, cleanup });
}

function assertManagedSwapProgram(build) {
  const instruction = build && build.swapInstruction;
  if (!instruction || instruction.programId !== JUPITER_V6_PROGRAM_ID) {
    fail('JUPITER_MANAGED_SWAP_PROGRAM_NOT_ALLOWED');
  }
  if (typeof instruction.data !== 'string' ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(instruction.data)) {
    fail('JUPITER_MANAGED_SWAP_INSTRUCTION_NOT_ALLOWED');
  }
  const data = Buffer.from(instruction.data, 'base64');
  if (data.length < 8 ||
      !JUPITER_EXACT_IN_ROUTE_DISCRIMINATORS.has(data.subarray(0, 8).toString('hex'))) {
    fail('JUPITER_MANAGED_SWAP_INSTRUCTION_NOT_ALLOWED');
  }
}

function makeInstructions(build, taker, nativeFee, feePlacement, managedWalletSetup = null) {
  if (!Array.isArray(build.setupInstructions) || !Array.isArray(build.otherInstructions) || !build.swapInstruction) {
    fail('JUPITER_BUILD_INSTRUCTIONS_MISSING');
  }
  let setup = [];
  let cleanup = null;
  if (managedWalletSetup) {
    const validated = validateManagedWalletSetup(build, taker, managedWalletSetup);
    setup = validated.setup;
    cleanup = validated.cleanup;
  } else if (build.setupInstructions.length !== 0 || build.cleanupInstruction ||
      build.otherInstructions.length !== 0 || build.tipInstruction) {
    fail('JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');
  }

  if (managedWalletSetup) assertManagedSwapProgram(build);
  const swap = toInstruction(build.swapInstruction);
  const swapProgram = swap.programId.toBase58();
  const forbiddenAccountPrograms = new Set([
    SystemProgram.programId.toBase58(),
    ASSOCIATED_TOKEN_PROGRAM
  ]);
  if (forbiddenAccountPrograms.has(swapProgram) ||
      swap.keys.some(key => forbiddenAccountPrograms.has(key.pubkey.toBase58()))) {
    fail('JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');
  }
  const fee = validateNativeFee(nativeFee, taker, feePlacement);
  const core = fee
    ? (feePlacement === 'before_swap' ? [fee, swap] : [swap, fee])
    : [swap];
  return [...setup, ...core, ...(cleanup ? [cleanup] : [])];
}

async function assembleAndSimulateJupiterBuild({
  build, taker, connection, nativeFee = null, feePlacement = null,
  maxComputeUnitPriceMicroLamports = DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  managedWalletSetup = null
}) {
  if (!build || typeof build !== 'object' || !connection || typeof connection.simulateTransaction !== 'function') fail('JUPITER_BUILD_INPUT_INVALID');
  let payer;
  try { payer = new PublicKey(taker); } catch (_) { fail('JUPITER_BUILD_WALLET_INVALID'); }
  if (!Number.isSafeInteger(maxComputeUnitPriceMicroLamports) || maxComputeUnitPriceMicroLamports < 0) fail('JUPITER_BUILD_PRIORITY_FEE_CAP_INVALID');
  const metadata = build.blockhashWithMetadata;
  if (!metadata || !Number.isSafeInteger(metadata.lastValidBlockHeight) || metadata.lastValidBlockHeight < 1 ||
      !Array.isArray(metadata.blockhash) || metadata.blockhash.length !== 32 ||
      metadata.blockhash.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) fail('JUPITER_BUILD_BLOCKHASH_INVALID');
  const recentBlockhash = new PublicKey(Buffer.from(metadata.blockhash)).toBase58();
  const lookupTables = await makeLookupTables(build.addressesByLookupTableAddress || {}, connection);
  const instructions = makeInstructions(build, taker, nativeFee, feePlacement, managedWalletSetup);
  const priorityPrice = providerPriorityPrice(build.computeBudgetInstructions || [], maxComputeUnitPriceMicroLamports);
  const simulationMessage = new TransactionMessage({ payerKey: payer, recentBlockhash, instructions: [
    ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityPrice }), ...instructions
  ] }).compileToV0Message(lookupTables);
  let simulation;
  try { simulation = await connection.simulateTransaction(new VersionedTransaction(simulationMessage), { commitment: 'confirmed', replaceRecentBlockhash: true, sigVerify: false }); }
  catch (_) { fail('JUPITER_BUILD_SIMULATION_UNAVAILABLE'); }
  const result = simulation && simulation.value;
  if (!result || result.err) fail('JUPITER_BUILD_SIMULATION_FAILED');
  if (!Number.isInteger(result.unitsConsumed) || result.unitsConsumed < 1 || result.unitsConsumed > MAX_COMPUTE_UNITS) fail('JUPITER_BUILD_SIMULATION_UNITS_INVALID');
  const computeUnitLimit = Math.min(Math.ceil(result.unitsConsumed * 1.2), MAX_COMPUTE_UNITS);
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash, instructions: [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityPrice }), ...instructions
  ] }).compileToV0Message(lookupTables);
  if (message.header.numRequiredSignatures !== 1 || message.staticAccountKeys[0].toBase58() !== payer.toBase58()) fail('JUPITER_BUILD_UNEXPECTED_SIGNERS');
  const transaction = new VersionedTransaction(message);
  const serialized = Buffer.from(transaction.serialize());
  if (!serialized.length || serialized.length > 150_000) fail('JUPITER_BUILD_TRANSACTION_SIZE_INVALID');
  return {
    transaction, serializedTransaction: serialized.toString('base64'),
    computeUnitLimit, simulatedComputeUnits: result.unitsConsumed,
    priorityFeeMicroLamports: priorityPrice.toString(), recentBlockhash,
    lastValidBlockHeight: metadata.lastValidBlockHeight
  };
}
module.exports = { assembleAndSimulateJupiterBuild, validateManagedWalletSetup, assertManagedSwapProgram, JUPITER_V6_PROGRAM_ID, DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS, MAX_COMPUTE_UNITS };
