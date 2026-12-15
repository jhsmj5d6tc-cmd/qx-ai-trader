'use strict';

const assert = require('node:assert/strict');
const {
  ComputeBudgetProgram,
  Keypair,
  VersionedTransaction
} = require('@solana/web3.js');
const {
  assembleAndSimulateJupiterBuild,
  DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS
} = require('./solana-jupiter-build');

let passed = 0;
async function test(fn, label) {
  await fn();
  passed++;
  console.log('PASS', label);
}

function providerInstruction(instruction) {
  return {
    programId: instruction.programId.toBase58(),
    accounts: instruction.keys.map(key => ({
      pubkey: key.pubkey.toBase58(),
      isSigner: key.isSigner,
      isWritable: key.isWritable
    })),
    data: instruction.data.toString('base64')
  };
}

function makeBuild() {
  const program = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBytes();
  return {
    blockhashWithMetadata: {
      blockhash: Array.from(blockhash),
      lastValidBlockHeight: 123456
    },
    addressesByLookupTableAddress: {},
    computeBudgetInstructions: [
      providerInstruction(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 250000 }))
    ],
    setupInstructions: [],
    swapInstruction: {
      programId: program.toBase58(),
      accounts: [],
      data: ''
    },
    cleanupInstruction: null,
    otherInstructions: [],
    tipInstruction: null
  };
}

async function main() {
  const payer = Keypair.generate().publicKey.toBase58();
  let simulationCalls = 0;
  const connection = {
    simulateTransaction: async (transaction, options) => {
      simulationCalls++;
      assert.ok(transaction instanceof VersionedTransaction);
      assert.equal(options.replaceRecentBlockhash, true);
      return { value: { err: null, unitsConsumed: 250000 } };
    }
  };

  await test(async () => {
    const result = await assembleAndSimulateJupiterBuild({
      build: makeBuild(), taker: payer, connection
    });
    assert.equal(result.computeUnitLimit, 300000);
    assert.equal(result.simulatedComputeUnits, 250000);
    assert.equal(result.priorityFeeMicroLamports, String(DEFAULT_MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS));
    assert.equal(result.lastValidBlockHeight, 123456);
    assert.ok(VersionedTransaction.deserialize(Buffer.from(result.serializedTransaction, 'base64')));
    assert.equal(simulationCalls, 1);
  }, 'build is simulated and priority price is capped before serialization');

  await test(async () => {
    const result = await assembleAndSimulateJupiterBuild({
      build: makeBuild(),
      taker: payer,
      connection,
      maxComputeUnitPriceMicroLamports: 500000
    });
    assert.equal(result.priorityFeeMicroLamports, '250000');
  }, 'provider priority price below configured cap is preserved');

  await test(async () => {
    const callsBefore = simulationCalls;
    const build = makeBuild();
    build.setupInstructions = [{
      programId: Keypair.generate().publicKey.toBase58(),
      accounts: [],
      data: ''
    }];
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED'
    );
    assert.equal(simulationCalls, callsBefore);
  }, 'Jupiter ATA/setup instructions are rejected before simulation');

  await test(async () => {
    const callsBefore = simulationCalls;
    const build = makeBuild();
    build.cleanupInstruction = {
      programId: Keypair.generate().publicKey.toBase58(),
      accounts: [],
      data: ''
    };
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED'
    );
    assert.equal(simulationCalls, callsBefore);
  }, 'Jupiter cleanup instructions are rejected to prevent token-account cleanup side effects');

  await test(async () => {
    const build = makeBuild();
    build.otherInstructions = [{
      programId: Keypair.generate().publicKey.toBase58(),
      accounts: [],
      data: ''
    }];
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED'
    );
  }, 'Jupiter auxiliary instructions are rejected before simulation');

  await test(async () => {
    const build = makeBuild();
    build.tipInstruction = {
      programId: Keypair.generate().publicKey.toBase58(),
      accounts: [],
      data: ''
    };
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_ACCOUNT_SETUP_NOT_ALLOWED'
    );
  }, 'Jupiter tip instructions are rejected before simulation');

  await test(async () => {
    const build = makeBuild();
    build.computeBudgetInstructions = [{
      programId: Keypair.generate().publicKey.toBase58(),
      accounts: [],
      data: ''
    }];
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_COMPUTE_BUDGET_INVALID'
    );
  }, 'unexpected compute-budget program is rejected');

  await test(async () => {
    const build = makeBuild();
    build.swapInstruction.programId = 'not-a-public-key';
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_INSTRUCTION_INVALID'
    );
  }, 'malformed Jupiter instruction is rejected');

  await test(async () => {
    const build = makeBuild();
    build.blockhashWithMetadata.blockhash = [1, 2, 3];
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build, taker: payer, connection }),
      error => error.code === 'JUPITER_BUILD_BLOCKHASH_INVALID'
    );
  }, 'malformed recent blockhash is rejected');

  await test(async () => {
    const failedConnection = {
      simulateTransaction: async () => ({ value: { err: { InstructionError: [0, 'Custom'] }, unitsConsumed: 100000 } })
    };
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build: makeBuild(), taker: payer, connection: failedConnection }),
      error => error.code === 'JUPITER_BUILD_SIMULATION_FAILED'
    );
  }, 'failed transaction simulation is rejected');

  await test(async () => {
    const missingUnits = { simulateTransaction: async () => ({ value: { err: null, unitsConsumed: null } }) };
    await assert.rejects(
      assembleAndSimulateJupiterBuild({ build: makeBuild(), taker: payer, connection: missingUnits }),
      error => error.code === 'JUPITER_BUILD_SIMULATION_UNITS_INVALID'
    );
  }, 'missing compute usage is rejected instead of guessing a limit');

  console.log('All ' + passed + ' Jupiter build tests passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
