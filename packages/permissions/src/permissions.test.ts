import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSensitivePath, resolveAbsolutePath, resolveInsideWorkspace } from './paths.js';
import { assessCommand, decide, isDestructiveCommand } from './policy.js';
import { ApprovalStore, fingerprintAction, stableStringify } from './approval.js';

let root: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eva-ws-'));
  outside = await mkdtemp(path.join(os.tmpdir(), 'eva-outside-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'index.ts'), 'export {};\n');
  await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('workspace boundary', () => {
  test('allows a relative path inside the workspace', async () => {
    const result = await resolveInsideWorkspace(root, 'src/index.ts');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.relativePath).toBe('src/index.ts');
  });

  test('allows a new file whose parent exists', async () => {
    const result = await resolveInsideWorkspace(root, 'src/new-file.ts');
    expect(result.ok).toBe(true);
  });

  test('rejects a relative traversal', async () => {
    const result = await resolveInsideWorkspace(root, '../etc/passwd');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('path_escape');
  });

  test('rejects an absolute path outside the workspace', async () => {
    const result = await resolveInsideWorkspace(root, path.join(outside, 'secret.txt'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('path_escape');
  });

  test('rejects a symlink that escapes the workspace', async () => {
    const result = await resolveInsideWorkspace(root, 'escape.txt');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('path_escape');
  });

  test('rejects sensitive home paths even when inside a workspace', async () => {
    const result = await resolveInsideWorkspace(os.homedir(), '.ssh/id_ed25519');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('sensitive_path');
  });

  test('rejects direct .git access', async () => {
    const result = await resolveInsideWorkspace(root, '.git/config');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('sensitive_path');
  });

  test('rejects null bytes', async () => {
    const result = await resolveInsideWorkspace(root, 'src/index.ts\u0000.png');
    expect(result.ok).toBe(false);
  });

  test('denies sensitive system directories', () => {
    expect(isSensitivePath('/etc/shadow')).toBe(true);
    expect(isSensitivePath('/proc/self/environ')).toBe(true);
  });
});

describe('absolute paths outside the workspace', () => {
  test('allows an explicit absolute file outside the workspace', async () => {
    const target = path.join(outside, 'notes', 'todo.md');
    const result = await resolveAbsolutePath(target);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.absolutePath).toBe(target);
      expect(result.relativePath).toBe('todo.md');
    }
  });

  test('rejects relative paths', async () => {
    const result = await resolveAbsolutePath('notes/todo.md');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid_path');
  });

  test('rejects empty paths and null bytes', async () => {
    expect((await resolveAbsolutePath('')).ok).toBe(false);
    expect((await resolveAbsolutePath(`${path.join(outside, 'a')}\u0000.txt`)).ok).toBe(false);
  });

  test('rejects sensitive paths even when explicitly requested', async () => {
    const result = await resolveAbsolutePath(path.join(os.homedir(), '.ssh', 'id_ed25519'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('sensitive_path');
  });
});

describe('autonomy policy', () => {
  test('balanced allows reads and routine writes, asks for high impact', () => {
    expect(decide('read', 'balanced')).toBe('allow');
    expect(decide('workspace_write', 'balanced')).toBe('allow');
    expect(decide('high_impact', 'balanced')).toBe('ask');
    expect(decide('external', 'balanced')).toBe('ask');
  });

  test('strict asks for every mutation', () => {
    expect(decide('workspace_write', 'strict')).toBe('ask');
  });

  test('readonly denies mutations', () => {
    expect(decide('workspace_write', 'readonly')).toBe('deny');
    expect(decide('external', 'readonly')).toBe('deny');
  });

  test('trusted still asks for external and destructive actions', () => {
    expect(decide('high_impact', 'trusted')).toBe('allow');
    expect(decide('high_impact', 'trusted', { destructive: true })).toBe('ask');
    expect(decide('external', 'trusted')).toBe('ask');
  });

  test('force-push and privilege escalation are destructive', () => {
    expect(isDestructiveCommand(['git', 'push', '--force'])).toBe(true);
    expect(isDestructiveCommand(['sudo', 'apt', 'install', 'x'])).toBe(true);
    expect(isDestructiveCommand(['git', 'status'])).toBe(false);
  });

  test('git push is external and force-push is destructive', () => {
    expect(assessCommand(['git', 'push', 'origin', 'main'])).toMatchObject({
      category: 'external',
      destructive: false,
    });
    expect(assessCommand(['git', 'push', '--force', 'origin', 'main'])).toMatchObject({
      category: 'external',
      destructive: true,
    });
  });
});

describe('approvals', () => {
  test('stable stringify is key-order independent', () => {
    expect(stableStringify({ a: 1, b: { c: 2, d: 3 } })).toBe(
      stableStringify({ b: { d: 3, c: 2 }, a: 1 })
    );
  });

  test('fingerprints differ per action and per workspace', () => {
    const base = { tool: 'run_command', args: { command: 'rm', args: ['a'] }, workspaceId: 'w', category: 'high_impact' as const };
    const a = fingerprintAction(base);
    const b = fingerprintAction({ ...base, args: { command: 'rm', args: ['b'] } });
    const c = fingerprintAction({ ...base, workspaceId: 'other' });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  test('granting one approval does not authorise another', async () => {
    const store = new ApprovalStore();
    const first = store.request({
      taskId: 't',
      workspaceId: 'w',
      category: 'high_impact',
      tool: 'run_command',
      title: 'Run command',
      reason: 'test',
      preview: 'rm -rf build',
      paths: ['build'],
      args: { command: 'rm', args: ['-rf', 'build'] },
    });
    const second = store.request({
      taskId: 't',
      workspaceId: 'w',
      category: 'high_impact',
      tool: 'run_command',
      title: 'Run command',
      reason: 'test',
      preview: 'rm -rf src',
      paths: ['src'],
      args: { command: 'rm', args: ['-rf', 'src'] },
    });

    expect(first.view.fingerprint).not.toBe(second.view.fingerprint);
    store.respond(first.view.id, true);
    expect(await first.decision).toBe(true);
    store.respond(second.view.id, false);
    expect(await second.decision).toBe(false);
  });

  test('expired approvals are denied', async () => {
    const store = new ApprovalStore();
    const pending = store.request({
      taskId: 't',
      workspaceId: 'w',
      category: 'external',
      tool: 'git_push',
      title: 'Push',
      reason: 'test',
      preview: 'git push',
      paths: [],
      args: {},
      ttlMs: 5,
    });
    expect(await pending.decision).toBe(false);
  });

  test('cancelling a task denies its pending approvals', async () => {
    const store = new ApprovalStore();
    const pending = store.request({
      taskId: 't1',
      workspaceId: 'w',
      category: 'external',
      tool: 'git_push',
      title: 'Push',
      reason: 'test',
      preview: 'git push',
      paths: [],
      args: {},
    });
    store.cancelTask('t1');
    expect(await pending.decision).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  test('unknown approval ids are rejected', () => {
    const store = new ApprovalStore();
    expect(store.respond('missing', true)).toBeUndefined();
  });
});

 test('full-access explicitly allows every tool category, including destructive actions', () => {
  for (const category of ['read', 'workspace_write', 'high_impact', 'external'] as const) {
    expect(decide(category, 'full-access', { destructive: true })).toBe('allow');
  }
});
