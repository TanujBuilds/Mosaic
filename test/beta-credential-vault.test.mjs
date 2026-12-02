import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  credentialFileValue,
  forgetKeychainKeys,
  isSealed,
  keychainKey,
  openSealed,
  sealCredentials,
  useKeychainFileForTests,
  usesKeychain,
} from '../src/beta/credential-vault.mjs';
import {locations} from '../src/beta/files.mjs';

const credentials = {schema: 1, entries: {'worker-key': 'sk-test-0123456789abcdef'}};

test('sealed credentials open only with the same key and untouched bytes', () => {
  const key = randomBytes(32),
    sealed = sealCredentials(credentials, key);
  assert.ok(isSealed(sealed));
  assert.ok(!JSON.stringify(sealed).includes('sk-test'), 'the key text must not appear in the file');
  assert.deepEqual(openSealed(sealed, key), credentials);
  assert.notEqual(sealCredentials(credentials, key).iv, sealed.iv, 'each write uses a fresh IV');
  assert.throws(() => openSealed(sealed, randomBytes(32)), /could not be unlocked/);
  const data = Buffer.from(sealed.data, 'base64');
  data[0] ^= 1;
  assert.throws(() => openSealed({...sealed, data: data.toString('base64')}, key), /could not be unlocked/);
  assert.throws(() => openSealed({...sealed, extra: 1}, key), /Invalid private credentials/);
});

test('isolated homes never use the Keychain and keep the plain file', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'mosaic-vault-'));
  try {
    const paths = locations(home, true);
    assert.equal(usesKeychain(paths), false);
    assert.equal(credentialFileValue(paths, credentials), credentials);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

// Uses a throwaway keychain file, never the person's login keychain.
test(
  'a real Mac home seals keys with a key kept in the Keychain',
  {skip: process.platform !== 'darwin'},
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mosaic-vault-kc-')),
      keychain = path.join(dir, 'test.keychain-db'),
      password = randomBytes(12).toString('hex');
    execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychain]);
    try {
      execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychain]);
      useKeychainFileForTests(keychain);
      assert.throws(() => keychainKey(), /missing/);
      const key = keychainKey({create: true});
      assert.equal(key.length, 32);
      forgetKeychainKeys();
      assert.deepEqual(keychainKey({create: true}), key, 'an existing key is reused, never replaced');

      const home = path.join(dir, 'home'),
        paths = locations(home, false);
      mkdirSync(paths.configDir, {recursive: true, mode: 0o700});
      execFileSync('/bin/chmod', ['700', home, path.dirname(paths.root), paths.root, paths.configDir]);
      writeFileSync(paths.credentials, JSON.stringify(credentials), {mode: 0o600});
      const settings = await import('../src/beta/settings.mjs');
      assert.equal(settings.credentialStorage(paths), 'plain');
      assert.equal(await settings.sealCredentialsAtRest(paths), true);
      const onDisk = JSON.parse(readFileSync(paths.credentials, 'utf8'));
      assert.ok(isSealed(onDisk));
      assert.ok(!readFileSync(paths.credentials, 'utf8').includes('sk-test'));
      assert.equal(settings.credentialStorage(paths), 'sealed');
      assert.deepEqual(settings.readCredentialsSync(paths), credentials);
      assert.equal(await settings.sealCredentialsAtRest(paths), false, 'already sealed');

      assert.equal(await settings.unsealCredentialsAtRest(paths), true);
      assert.deepEqual(JSON.parse(readFileSync(paths.credentials, 'utf8')), credentials);
      assert.equal(settings.credentialStorage(paths), 'plain');
    } finally {
      useKeychainFileForTests(undefined);
      try {
        execFileSync('/usr/bin/security', ['delete-keychain', keychain], {stdio: 'ignore'});
      } catch {}
      rmSync(dir, {recursive: true, force: true});
    }
  },
);
