import { expect, test } from 'bun:test';
import { shellArgv } from './shell.js';

test('Windows shell mode runs commands through cmd.exe', () => {
  expect(shellArgv('echo hello && dir', 'win32', 'C:\\Windows\\System32\\cmd.exe')).toEqual([
    'C:\\Windows\\System32\\cmd.exe',
    '/d',
    '/s',
    '/c',
    'echo hello && dir',
  ]);
});

test('Windows shell mode falls back to cmd.exe when COMSPEC is unset or empty', () => {
  expect(shellArgv('dir', 'win32', undefined)).toEqual(['cmd.exe', '/d', '/s', '/c', 'dir']);
  expect(shellArgv('dir', 'win32', '')).toEqual(['cmd.exe', '/d', '/s', '/c', 'dir']);
});

test('POSIX shell mode runs commands through /bin/sh without altering them', () => {
  for (const platform of ['darwin', 'linux', 'freebsd'] as const) {
    expect(shellArgv('ls | wc -l', platform)).toEqual(['/bin/sh', '-c', 'ls | wc -l']);
  }
});
