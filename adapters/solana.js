'use strict';

const SOLANA_DEVNET_CAIP2 = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

function encodeBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const input = Buffer.from(bytes);
  if (!input.length) return '';
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros++;
  if (zeros === input.length) return '1'.repeat(zeros);
  const digits = [0];
  for (let i = zeros; i < input.length; i++) {
    let carry = input[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] * 256;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let result = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) result += alphabet[digits[i]];
  return result;
}

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('MISSING_' + name);
  return value.trim();
}

function createSolanaAdapter(options = {}) {
  const env = options.env || process.env;
  const cluster = String(options.cluster || env.QX_SOLANA_CLUSTER || 'devnet').toLowerCase();
  if (cluster !== 'devnet') {
    throw new Error('SOLANA_ADAPTER_MAINNET_DISABLED_UNTIL_DEVNET_SIGNING_AND_SWAP_TESTS_PASS');
  }

  let Turnkey = options.Turnkey;
  let TurnkeySigner = options.TurnkeySigner;
  let Connection = options.Connection;
  let VersionedTransaction = options.VersionedTransaction;
  let Transaction = options.Transaction;
  let PublicKey = options.PublicKey;
  if (!Turnkey || !TurnkeySigner || !Connection || !VersionedTransaction || !Transaction) {
    ({ Turnkey } = require('@turnkey/sdk-server'));
    ({ TurnkeySigner } = require('@turnkey/solana'));
    ({ Connection, VersionedTransaction, Transaction, PublicKey } = require('@solana/web3.js'));
  }

  const organizationId = required(env.TURNKEY_ORGANIZATION_ID, 'TURNKEY_ORGANIZATION_ID');
  const apiPublicKey = required(env.TURNKEY_API_PUBLIC_KEY, 'TURNKEY_API_PUBLIC_KEY');
  const apiPrivateKey = required(env.TURNKEY_API_PRIVATE_KEY, 'TURNKEY_API_PRIVATE_KEY');
  const rpcUrl = String(options.rpcUrl || env.SOLANA_RPC_URL || 'https://api.devnet.solana.com').trim();
  const commitment = 'confirmed';
  // Signing is a separate, explicit kill-switch. It stays off until the full
  // transaction instruction policy and end-to-end Devnet swap tests are audited.
  const signingEnabled = env.QX_TURNKEY_SIGNING_ENABLED === 'true';
  // Signing additionally requires an audited, transaction-specific policy validator.
  // The production worker does not inject one yet, so enabling the env switch alone
  // can never authorize an unreviewed Raydium transaction.
  const validateTransactionPolicy = options.validateTransactionPolicy;
  if (signingEnabled && typeof validateTransactionPolicy !== 'function') {
    throw new Error('SOLANA_TRANSACTION_POLICY_VALIDATOR_UNAVAILABLE');
  }
  const turnkey = new Turnkey({
    apiBaseUrl: 'https://api.turnkey.com',
    apiPublicKey,
    apiPrivateKey,
    defaultOrganizationId: organizationId
  });
  const client = turnkey.apiClient();
  const signer = new TurnkeySigner({ client, organizationId });
  const connection = options.connection || new Connection(rpcUrl, commitment);

  function walletAddress(session) {
    const address = session && (session.walletAddress || session.wallet_address || session.wallet);
    return required(address, 'SESSION_SOLANA_WALLET_ADDRESS');
  }

  function deserialize(unsignedTransaction) {
    if (typeof unsignedTransaction !== 'string' || unsignedTransaction.length < 32 ||
        unsignedTransaction.length > 3_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(unsignedTransaction)) {
      throw new Error('INVALID_UNSIGNED_SOLANA_TRANSACTION');
    }
    const bytes = Buffer.from(unsignedTransaction, 'base64');
    if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== unsignedTransaction.replace(/=+$/, '')) {
      throw new Error('INVALID_UNSIGNED_SOLANA_TRANSACTION');
    }
    try {
      return VersionedTransaction.deserialize(bytes);
    } catch {
      return Transaction.from(bytes);
    }
  }

  function transactionFeePayer(transaction) {
    if (transaction && transaction.message && Array.isArray(transaction.message.staticAccountKeys)) {
      return transaction.message.staticAccountKeys[0]?.toBase58?.() || null;
    }
    return transaction && transaction.feePayer && transaction.feePayer.toBase58
      ? transaction.feePayer.toBase58()
      : null;
  }

  async function assertRecentBlockhash(transaction, message) {
    const recentBlockhash = message && message.recentBlockhash
      ? message.recentBlockhash : transaction && transaction.recentBlockhash;
    if (typeof recentBlockhash !== 'string' || !recentBlockhash.trim()) {
      throw new Error('SOLANA_RECENT_BLOCKHASH_MISSING');
    }
    if (typeof connection.isBlockhashValid !== 'function') {
      throw new Error('SOLANA_BLOCKHASH_VALIDATION_UNAVAILABLE');
    }
    const result = await connection.isBlockhashValid(recentBlockhash, commitment);
    if (!result || result.value !== true) throw new Error('SOLANA_RECENT_BLOCKHASH_EXPIRED');
  }

  async function inspectTransactionMessage(transaction) {
    const message = transaction && transaction.message;
    await assertRecentBlockhash(transaction, message);
    if (!message) {
      const legacyInstructions = transaction && transaction.instructions;
      if (!Array.isArray(legacyInstructions) || legacyInstructions.length > 32) {
        throw new Error('SOLANA_TRANSACTION_MESSAGE_MISSING');
      }
      const instructions = legacyInstructions.map((instruction, index) => {
        const programId = instruction.programId && instruction.programId.toBase58
          ? instruction.programId.toBase58() : null;
        const accountMetas = (instruction.keys || []).map(meta => ({
          address: meta.pubkey && meta.pubkey.toBase58 ? meta.pubkey.toBase58() : null,
          signer: meta.isSigner === true,
          writable: meta.isWritable === true
        }));
        if (!programId || accountMetas.some(account => !account.address)) {
          throw new Error('SOLANA_LEGACY_INSTRUCTION_INVALID');
        }
        const dataBase64 = Buffer.from(instruction.data || []).toString('base64');
        if (dataBase64.length > 4096) throw new Error('SOLANA_INSTRUCTION_DATA_TOO_LARGE');
        return { index, programId, accounts: accountMetas, dataBase64 };
      });
      if (instructions.length === 0) throw new Error('SOLANA_TRANSACTION_HAS_NO_INSTRUCTIONS');
      return {
        accountKeys: [],
        instructions,
        addressLookupTableCount: 0
      };
    }
    let lookupAccounts = [];
    const lookups = Array.isArray(message.addressTableLookups) ? message.addressTableLookups : [];
    if (lookups.length > 8) throw new Error('SOLANA_TOO_MANY_ADDRESS_LOOKUP_TABLES');
    for (const lookup of lookups) {
      if (!lookup || !lookup.accountKey) throw new Error('SOLANA_INVALID_ADDRESS_LOOKUP_REFERENCE');
      if (!PublicKey) ({ PublicKey } = require('@solana/web3.js'));
      const address = typeof lookup.accountKey.toBase58 === 'function'
        ? lookup.accountKey : new PublicKey(lookup.accountKey);
      const response = await connection.getAddressLookupTable(address, { commitment });
      if (!response || !response.value) throw new Error('SOLANA_ADDRESS_LOOKUP_TABLE_UNAVAILABLE');
      lookupAccounts.push(response.value);
    }

    let accountKeys;
    if (typeof message.getAccountKeys === 'function') {
      accountKeys = message.getAccountKeys({ addressLookupTableAccounts: lookupAccounts });
    } else {
      accountKeys = message.staticAccountKeys || [];
      if (lookups.length) throw new Error('SOLANA_ADDRESS_LOOKUP_RESOLUTION_UNSUPPORTED');
    }
    const keyCount = Number(accountKeys.length || 0);
    const keys = Array.from({ length: keyCount }, (_, index) => {
      const key = typeof accountKeys.get === 'function' ? accountKeys.get(index) : accountKeys[index];
      if (!key || typeof key.toBase58 !== 'function') throw new Error('SOLANA_INVALID_RESOLVED_ACCOUNT_KEY');
      return {
        address: key.toBase58(),
        signer: typeof message.isAccountSigner === 'function' ? message.isAccountSigner(index) === true : index < Number(message.header && message.header.numRequiredSignatures || 0),
        writable: typeof message.isAccountWritable === 'function' ? message.isAccountWritable(index) === true : false
      };
    });
    if (!keys.length || keys.length > 128) throw new Error('SOLANA_RESOLVED_ACCOUNT_KEY_COUNT_INVALID');
    if (keys[0].signer !== true || keys[0].writable !== true) {
      throw new Error('SOLANA_FEE_PAYER_PRIVILEGES_INVALID');
    }

    if (!Array.isArray(message.compiledInstructions) || message.compiledInstructions.length === 0) {
      throw new Error('SOLANA_TRANSACTION_INSTRUCTIONS_MISSING');
    }
    const compiled = message.compiledInstructions;
    if (compiled.length > 32) throw new Error('SOLANA_INSTRUCTION_COUNT_UNSUPPORTED');
    const instructions = compiled.map((instruction, index) => {
      const programIndex = Number(instruction.programIdIndex);
      const programId = keys[programIndex] && keys[programIndex].address;
      const indexes = instruction.accountKeyIndexes || instruction.accounts || [];
      if (!Number.isInteger(programIndex) || !programId ||
          !(Array.isArray(indexes) || ArrayBuffer.isView(indexes))) {
        throw new Error('SOLANA_COMPILED_INSTRUCTION_INVALID');
      }
      const accounts = indexes.map(accountIndex => {
        const key = keys[accountIndex];
        if (!key) throw new Error('SOLANA_INSTRUCTION_ACCOUNT_INDEX_INVALID');
        return key;
      });
      const data = instruction.data;
      const dataBase64 = typeof data === 'string'
        ? data
        : Buffer.from(data || []).toString('base64');
      if (dataBase64.length > 4096) throw new Error('SOLANA_INSTRUCTION_DATA_TOO_LARGE');
      return { index, programId, accounts, dataBase64 };
    });
    return { accountKeys: keys, instructions, addressLookupTableCount: lookupAccounts.length };
  }

  function transactionSignature(transaction) {
    const firstSignature = transaction && Array.isArray(transaction.signatures)
      ? transaction.signatures[0]
      : null;
    const signature = firstSignature && firstSignature.signature
      ? firstSignature.signature
      : (firstSignature || (transaction && transaction.signature));
    if (!signature || Buffer.from(signature).length !== 64) {
      throw new Error('TURNKEY_DID_NOT_RETURN_SOLANA_SIGNATURE');
    }
    const encoded = encodeBase58(signature);
    if (encoded.length < 80) throw new Error('INVALID_SOLANA_SIGNATURE');
    return encoded;
  }

  return {
    async prepareAndSign({ job, session, sessionSecret }) {
      if (!job || String(job.network).toLowerCase() !== 'solana') throw new Error('UNSUPPORTED_NETWORK');
      if (!signingEnabled) throw new Error('TURNKEY_SIGNING_DISABLED_PENDING_TRANSACTION_POLICY_AUDIT');
      const address = walletAddress(session);
      let identity;
      try { identity = JSON.parse(sessionSecret); } catch { throw new Error('INVALID_TURNKEY_SESSION_IDENTITY'); }
      if (!identity || identity.provider !== 'turnkey' ||
          typeof identity.walletId !== 'string' || !identity.walletId.trim() ||
          identity.walletAddress !== address) {
        throw new Error('TURNKEY_SESSION_WALLET_IDENTITY_MISMATCH');
      }
      const transaction = deserialize(job.unsignedTransaction);
      const feePayer = transactionFeePayer(transaction);
      if (!feePayer || feePayer !== address) throw new Error('SOLANA_FEE_PAYER_SESSION_WALLET_MISMATCH');
      if (typeof validateTransactionPolicy !== 'function') {
        throw new Error('SOLANA_TRANSACTION_POLICY_VALIDATOR_UNAVAILABLE');
      }
      const inspection = await inspectTransactionMessage(transaction);
      const policy = await validateTransactionPolicy({ transaction, inspection, job, session, walletAddress: address, cluster });
      if (!policy || policy.allowed !== true) {
        throw new Error((policy && policy.code) || 'SOLANA_TRANSACTION_POLICY_REJECTED');
      }
      const signed = await signer.signTransaction(transaction, address);
      const serialized = signed.serialize();
      if (!serialized || !serialized.length) throw new Error('EMPTY_SIGNED_SOLANA_TRANSACTION');
      return {
        serializedTransaction: Buffer.from(serialized).toString('base64'),
        txSignature: transactionSignature(signed)
      };
    },

    async broadcast(serializedTransaction) {
      // Defense in depth: do not allow a caller to bypass the signing kill-switch
      // and broadcast a transaction through the adapter directly.
      if (!signingEnabled) throw new Error('TURNKEY_BROADCAST_DISABLED_PENDING_TRANSACTION_POLICY_AUDIT');
      if (typeof serializedTransaction !== 'string' || !serializedTransaction) {
        throw new Error('INVALID_SIGNED_SOLANA_TRANSACTION');
      }
      const signature = await connection.sendRawTransaction(
        Buffer.from(serializedTransaction, 'base64'),
        { skipPreflight: false, maxRetries: 3, preflightCommitment: commitment }
      );
      return { signature };
    },

    async confirm(signature) {
      required(signature, 'SOLANA_TRANSACTION_SIGNATURE');
      const confirmation = await connection.confirmTransaction(signature, commitment);
      if (confirmation && confirmation.value && confirmation.value.err) {
        return { verified: true, signature, status: 'failed', receipt: confirmation.value };
      }
      const response = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const status = response && response.value && response.value[0];
      if (!status || status.err) {
        return { verified: Boolean(status && status.err), signature, status: status && status.err ? 'failed' : 'processed', receipt: status || null };
      }
      const confirmationStatus = status.confirmationStatus;
      if (!['confirmed', 'finalized'].includes(confirmationStatus)) {
        return { verified: false, signature, status: 'processed', receipt: status };
      }
      return { verified: true, signature, status: confirmationStatus, receipt: status };
    }
  };
}

module.exports = { createSolanaAdapter, encodeBase58, SOLANA_DEVNET_CAIP2 };
