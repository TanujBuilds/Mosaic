// @ts-check
// Provider API keys at rest. credentials.json keeps its place in the crash-safe
// setup, repair and migration steps, but on a real Mac home its entries are
// sealed with AES-256-GCM. The 256-bit sealing key lives in the login Keychain,
// so the file on disk (and in backups) no longer holds a usable key.
//
// Isolated homes (--home, used by tests and qualification) never touch the
// person's Keychain and keep the plain schema-1 file, as before.
import {execFileSync} from 'node:child_process';
import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';

export const KEYCHAIN_SERVICE = 'Mosaic credentials key';
const ACCOUNT = 'mosaic';
const SECURITY = '/usr/bin/security';
const AAD = Buffer.from('mosaic-credentials-v2');
const NOT_FOUND = 44;
const DUPLICATE = 45;
const keys = new Map();
let defaultKeychain; // a keychain file for in-process tests; unset = login keychain
export function useKeychainFileForTests(file) {
  defaultKeychain = file;
  keys.clear();
}

const keychainArgs = keychain => (keychain ? [keychain] : []);
function security(args, keychain) {
  return execFileSync(SECURITY, [...args, ...keychainArgs(keychain)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  }).trim();
}
function unavailable() {
  return Error(
    'Mosaic could not use your login Keychain to protect provider keys. Unlock your Mac session (or the login Keychain) and try again.',
  );
}

// Read the sealing key, creating it once when `create` is set. `keychain` is a
// keychain file path for tests; production uses the default (login) keychain.
export function keychainKey({create = false, keychain = defaultKeychain} = {}) {
  const cacheKey = keychain ?? '';
  if (keys.has(cacheKey)) return keys.get(cacheKey);
  const find = () => {
    try {
      const hex = security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ACCOUNT, '-w'], keychain);
      if (!/^[0-9a-f]{64}$/.test(hex)) throw Error('Mosaic credentials key in the Keychain is not valid');
      return Buffer.from(hex, 'hex');
    } catch (error) {
      if (error.status === NOT_FOUND) return null;
      if (error.status === undefined) throw error;
      throw unavailable();
    }
  };
  let key = find();
  if (!key && create) {
    try {
      // -T lets /usr/bin/security (which Mosaic calls) read it without a prompt.
      security(
        [
          'add-generic-password',
          '-s',
          KEYCHAIN_SERVICE,
          '-a',
          ACCOUNT,
          '-l',
          KEYCHAIN_SERVICE,
          '-T',
          SECURITY,
          '-w',
          randomBytes(32).toString('hex'),
        ],
        keychain,
      );
    } catch (error) {
      if (error.status !== DUPLICATE) throw unavailable();
    }
    key = find();
  }
  if (!key) throw Error('The Mosaic credentials key is missing from your login Keychain');
  keys.set(cacheKey, key);
  return key;
}

export function forgetKeychainKeys() {
  keys.clear();
}

// Whether this installation keeps provider keys sealed with the Keychain.
export const usesKeychain = paths => !paths.isolated && process.platform === 'darwin';

export const isSealed = raw => raw?.schema === 2 && raw.cipher === 'aes-256-gcm';

export function sealCredentials(credentials, key) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  return {
    schema: 2,
    cipher: 'aes-256-gcm',
    keychain: KEYCHAIN_SERVICE,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function openSealed(raw, key) {
  const keysOf = Object.keys(raw).sort().join();
  if (keysOf !== 'cipher,data,iv,keychain,schema,tag' || raw.keychain !== KEYCHAIN_SERVICE)
    throw Error('Invalid private credentials');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    return JSON.parse(
      Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8'),
    );
  } catch {
    throw Error('Private credentials could not be unlocked with the Mosaic key in your login Keychain');
  }
}

// What to write to a credential file: sealed on a real Mac home, plain otherwise.
export function credentialFileValue(paths, credentials, {keychain} = /** @type {{keychain?: any}} */ ({})) {
  if (isSealed(credentials) || !usesKeychain(paths)) return credentials;
  return sealCredentials(credentials, keychainKey({create: true, keychain}));
}

// Turn a credential file's JSON into plain {schema: 1, entries}.
export function openCredentialFile(raw, {keychain} = /** @type {{keychain?: any}} */ ({})) {
  return isSealed(raw) ? openSealed(raw, keychainKey({keychain})) : raw;
}
