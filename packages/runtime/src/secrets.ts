// Linux keyring integration via libsecret's `secret-tool`.
//
// There is deliberately no plaintext fallback. If the keyring is unavailable,
// provider setup fails with an actionable error rather than writing keys to
// disk.

import { spawn } from 'node:child_process';
import { EvaError } from '@eva/shared';

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const SERVICE = 'eva-desktop';

function runSecretTool(args: string[], stdin?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('secret-tool', args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000, killSignal: 'SIGKILL' });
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
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
  });
}

export class SecretToolStore implements SecretStore {
  async get(key: string): Promise<string | null> {
    const result = await runSecretTool(['lookup', 'service', SERVICE, 'key', key]);
    if (result.code === null) {
      throw new EvaError(
        'provider_misconfigured',
        'The Linux keyring tool `secret-tool` is not available',
        { hint: 'Install libsecret (package: libsecret-tools) and retry.' }
      );
    }
    if (result.code !== 0 || !result.stdout) return null;
    return result.stdout.replace(/\n$/, '');
  }

  async set(key: string, value: string): Promise<void> {
    if (!value) throw new EvaError('validation', 'Refusing to store an empty secret');
    const result = await runSecretTool(
      ['store', '--label', `Eva Desktop: ${key}`, 'service', SERVICE, 'key', key],
      value
    );
    if (result.code !== 0) {
      throw new EvaError('provider_misconfigured', 'Could not store the credential in the Linux keyring', {
        hint: 'Check that a keyring daemon (gnome-keyring or KWallet) is running.',
      });
    }
  }

  async delete(key: string): Promise<void> {
    await runSecretTool(['clear', 'service', SERVICE, 'key', key]);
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
