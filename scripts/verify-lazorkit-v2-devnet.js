#!/usr/bin/env node
'use strict';

// Read-only verification of the commercial LazorKit V2 Devnet deployment.
// This checks loader metadata and hashes the deployed ELF. A matching source
// build hash must be supplied before the deployment can be marked verified.

const crypto = require('node:crypto');
const { Connection, PublicKey, BPF_LOADER_UPGRADEABLE_PROGRAM_ID } = require('@solana/web3.js');

const PROGRAM_ID = new PublicKey('57bTNWqtYTJbWuLWASKo6GqUTAK6oFDUR5c6hEc6V8nv');
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const RPC_URL = process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const EXPECTED_SHA256 = (process.env.LAZORKIT_EXPECTED_PROGRAMDATA_SHA256 || '').toLowerCase();

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const connection = new Connection(RPC_URL, 'finalized');
  const genesis = await connection.getGenesisHash();
  requireCondition(genesis === DEVNET_GENESIS,
    'RPC endpoint is not Solana Devnet (genesis hash mismatch); refusing to inspect.');

  const programInfo = await connection.getAccountInfo(PROGRAM_ID, 'finalized');
  requireCondition(programInfo, 'Commercial LazorKit V2 program account does not exist on Devnet.');
  requireCondition(programInfo.executable, 'LazorKit program account is not executable.');
  requireCondition(programInfo.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID),
    'LazorKit program is not owned by the upgradeable BPF loader.');
  requireCondition(programInfo.data.length >= 36, 'Program account data is truncated.');
  requireCondition(programInfo.data.readUInt32LE(0) === 2,
    'Program account is not in UpgradeableLoaderState::Program (tag 2).');

  const programDataAddress = new PublicKey(programInfo.data.subarray(4, 36));
  const programDataInfo = await connection.getAccountInfo(programDataAddress, 'finalized');
  requireCondition(programDataInfo, 'ProgramData account referenced by LazorKit is missing.');
  requireCondition(programDataInfo.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID),
    'ProgramData account owner is not the upgradeable BPF loader.');
  requireCondition(programDataInfo.data.length > 13, 'ProgramData account is truncated.');
  requireCondition(programDataInfo.data.readUInt32LE(0) === 3,
    'ProgramData account is not in UpgradeableLoaderState::ProgramData (tag 3).');

  const deploymentSlot = Number(programDataInfo.data.readBigUInt64LE(4));
  const authorityOption = programDataInfo.data[12];
  requireCondition(authorityOption === 0 || authorityOption === 1,
    'ProgramData upgrade-authority option is malformed.');
  const executableOffset = authorityOption === 1 ? 45 : 13;
  requireCondition(programDataInfo.data.length > executableOffset,
    'ProgramData contains no executable bytes after loader metadata.');

  const executable = programDataInfo.data.subarray(executableOffset);
  const sha256 = crypto.createHash('sha256').update(executable).digest('hex');
  const authority = authorityOption === 1
    ? new PublicKey(programDataInfo.data.subarray(13, 45)).toBase58()
    : null;

  const result = {
    cluster: 'devnet',
    genesisHash: genesis,
    programId: PROGRAM_ID.toBase58(),
    programDataAddress: programDataAddress.toBase58(),
    deploymentSlot,
    upgradeAuthority: authority,
    executableBytes: executable.length,
    executableSha256: sha256,
    expectedSha256Provided: Boolean(EXPECTED_SHA256),
    sourceBinaryHashMatch: EXPECTED_SHA256 ? sha256 === EXPECTED_SHA256 : false,
    verification: EXPECTED_SHA256 && sha256 === EXPECTED_SHA256
      ? 'DEPLOYED_BINARY_MATCHES_SUPPLIED_BUILD_HASH'
      : 'INSPECTION_ONLY_SOURCE_BUILD_HASH_NOT_VERIFIED'
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\\n');

  requireCondition(EXPECTED_SHA256,
    'Inspection only: build the pinned commercial source reproducibly and set LAZORKIT_EXPECTED_PROGRAMDATA_SHA256 before claiming binary/source verification.');
  requireCondition(sha256 === EXPECTED_SHA256,
    'Deployed LazorKit executable hash does not match the supplied pinned-source build hash.');
}

main().catch(error => {
  process.stderr.write('LAZORKIT_DEVNET_VERIFY_FAILED: ' + error.message + '\\n');
  process.exitCode = 1;
});
