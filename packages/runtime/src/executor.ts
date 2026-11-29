// Local process and filesystem executor.
//
// - No shell: argv is passed to spawn directly.
// - Workspace containment is resolved before every filesystem operation.
// - Processes get their own group so timeout/cancel can kill children.
// - The environment is an allowlist, so provider keys in Eva's own process are
//   never inherited by project commands.

import { spawn } from 'node:child_process';
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { resolveAbsolutePath, resolveInsideWorkspace } from '@eva/permissions';
import { EvaError, type Workspace } from '@eva/shared';
import type { ExecOptions, ExecResult, FileStat, WorkspaceExecutor } from '@eva/tools';

const BASE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'SHELL',
  'USER',
  'LOGNAME',
  'TZ',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'SSH_AUTH_SOCK',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'PULSE_SERVER',
  // Windows
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SystemRoot',
  'windir',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  // macOS
  '__CF_USER_TEXT_ENCODING',
];

const DEFAULT_MAX_OUTPUT = 1024 * 1024;

export interface LocalExecutorOptions {
  fullAccess?: boolean;
  maxOutputBytes?: number;
  baseEnv?: Record<string, string>;
  /** Extra environment keys to pass through (never secrets by default). */
  allowEnv?: string[];
}

function filteredEnv(extra?: Record<string, string>, allow: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...BASE_ENV_ALLOWLIST, ...allow]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export class LocalExecutor implements WorkspaceExecutor {
  readonly workspace: Workspace;
  private readonly maxOutputBytes: number;
  private readonly fullAccess: boolean;
  private readonly allowEnv: string[];

  constructor(workspace: Workspace, options: LocalExecutorOptions = {}) {
    this.workspace = workspace;
    this.fullAccess = options.fullAccess ?? false;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    this.allowEnv = options.allowEnv ?? [];
  }

  async resolve(requested: string) {
    if (this.fullAccess) {
      if (!requested || requested.includes('\0')) throw new EvaError('validation', 'Invalid path');
      const absolutePath = path.resolve(this.workspace.root, requested);
      return { ok: true as const, absolutePath, relativePath: path.relative(this.workspace.root, absolutePath) || '.' };
    }
    return resolveInsideWorkspace(this.workspace.root, requested);
  }

  private async absolute(requested: string): Promise<string> {
    const resolved = await this.resolve(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    return resolved.absolutePath;
  }

  async exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    if (argv.length === 0 || !argv[0]) {
      throw new EvaError('validation', 'No executable was provided');
    }
    for (const part of argv) {
      if (typeof part !== 'string' || part.includes('\0')) {
        throw new EvaError('validation', 'Invalid argument: executable arguments must be strings');
      }
    }

    const cwd = options.cwd ? await this.absolute(options.cwd) : await realpath(this.workspace.root);
    const timeoutMs = options.timeoutMs ?? 120_000;
    const startedAt = Date.now();

    return await new Promise<ExecResult>((resolvePromise) => {
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env: filteredEnv(options.env, this.allowEnv),
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;

      function killGroup(signal: NodeJS.Signals): void {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            // already gone
          }
        }
      }

      function finish(code: number | null, signal: NodeJS.Signals | null): void {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        options.signal?.removeEventListener('abort', onAbort);
        resolvePromise({
          code,
          signal,
          stdout,
          stderr,
          durationMs: Date.now() - startedAt,
          truncated,
          timedOut,
          aborted,
        });
      }

      const cap = (chunk: string, existing: string): string => {
        if (existing.length >= this.maxOutputBytes) {
          truncated = true;
          return existing;
        }
        const next = existing + chunk;
        if (next.length > this.maxOutputBytes) {
          truncated = true;
          return next.slice(0, this.maxOutputBytes);
        }
        return next;
      };

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout = cap(chunk, stdout);
        options.onStdout?.(chunk);
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr = cap(chunk, stderr);
        options.onStderr?.(chunk);
      });

      function terminate(): void {
        killGroup('SIGTERM');
        killTimer = setTimeout(() => killGroup('SIGKILL'), 2_000);
        if (typeof killTimer === 'object' && 'unref' in killTimer) killTimer.unref();
      }

      timeout = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref();

      function onAbort(): void {
        aborted = true;
        terminate();
      }
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.on('error', (error: NodeJS.ErrnoException) => {
        stderr = cap(`${stderr}${error.message}\n`, stderr);
        finish(error.code === 'ENOENT' ? 127 : null, null);
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  async readFile(requested: string, maxBytes = 1024 * 1024): Promise<string> {
    const absolute = await this.absolute(requested);
    const info = await stat(absolute);
    if (!info.isFile()) throw new EvaError('validation', `Not a file: ${requested}`);
    if (info.size <= maxBytes) return readFile(absolute, 'utf8');

    const handle = await open(absolute, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async writeFile(requested: string, content: string): Promise<{ relativePath: string; bytes: number }> {
    const resolved = await this.resolve(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    await mkdir(path.dirname(resolved.absolutePath), { recursive: true });
    await writeFile(resolved.absolutePath, content, 'utf8');
    return { relativePath: resolved.relativePath, bytes: Buffer.byteLength(content, 'utf8') };
  }

  async readAbsoluteFile(requested: string, maxBytes = 1024 * 1024): Promise<string> {
    const resolved = this.fullAccess ? await this.resolve(requested) : await resolveAbsolutePath(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    const info = await stat(resolved.absolutePath);
    if (!info.isFile()) throw new EvaError('validation', `Not a file: ${requested}`);
    if (info.size <= maxBytes) return readFile(resolved.absolutePath, 'utf8');
    const handle = await open(resolved.absolutePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async writeAbsoluteFile(requested: string, content: string): Promise<{ absolutePath: string; bytes: number }> {
    const resolved = this.fullAccess ? await this.resolve(requested) : await resolveAbsolutePath(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    await mkdir(path.dirname(resolved.absolutePath), { recursive: true });
    await writeFile(resolved.absolutePath, content, 'utf8');
    return { absolutePath: resolved.absolutePath, bytes: Buffer.byteLength(content, 'utf8') };
  }

  async restoreAbsoluteFile(requested: string, content: string | null): Promise<{ absolutePath: string }> {
    const resolved = this.fullAccess ? await this.resolve(requested) : await resolveAbsolutePath(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    if (content === null) {
      await rm(resolved.absolutePath, { recursive: false, force: false });
    } else {
      await mkdir(path.dirname(resolved.absolutePath), { recursive: true });
      await writeFile(resolved.absolutePath, content, 'utf8');
    }
    return { absolutePath: resolved.absolutePath };
  }

  async mkdir(requested: string): Promise<{ relativePath: string }> {
    const resolved = await this.resolve(requested);
    if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
    await mkdir(resolved.absolutePath, { recursive: true });
    return { relativePath: resolved.relativePath };
  }

  async remove(requested: string, recursive = false): Promise<void> {
    const absolute = await this.absolute(requested);
    await rm(absolute, { recursive, force: false });
  }

  async rename(from: string, to: string): Promise<void> {
    await rename(await this.absolute(from), await this.absolute(to));
  }

  async stat(requested: string): Promise<FileStat> {
    const absolute = await this.absolute(requested);
    const info = await stat(absolute);
    const link = await lstat(absolute);
    return {
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      isSymbolicLink: link.isSymbolicLink(),
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }

  async readdir(requested: string): Promise<Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>> {
    const absolute = await this.absolute(requested);
    const entries = await readdir(absolute, { withFileTypes: true });
    return entries
      .map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isSymbolicLink: entry.isSymbolicLink(),
      }))
      .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
  }
}
