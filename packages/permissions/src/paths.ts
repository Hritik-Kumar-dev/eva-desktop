// Workspace containment. Every filesystem tool call resolves through here.
//
// The legacy CLI checked `..`-prefixes only, which a symlink trivially escapes.
// This implementation resolves the real path of the target's nearest existing
// ancestor, so symlinks inside a workspace cannot point outside it.

import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type BoundaryFailureCode = 'path_escape' | 'sensitive_path' | 'invalid_path';

export interface BoundarySuccess {
  ok: true;
  absolutePath: string;
  relativePath: string;
}

export interface BoundaryFailure {
  ok: false;
  code: BoundaryFailureCode;
  reason: string;
}

export type BoundaryResult = BoundarySuccess | BoundaryFailure;

const SENSITIVE_HOME_ENTRIES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.password-store',
  '.kube',
  '.docker',
  '.config/eva',
  '.local/share/keyrings',
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/eva-desktop',
  // macOS credential stores and app state
  'Library/Keychains',
  'Library/Application Support/eva-desktop',
  'Library/Application Support/Google/Chrome',
  // Windows credential stores and app state
  'AppData/Roaming/eva-desktop',
  'AppData/Local/eva-desktop',
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Google/Chrome',
];

const SENSITIVE_SYSTEM_PREFIXES = ['/etc', '/root', '/boot', '/proc', '/sys', '/dev', '/run'];

/** Windows system directories that hold OS credentials and configuration. */
function windowsSystemPrefixes(): string[] {
  if (process.platform !== 'win32') return [];
  return [process.env.SystemRoot, process.env.ProgramData].filter(
    (value): value is string => Boolean(value)
  );
}

/** Directory names that carry credentials or agent state, denied for direct file access. */
const SENSITIVE_BASENAMES = new Set(['.git-credentials', 'id_rsa', 'id_ed25519', '.netrc', '.pgpass']);

export function isSensitivePath(absolutePath: string): boolean {
  const home = os.homedir();
  const resolved = path.resolve(absolutePath);

  for (const entry of SENSITIVE_HOME_ENTRIES) {
    const sensitive = path.join(home, entry);
    if (resolved === sensitive || resolved.startsWith(`${sensitive}${path.sep}`)) return true;
  }

  for (const prefix of [...SENSITIVE_SYSTEM_PREFIXES, ...windowsSystemPrefixes()]) {
    if (resolved === prefix || resolved.startsWith(`${prefix}${path.sep}`)) return true;
  }

  const parts = resolved.split(path.sep);
  if (parts.some((part) => SENSITIVE_BASENAMES.has(part))) return true;

  // Direct access to git internals is not allowed; git commands use git itself.
  if (resolved.includes(`${path.sep}.git${path.sep}`) || resolved.endsWith(`${path.sep}.git`)) {
    return true;
  }

  return false;
}

async function nearestExistingAncestor(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      await stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Resolve `requested` (relative to the workspace, or absolute) and prove it is
 * inside the workspace on the real filesystem.
 */
export async function resolveInsideWorkspace(
  workspaceRoot: string,
  requested: string
): Promise<BoundaryResult> {
  if (!requested || requested.includes('\0')) {
    return { ok: false, code: 'invalid_path', reason: 'Path is empty or contains a null byte' };
  }

  let rootReal: string;
  try {
    rootReal = await realpath(workspaceRoot);
  } catch {
    return { ok: false, code: 'invalid_path', reason: `Workspace does not exist: ${workspaceRoot}` };
  }

  const absolute = path.isAbsolute(requested)
    ? path.normalize(requested)
    : path.resolve(rootReal, requested);

  const ancestor = await nearestExistingAncestor(absolute);
  let ancestorReal: string;
  try {
    ancestorReal = await realpath(ancestor);
  } catch {
    return { ok: false, code: 'invalid_path', reason: `Cannot resolve path: ${requested}` };
  }

  const remainder = path.relative(ancestor, absolute);
  const resolved = remainder ? path.join(ancestorReal, remainder) : ancestorReal;

  const relative = path.relative(rootReal, resolved);
  if (relative === '') {
    return { ok: true, absolutePath: resolved, relativePath: '.' };
  }
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return {
      ok: false,
      code: 'path_escape',
      reason: `Path escapes the workspace: ${requested}`,
    };
  }

  if (isSensitivePath(resolved)) {
    return {
      ok: false,
      code: 'sensitive_path',
      reason: `Access to a protected path is denied: ${requested}`,
    };
  }

  return { ok: true, absolutePath: resolved, relativePath: relative.split(path.sep).join('/') };
}

/**
 * Resolve an absolute path that the user explicitly asked Eva to create. The
 * project boundary does not apply, but sensitive paths and symlink escapes do.
 */
export async function resolveAbsolutePath(requested: string): Promise<BoundaryResult> {
  if (!requested || requested.includes('\0')) {
    return { ok: false, code: 'invalid_path', reason: 'Path is empty or contains a null byte' };
  }
  if (!path.isAbsolute(requested)) {
    return { ok: false, code: 'invalid_path', reason: 'Path must be absolute' };
  }

  const absolute = path.normalize(requested);
  const ancestor = await nearestExistingAncestor(absolute);
  let ancestorReal: string;
  try {
    ancestorReal = await realpath(ancestor);
  } catch {
    return { ok: false, code: 'invalid_path', reason: `Cannot resolve path: ${requested}` };
  }

  const remainder = path.relative(ancestor, absolute);
  const resolved = remainder ? path.join(ancestorReal, remainder) : ancestorReal;

  if (isSensitivePath(resolved)) {
    return {
      ok: false,
      code: 'sensitive_path',
      reason: `Access to a protected path is denied: ${requested}`,
    };
  }

  return {
    ok: true,
    absolutePath: resolved,
    relativePath: path.basename(resolved),
  };
}

/** Relative display path for a resolved absolute path inside a workspace. */
export function relativeToWorkspace(workspaceRoot: string, absolutePath: string): string {
  const relative = path.relative(workspaceRoot, absolutePath);
  return relative.split(path.sep).join('/') || '.';
}
