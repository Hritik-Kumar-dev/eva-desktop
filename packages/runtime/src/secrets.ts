// OS credential storage for provider keys and tokens.
//
// Linux: libsecret's `secret-tool` (GNOME Keyring / KWallet).
// macOS: the login Keychain through `/usr/bin/security`.
// Windows: DPAPI-encrypted files (user-scoped, under the app data directory).
//
// There is deliberately no plaintext fallback. If the OS credential store is
// unavailable, provider setup fails with an actionable error rather than writing
// keys to disk.

import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvaError } from '@eva/shared';

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const SERVICE = 'eva-desktop';

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  program: string,
  args: string[],
  options: { stdin?: string; env?: Record<string, string> } = {}
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
      killSignal: 'SIGKILL',
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => resolve({ code: null, stdout, stderr: String(error) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) child.stdin.write(options.stdin);
    child.stdin.end();
  });
}

export class SecretToolStore implements SecretStore {
  async get(key: string): Promise<string | null> {
    const result = await run('secret-tool', ['lookup', 'service', SERVICE, 'key', key]);
    if (result.code === null) {
      throw new EvaError(
        'provider_misconfigured',
        'The system keyring tool `secret-tool` is not available',
        { hint: 'Install libsecret (package: libsecret-tools) and retry.' }
      );
    }
    if (result.code !== 0 || !result.stdout) return null;
    return result.stdout.replace(/\n$/, '');
  }

  async set(key: string, value: string): Promise<void> {
    if (!value) throw new EvaError('validation', 'Refusing to store an empty secret');
    const result = await run(
      'secret-tool',
      ['store', '--label', `Eva Desktop: ${key}`, 'service', SERVICE, 'key', key],
      { stdin: value }
    );
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not store the credential in the system keyring', {
        hint: 'Check that a keyring daemon (gnome-keyring or KWallet) is running.',
      });
    }
  }

  async delete(key: string): Promise<void> {
    await run('secret-tool', ['clear', 'service', SERVICE, 'key', key]);
  }
}

/** macOS login Keychain. `security` ships with every supported macOS release. */
export class MacKeychainStore implements SecretStore {
  async get(key: string): Promise<string | null> {
    const result = await run('/usr/bin/security', [
      'find-generic-password', '-a', key, '-s', SERVICE, '-w',
    ]);
    if (result.code === null) {
      throw new EvaError('provider_misconfigured', 'The macOS Keychain tool `security` is not available', {
        hint: 'Run Eva from a normal user session with the login Keychain unlocked.',
      });
    }
    // exit 44 is "item could not be found"; anything else is a real failure.
    if (result.code === 44) return null;
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not read the credential from the macOS Keychain', {
        hint: 'Unlock the login Keychain in Keychain Access and retry.',
      });
    }
    return result.stdout.replace(/\n$/, '');
  }

  async set(key: string, value: string): Promise<void> {
    if (!value) throw new EvaError('validation', 'Refusing to store an empty secret');
    const result = await run('/usr/bin/security', [
      'add-generic-password', '-U', '-a', key, '-s', SERVICE,
      '-l', `Eva Desktop: ${key}`, '-w', value,
    ]);
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not store the credential in the macOS Keychain', {
        hint: 'Unlock the login Keychain in Keychain Access and retry.',
      });
    }
  }

  async delete(key: string): Promise<void> {
    await run('/usr/bin/security', ['delete-generic-password', '-a', key, '-s', SERVICE]);
  }
}

/**
 * Windows has no built-in, scriptable credential CLI, so secrets are written to
 * files encrypted with DPAPI (the same user-scoped protection Windows uses for
 * its own credentials). Another user account cannot decrypt them.
 */
export class WindowsDpapiStore implements SecretStore {
  private readonly directory: string;

  constructor(dataDir: string = path.join(os.homedir(), '.eva')) {
    this.directory = path.join(dataDir, 'secrets');
  }

  private file(key: string): string {
    const safe = key.replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(this.directory, `${safe}.dpapi`);
  }

  private async powershell(
    script: string,
    env: Record<string, string>,
    stdin?: string
  ): Promise<RunResult> {
    return run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env, ...(stdin !== undefined ? { stdin } : {}) }
    );
  }

  async get(key: string): Promise<string | null> {
    const file = this.file(key);
    const exists = await readFile(file, 'utf8').then(() => true, () => false);
    if (!exists) return null;
    const result = await this.powershell(
      "$ErrorActionPreference='Stop';" +
        '$encrypted=[IO.File]::ReadAllText($env:EVA_SECRET_FILE);' +
        '$secure=ConvertTo-SecureString -String $encrypted;' +
        "$cred=New-Object System.Management.Automation.PSCredential('eva',$secure);" +
        '[Console]::Out.Write($cred.GetNetworkCredential().Password)',
      { EVA_SECRET_FILE: file }
    );
    if (result.code === null) {
      throw new EvaError('provider_misconfigured', 'Windows PowerShell is not available to read credentials', {
        hint: 'Enable Windows PowerShell and retry.',
      });
    }
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not decrypt the stored credential', {
        hint: 'The credential was saved for a different Windows user account. Sign in as that user or reconnect the provider.',
      });
    }
    return result.stdout || null;
  }

  async set(key: string, value: string): Promise<void> {
    if (!value) throw new EvaError('validation', 'Refusing to store an empty secret');
    await mkdir(this.directory, { recursive: true });
    const file = this.file(key);
    const result = await this.powershell(
      "$ErrorActionPreference='Stop';" +
        '$raw=[Console]::In.ReadToEnd();' +
        '$secure=ConvertTo-SecureString -String $raw -AsPlainText -Force;' +
        '$encrypted=ConvertFrom-SecureString -SecureString $secure;' +
        '[IO.File]::WriteAllText($env:EVA_SECRET_FILE, $encrypted)',
      { EVA_SECRET_FILE: file },
      value
    );
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not store the credential with Windows DPAPI', {
        hint: 'Check that Windows PowerShell runs for this user account and retry.',
      });
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }
}

/** Pick the credential store for the current OS (platform is injectable for tests). */
export function createSecretStore(
  dataDir?: string,
  platform: NodeJS.Platform = process.platform
): SecretStore {
  switch (platform) {
    case 'darwin':
      return new MacKeychainStore();
    case 'win32':
      return new WindowsDpapiStore(dataDir);
    default:
      return new SecretToolStore();
  }
}

/** Test-only store. Never used by the shipped runtime. */
export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}
