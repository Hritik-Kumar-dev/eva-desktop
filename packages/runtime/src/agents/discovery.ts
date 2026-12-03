// Discovers installed coding-agent CLIs without assuming a global install.
//
// Search order: explicit manual override, every PATH entry, then common
// user-local and package-manager bin directories. Executables are validated as
// real files before use. Version probes use argv arrays (never a shell) and a
// short timeout, and authentication detection only looks for the presence of
// config/env vars - it never reads or logs credential values.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentInfo } from '@eva/shared';
import { EXTERNAL_AGENTS, NATIVE_AGENT, type AgentDefinition } from './adapters.js';

export interface ManualAgentPaths {
  [agentId: string]: string | undefined;
}

export interface DiscoveryOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  manual?: ManualAgentPaths;
  extraBinDirs?: string[];
  versionTimeoutMs?: number;
}

export function commonExecutableDirs(home: string): string[] {
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, 'go', 'bin'),
    path.join(home, '.nvm', 'current', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/snap/bin',
    '/opt/homebrew/bin',
    '/opt/local/bin',
  ];
}

function executableNames(binary: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [binary];
  return [binary, `${binary}.exe`, `${binary}.cmd`, `${binary}.bat`];
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(candidate);
    if (!stat.isFile()) return false;
    await fs.promises.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command name against explicit directories, without invoking a shell. */
export async function resolveExecutable(
  binary: string,
  dirs: string[],
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of executableNames(binary, platform)) {
      const candidate = path.resolve(dir, name);
      if (await isExecutableFile(candidate)) {
        try {
          return await fs.promises.realpath(candidate);
        } catch {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

function firstLine(text: string): string | undefined {
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.length > 0);
  return line ? line.slice(0, 160) : undefined;
}

async function probeVersion(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ version?: string; error?: string }> {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const timer = setTimeout(() => {
    try {
      child?.kill();
    } catch {
      // Best effort: the child may have already exited.
    }
  }, timeoutMs);
  try {
    child = Bun.spawn([executable, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        PATH: env.PATH ?? '',
        HOME: env.HOME ?? os.homedir(),
        ...(process.platform === 'win32' ? { SystemRoot: env.SystemRoot ?? '' } : {}),
      },
    });
    const [stdout, stderr, code] = await Promise.all([
      child.stdout ? new Response(child.stdout as ReadableStream<Uint8Array>).text() : Promise.resolve(''),
      child.stderr ? new Response(child.stderr as ReadableStream<Uint8Array>).text() : Promise.resolve(''),
      child.exited,
    ]);
    const version = firstLine(stdout) ?? firstLine(stderr);
    if (code !== 0 && !version) {
      return { error: `Version check exited with code ${code}.` };
    }
    return version ? { version } : {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    await fs.promises.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function detectAuth(
  definition: AgentDefinition,
  home: string,
  env: NodeJS.ProcessEnv
): Promise<boolean | null> {
  if (definition.authEnv.some((key) => Boolean(env[key]?.trim()))) return true;
  for (const relative of definition.configPaths) {
    if (await fileExists(path.join(home, relative))) return true;
  }
  // Config may live in an OS keychain, so absence is not proof of being signed out.
  return null;
}

async function nativeInfo(): Promise<AgentInfo> {
  return {
    id: NATIVE_AGENT.id,
    name: NATIVE_AGENT.name,
    description: NATIVE_AGENT.description,
    kind: 'native',
    installed: true,
    status: 'ready',
    capabilities: NATIVE_AGENT.capabilities,
    authenticated: null,
    configHint: NATIVE_AGENT.configHint,
  };
}

export async function inspectAgent(
  definition: AgentDefinition,
  options: DiscoveryOptions
): Promise<AgentInfo> {
  const home = options.home ?? process.env.HOME ?? os.homedir();
  const env = options.env ?? process.env;
  const manual = options.manual?.[definition.id]?.trim();
  const dirs = [
    ...(manual ? [path.dirname(manual)] : []),
    ...String(env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean),
    ...commonExecutableDirs(home),
    ...(options.extraBinDirs ?? []),
  ];

  let executable: string | undefined;
  let manualError: string | undefined;
  if (manual) {
    const candidate = path.resolve(manual);
    if (await isExecutableFile(candidate)) {
      executable = await fs.promises.realpath(candidate).catch(() => candidate);
    } else {
      manualError = 'The configured executable does not exist or is not executable.';
    }
  } else {
    for (const binary of definition.binaries) {
      executable = await resolveExecutable(binary, dirs);
      if (executable) break;
    }
  }

  if (!executable) {
    return {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      kind: 'external',
      installed: false,
      status: manualError ? 'error' : 'unavailable',
      capabilities: definition.capabilities,
      authenticated: null,
      ...(manualError ? { error: manualError } : { error: `${definition.binaries.join(' or ')} was not found on PATH.` }),
      configHint: definition.configHint,
    };
  }

  const [versionResult, authenticated] = await Promise.all([
    probeVersion(executable, definition.versionArgs, env, options.versionTimeoutMs ?? 5_000),
    detectAuth(definition, home, env),
  ]);

  return {
    id: definition.id,
    name: definition.name,
    description: definition.description,
    kind: 'external',
    installed: true,
    status: 'ready',
    capabilities: definition.capabilities,
    executable,
    ...(versionResult.version ? { version: versionResult.version } : {}),
    authenticated,
    ...(versionResult.error ? { error: versionResult.error } : {}),
    configHint: definition.configHint,
  };
}

export async function discoverAgents(options: DiscoveryOptions = {}): Promise<AgentInfo[]> {
  const [native, ...external] = await Promise.all([
    nativeInfo(),
    ...EXTERNAL_AGENTS.map((definition) => inspectAgent(definition, options)),
  ]);
  return [native, ...external];
}

/** Validate a manually configured executable without running it. */
export async function validateManualExecutable(candidate: string): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false, message: 'Enter an absolute path to the agent executable.' };
  if (!path.isAbsolute(trimmed)) return { ok: false, message: 'Use an absolute path to the executable.' };
  if (!(await isExecutableFile(trimmed))) {
    return { ok: false, message: 'That path does not exist or is not an executable file.' };
  }
  return { ok: true, path: await fs.promises.realpath(trimmed).catch(() => trimmed) };
}
