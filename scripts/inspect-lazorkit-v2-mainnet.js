#!/usr/bin/env node
'use strict';

// Read-only status check. This script cannot deploy, upgrade, sign, or move funds.
const { Connection, PublicKey, BPF_LOADER_UPGRADEABLE_PROGRAM_ID } = require('@solana/web3.js');
const { parseUpgradeableProgramAccount, parseUpgradeableProgramData } = require('../solana-lazorkit-verifier');

const PROGRAM_ID = new PublicKey('LazorFroiVuAjcwwQ2me83vTr5nc5NRxSaTg3pmEXC8');
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const RPC_URL = process.env.SOLANA_MAINNET_RPC_URL || 'https://api.mainnet-beta.solana.com';

async function main() {
  const connection = new Connection(RPC_URL, 'finalized');
  const genesis = await connection.getGenesisHash();
  if (genesis !== MAINNET_GENESIS) throw new Error('RPC endpoint is not Solana Mainnet; refusing inspection.');

  const programInfo = await connection.getAccountInfo(PROGRAM_ID, 'finalized');
  if (!programInfo) {
    process.stdout.write(JSON.stringify({
      cluster: 'mainnet-beta',
      genesisHash: genesis,
      programId: PROGRAM_ID.toBase58(),
      status: 'NOT_DEPLOYED_VENDOR_DEPENDENCY',
      deploymentAllowedFromThisScript: false
    }, null, 2) + '\\n');
    return;
  }

  if (!programInfo.executable || !programInfo.owner.equals(BPF_LOADER_UPGRADEABLE_PROGRAM_ID)) {
    throw new Error('Program account exists but is not an executable upgradeable-loader program.');
  }
  const programDataAddress = parseUpgradeableProgramAccount(programInfo);
  const programDataInfo = await connection.getAccountInfo(programDataAddress, 'finalized');
  const parsed = parseUpgradeableProgramData(programDataInfo);
  process.stdout.write(JSON.stringify({
    cluster: 'mainnet-beta',
    genesisHash: genesis,
    programId: PROGRAM_ID.toBase58(),
    programDataAddress: programDataAddress.toBase58(),
    ...parsed,
    status: 'DEPLOYED_METADATA_ONLY_SOURCE_MATCH_NOT_VERIFIED',
    deploymentAllowedFromThisScript: false
  }, null, 2) + '\\n');
}

main().catch(error => {
  process.stderr.write('LAZORKIT_MAINNET_INSPECTION_FAILED: ' + error.message + '\\n');
  process.exitCode = 1;
});
