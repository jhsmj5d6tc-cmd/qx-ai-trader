#!/usr/bin/env node
'use strict';

// Read-only verification of the commercial LazorKit V2 Devnet deployment.
// This checks loader metadata and hashes the deployed ELF. A matching source
// build hash must be supplied before the deployment can be marked verified.

const { Connection, PublicKey } = require('@solana/web3.js');
const { parseUpgradeableProgramAccount, parseUpgradeableProgramData } = require('../solana-lazorkit-verifier');

const PROGRAM_ID = new PublicKey('57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv');
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const RPC_URL = process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const EXPECTED_SHA256 = (process.env.LAZORKIT_EXPECTED_PROGRAMDATA_SHA256 || '').toLowerCase();
const INSPECT_ONLY = process.env.LAZORKIT_INSPECT_ONLY === 'true';

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const connection = new Connection(RPC_URL, 'finalized');
  const genesis = await connection.getGenesisHash();
  requireCondition(genesis === DEVNET_GENESIS,
    'RPC endpoint is not Solana Devnet (genesis hash mismatch); refusing to inspect.');

  const programInfo = await connection.getAccountInfo(PROGRAM_ID, 'finalized');
  const programDataAddress = parseUpgradeableProgramAccount(programInfo);
  const programDataInfo = await connection.getAccountInfo(programDataAddress, 'finalized');
  const parsed = parseUpgradeableProgramData(programDataInfo);
  const { deploymentSlot, upgradeAuthority: authority, executableBytes, executableSha256: sha256 } = parsed;

  const result = {
    cluster: 'devnet',
    genesisHash: genesis,
    programId: PROGRAM_ID.toBase58(),
    programDataAddress: programDataAddress.toBase58(),
    deploymentSlot,
    upgradeAuthority: authority,
    executableBytes,
    executableSha256: sha256,
    expectedSha256Provided: Boolean(EXPECTED_SHA256),
    sourceBinaryHashMatch: EXPECTED_SHA256 ? sha256 === EXPECTED_SHA256 : false,
    verification: EXPECTED_SHA256 && sha256 === EXPECTED_SHA256
      ? 'DEPLOYED_BINARY_MATCHES_SUPPLIED_BUILD_HASH'
      : 'INSPECTION_ONLY_SOURCE_BUILD_HASH_NOT_VERIFIED'
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');

  requireCondition(EXPECTED_SHA256 || INSPECT_ONLY,
    'Build the pinned commercial source reproducibly and set LAZORKIT_EXPECTED_PROGRAMDATA_SHA256, or explicitly set LAZORKIT_INSPECT_ONLY=true.');
  if (EXPECTED_SHA256) requireCondition(sha256 === EXPECTED_SHA256,
    'Deployed LazorKit executable hash does not match the supplied pinned-source build hash.');
}

main().catch(error => {
  process.stderr.write('LAZORKIT_DEVNET_VERIFY_FAILED: ' + error.message + '\n');
  process.exitCode = 1;
});
