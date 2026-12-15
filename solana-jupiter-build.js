'use strict';

const {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction
} = require('@solana/web3.js');

const MAX_COMPUTE_UNITS = 1_400_000;
const DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 100_000;
const COMPUTE_BUDGET_PROGRAM = ComputeBudgetProgram.programId.toBase58();
const U64_MAX = 18446744073709551615n;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function toInstruction(value) {
  if (!value || typeof value !== 'object' ||
      typeof value.programId !== 'string' ||
      !Array.isArray(value.accounts) ||
      typeof value.data !== 'string' ||
      value.data.length > 100_000 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) {
    fail('JUPITER_BUILD_INSTRUCTION_INVALID');
  }
  let programId;
  try {
    programId = new PublicKey(value.programId);
  } catch (_) {
    fail('JUPITER_BUILD_INSTRUCTION_INVALID');
  }
  if (value.accounts.length > 256) fail('JUPITER_BUILD_INSTRUCTION_INVALID');
  const keys = value.accounts.map(account => {
    if (!account || typeof account.pubkey !== 'string' ||
        typeof account.isSigner !== 'boolean' ||
        typeof account.isWritable !== 'boolean') {
      fail('JUPITER_BUILD_INSTRUCTION_INVALID');
    }
    try {
      return {
        pubkey: new PublicKey(account.pubkey),
        isSigner: account.isSigner,
        isWritable: account.isWritable
      };
    } catch (_) {
      fail('JUPITER_BUILD_INSTRUCTION_INVALID');
    }
  });
  return new TransactionInstruction({
    programId,
    keys,
    data: Buffer.from(value.data, 'base64')
  });
}

function providerPriorityPrice(instructions, cap) {
  if (!Array.isArray(instructions) || instructions.length > 8) {
    fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
  }
  let requested = 0n;
  for (const raw of instructions) {
    const instruction = toInstruction(raw);
    if (instruction.programId.toBase58() !== COMPUTE_BUDGET_PROGRAM) {
      fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
    }
    const data = instruction.data;
    if (data.length === 5 && data[0] === 2) {
      // Ignore provider CU limit; simulation determines the final limit.
      continue;
    }
    if (data.length === 9 && data[0] === 3) {
      const price = data.readBigUInt64LE(1);
      if (price > requested) requested = price;
      continue;
    }
    fail('JUPITER_BUILD_COMPUTE_BUDGET_INVALID');
  }
  const maximum = BigInt(cap);
  return requested > maximum ? maximum : requested;
}

function makeLookupTables(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
  }
  const entries = Object.entries(value);
  if (entries.length > 32) fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
  return entries.map(([address, rawAddresses]) => {
    if (!Array.isArray(rawAddresses) || rawAddresses.length > 256) {
      fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
    }
    let key;
    let addresses;
    try {
      key = new PublicKey(address);
      addresses = rawAddresses.map(item => new PublicKey(item));
    } catch (_) {
      fail('JUPITER_BUILD_LOOKUP_TABLES_INVALID');
    }
    return new AddressLookupTableAccount({
      key,
      state: {
        deactivationSlot: U64_MAX,
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        authority: undefined,
        addresses
      }
    });
  });
}

function makeInstructions(build) {
  if (!Array.isArray(build.setupInstructions) ||
      !Array.isArray(build.otherInstructions) ||
      !build.swapInstruction) {
    fail('JUPITER_BUILD_INSTRUCTIONS_MISSING');
  }
  // Strict no-account-creation policy: auxiliary Jupiter instructions can
  // create ATAs, wrap SOL, close token accounts, or add unrelated side effects.
  // Only the swap instruction itself is accepted; no provider setup, cleanup,
  // other, or tip instructions are forwarded into the user's transaction.
  if (build.setupInstructions.length !== 0 ||
      build.cleanupInstruction ||
      build.otherInstructions.length !== 0 ||
      build.tipInstruction) {
    fail('JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED');
  }
  const raw = [build.swapInstruction];
  if (raw.length < 1 || raw.length > 64) fail('JUPITER_BUILD_INSTRUCTIONS_INVALID');
  return raw.map(toInstruction);
}

async function assembleAndSimulateJupiterBuild({
  build,
  taker,
  connection,
  maxComputeUnitPriceMicroLamports = DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS
}) {
  if (!build || typeof build !== 'object' || !connection ||
      typeof connection.simulateTransaction !== 'function') {
    fail('JUPITER_BUILD_INPUT_INVALID');
  }
  let payer;
  try {
    payer = new PublicKey(taker);
  } catch (_) {
    fail('JUPITER_BUILD_WALLET_INVALID');
  }
  if (!Number.isSafeInteger(maxComputeUnitPriceMicroLamports) ||
      maxComputeUnitPriceMicroLamports < 0) {
    fail('JUPITER_BUILD_PRIORITY_FEE_CAP_INVALID');
  }

  const metadata = build.blockhashWithMetadata;
  if (!metadata || !Number.isSafeInteger(metadata.lastValidBlockHeight) ||
      metadata.lastValidBlockHeight < 1 || !Array.isArray(metadata.blockhash) ||
      metadata.blockhash.length !== 32 ||
      metadata.blockhash.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    fail('JUPITER_BUILD_BLOCKHASH_INVALID');
  }
  const recentBlockhash = new PublicKey(Buffer.from(metadata.blockhash)).toBase58();
  const lookupTables = makeLookupTables(build.addressesByLookupTableAddress || {});
  const instructions = makeInstructions(build);
  const priorityPrice = providerPriorityPrice(
    build.computeBudgetInstructions || [],
    maxComputeUnitPriceMicroLamports
  );

  const simulationMessage = new TransactionMessage({
    payerKey: payer,
    recentBlockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_COMPUTE_UNITS }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityPrice }),
      ...instructions
    ]
  }).compileToV0Message(lookupTables);
  const simulationTransaction = new VersionedTransaction(simulationMessage);
  let simulation;
  try {
    simulation = await connection.simulateTransaction(simulationTransaction, {
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
      sigVerify: false
    });
  } catch (_) {
    fail('JUPITER_BUILD_SIMULATION_UNAVAILABLE');
  }
  const result = simulation && simulation.value;
  if (!result || result.err) fail('JUPITER_BUILD_SIMULATION_FAILED');
  if (!Number.isInteger(result.unitsConsumed) ||
      result.unitsConsumed < 1 || result.unitsConsumed > MAX_COMPUTE_UNITS) {
    fail('JUPITER_BUILD_SIMULATION_UNITS_INVALID');
  }
  const computeUnitLimit = Math.min(
    Math.ceil(result.unitsConsumed * 1.2),
    MAX_COMPUTE_UNITS
  );
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityPrice }),
      ...instructions
    ]
  }).compileToV0Message(lookupTables);
  if (message.header.numRequiredSignatures !== 1 ||
      message.staticAccountKeys[0].toBase58() !== payer.toBase58()) {
    fail('JUPITER_BUILD_UNEXPECTED_SIGNERS');
  }
  const transaction = new VersionedTransaction(message);
  const serialized = Buffer.from(transaction.serialize());
  if (!serialized.length || serialized.length > 150_000) {
    fail('JUPITER_BUILD_TRANSACTION_SIZE_INVALID');
  }
  return {
    transaction,
    serializedTransaction: serialized.toString('base64'),
    computeUnitLimit,
    simulatedComputeUnits: result.unitsConsumed,
    priorityFeeMicroLamports: priorityPrice.toString(),
    recentBlockhash,
    lastValidBlockHeight: Number.isSafeInteger(metadata.lastValidBlockHeight)
      ? metadata.lastValidBlockHeight : null
  };
}

module.exports = {
  assembleAndSimulateJupiterBuild,
  DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  MAX_COMPUTE_UNITS
};
