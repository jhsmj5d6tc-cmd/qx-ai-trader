'use strict';

const crypto = require('node:crypto');
const { PublicKey } = require('@solana/web3.js');
const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function parseUpgradeableProgramAccount(accountInfo, loaderId = BPF_LOADER_UPGRADEABLE_PROGRAM_ID) {
  requireCondition(accountInfo, 'Program account is missing.');
  requireCondition(accountInfo.executable, 'Program account is not executable.');
  requireCondition(accountInfo.owner.equals(loaderId), 'Program account owner is not the upgradeable BPF loader.');
  requireCondition(Buffer.isBuffer(accountInfo.data) && accountInfo.data.length >= 36, 'Program account data is truncated.');
  requireCondition(accountInfo.data.readUInt32LE(0) === 2, 'Program account is not UpgradeableLoaderState::Program (tag 2).');
  return new PublicKey(accountInfo.data.subarray(4, 36));
}

function parseUpgradeableProgramData(accountInfo, loaderId = BPF_LOADER_UPGRADEABLE_PROGRAM_ID) {
  requireCondition(accountInfo, 'ProgramData account is missing.');
  requireCondition(accountInfo.owner.equals(loaderId), 'ProgramData account owner is not the upgradeable BPF loader.');
  requireCondition(Buffer.isBuffer(accountInfo.data) && accountInfo.data.length >= 13, 'ProgramData account is truncated.');
  requireCondition(accountInfo.data.readUInt32LE(0) === 3, 'ProgramData account is not UpgradeableLoaderState::ProgramData (tag 3).');

  const deploymentSlot = Number(accountInfo.data.readBigUInt64LE(4));
  const authorityOption = accountInfo.data[12];
  requireCondition(authorityOption === 0 || authorityOption === 1, 'ProgramData upgrade-authority option is malformed.');
  const executableOffset = authorityOption === 1 ? 45 : 13;
  requireCondition(accountInfo.data.length > executableOffset, 'ProgramData contains no executable bytes after loader metadata.');

  const authority = authorityOption === 1
    ? new PublicKey(accountInfo.data.subarray(13, 45)).toBase58()
    : null;
  const executable = accountInfo.data.subarray(executableOffset);
  return {
    deploymentSlot,
    upgradeAuthority: authority,
    executableBytes: executable.length,
    executableSha256: crypto.createHash('sha256').update(executable).digest('hex')
  };
}

module.exports = { parseUpgradeableProgramAccount, parseUpgradeableProgramData };
