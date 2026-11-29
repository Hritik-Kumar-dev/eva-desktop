import { expect, test } from 'bun:test';
import {
  createSecretStore,
  MacKeychainStore,
  SecretToolStore,
  WindowsDpapiStore,
} from './secrets.js';

test('selects the macOS Keychain store on darwin', () => {
  expect(createSecretStore('/tmp/eva-secret-test', 'darwin')).toBeInstanceOf(MacKeychainStore);
});

test('selects the DPAPI file store on Windows', () => {
  expect(createSecretStore('/tmp/eva-secret-test', 'win32')).toBeInstanceOf(WindowsDpapiStore);
});

test('falls back to the system keyring store on Linux and other POSIX platforms', () => {
  for (const platform of ['linux', 'freebsd', 'openbsd', 'aix'] as const) {
    expect(createSecretStore('/tmp/eva-secret-test', platform)).toBeInstanceOf(SecretToolStore);
  }
});
