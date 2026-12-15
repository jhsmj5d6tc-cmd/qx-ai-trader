'use strict';

const assert = require('node:assert/strict');
const { PublicKey, SystemProgram } = require('@solana/web3.js');
const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const {
  parseUpgradeableProgramAccount,
  parseUpgradeableProgramData
} = require('./solana-lazorkit-verifier');

function account(data, overrides = {}) {
  return {
    data,
    owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
    executable: true,
    ...overrides
  };
}

function programAccount(programDataAddress) {
  const data = Buffer.alloc(36);
  data.writeUInt32LE(2, 0);
  new PublicKey(programDataAddress).toBuffer().copy(data, 4);
  return data;
}

function programDataAccount({ authority = null, executable = Buffer.from([1, 2, 3]), slot = 123n } = {}) {
  const offset = authority ? 45 : 13;
  const data = Buffer.alloc(offset + executable.length);
  data.writeUInt32LE(3, 0);
  data.writeBigUInt64LE(slot, 4);
  data[12] = authority ? 1 : 0;
  if (authority) new PublicKey(authority).toBuffer().copy(data, 13);
  executable.copy(data, offset);
  return data;
}

function test(name, fn) {
  try {
    fn();
    process.stdout.write('PASS ' + name + '\\n');
  } catch (error) {
    process.stderr.write('FAIL ' + name + ': ' + error.message + '\\n');
    process.exitCode = 1;
  }
}

test('parses Program -> ProgramData pointer', () => {
  const expected = new PublicKey('11111111111111111111111111111111');
  const actual = parseUpgradeableProgramAccount(account(programAccount(expected.toBase58())));
  assert.equal(actual.toBase58(), expected.toBase58());
});

test('rejects non-executable or wrong-owner program account', () => {
  const data = programAccount('11111111111111111111111111111111');
  assert.throws(() => parseUpgradeableProgramAccount(account(data, { executable: false })), /not executable/);
  assert.throws(() => parseUpgradeableProgramAccount(account(data, { owner: SystemProgram.programId })), /owner/);
});

test('rejects malformed Program state tag and truncated data', () => {
  const malformed = programAccount('11111111111111111111111111111111');
  malformed.writeUInt32LE(1, 0);
  assert.throws(() => parseUpgradeableProgramAccount(account(malformed)), /tag 2/);
  assert.throws(() => parseUpgradeableProgramAccount(account(Buffer.alloc(20))), /truncated/);
});

test('parses immutable ProgramData and hashes executable bytes', () => {
  const parsed = parseUpgradeableProgramData(account(programDataAccount()));
  assert.equal(parsed.deploymentSlot, 123);
  assert.equal(parsed.upgradeAuthority, null);
  assert.equal(parsed.executableBytes, 3);
  assert.equal(parsed.executableSha256, '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81');
});

test('parses upgrade authority and executable offset', () => {
  const authority = new PublicKey('11111111111111111111111111111111').toBase58();
  const parsed = parseUpgradeableProgramData(account(programDataAccount({ authority })));
  assert.equal(parsed.upgradeAuthority, authority);
  assert.equal(parsed.executableBytes, 3);
});

test('rejects malformed ProgramData variants, options and missing ELF', () => {
  const wrongTag = programDataAccount();
  wrongTag.writeUInt32LE(2, 0);
  assert.throws(() => parseUpgradeableProgramData(account(wrongTag)), /tag 3/);
  const wrongOption = programDataAccount();
  wrongOption[12] = 2;
  assert.throws(() => parseUpgradeableProgramData(account(wrongOption)), /option/);
  const truncated = Buffer.alloc(12);\n  truncated.writeUInt32LE(3, 0);\n  assert.throws(() => parseUpgradeableProgramData(account(truncated)), /truncated/);
  assert.throws(() => parseUpgradeableProgramData(account(programDataAccount({ executable: Buffer.alloc(0) }))), /no executable bytes/);
});

process.on('exit', () => {
  if (process.exitCode !== 1) process.stdout.write('LazorKit verifier unit tests passed.\\n');
});
