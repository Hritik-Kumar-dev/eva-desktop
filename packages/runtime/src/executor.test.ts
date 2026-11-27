import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalExecutor } from './executor.js';
import { detectGit, detectProject, WorkspaceManager } from './workspace.js';
import type { Workspace } from '@eva/shared';

let root: string;
let outside: string;
let workspace: Workspace;
let executor: LocalExecutor;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eva-exec-'));
  outside = await mkdtemp(path.join(os.tmpdir(), 'eva-outside-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'index.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'bun test' } }));
  await writeFile(path.join(outside, 'secret.txt'), 'top secret\n');
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'leak.txt'));

  const manager = new WorkspaceManager();
  workspace = await manager.add(root);
  executor = new LocalExecutor(workspace);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('local executor', () => {
  test('runs a binary with argv and captures output', async () => {
    const result = await executor.exec(['printf', 'hello %s', 'world']);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('hello world');
  });

  test('does not interpret shell metacharacters', async () => {
    const result = await executor.exec(['printf', '%s', '$(whoami)']);
    expect(result.stdout).toBe('$(whoami)');
  });

  test('reports a non-zero exit code', async () => {
    const result = await executor.exec(['sh', '-c', 'exit 3']);
    expect(result.code).toBe(3);
  });

  test('kills a timed-out process and returns', async () => {
    const started = Date.now();
    const result = await executor.exec(['sleep', '10'], { timeoutMs: 1_000 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 15_000);

  test('supports cancellation', async () => {
    const controller = new AbortController();
    const promise = executor.exec(['sleep', '10'], { signal: controller.signal, timeoutMs: 30_000 });
    setTimeout(() => controller.abort(), 100);
    const result = await promise;
    expect(result.aborted).toBe(true);
  }, 15_000);

  test('filters the inherited environment', async () => {
    process.env.EVA_TEST_SECRET = 'should-not-leak';
    const result = await executor.exec(['sh', '-c', 'printf "%s" "$EVA_TEST_SECRET"']);
    expect(result.stdout).toBe('');
    delete process.env.EVA_TEST_SECRET;
  });

  test('passes explicit environment variables', async () => {
    const result = await executor.exec(['sh', '-c', 'printf "%s" "$FOO"'], { env: { FOO: 'bar' } });
    expect(result.stdout).toBe('bar');
  });

  test('writes and reads a file inside the workspace, creating parents', async () => {
    const written = await executor.writeFile('nested/dir/a.txt', 'content');
    expect(written.relativePath).toBe('nested/dir/a.txt');
    expect(await executor.readFile('nested/dir/a.txt')).toBe('content');
    expect(await readFile(path.join(root, 'nested/dir/a.txt'), 'utf8')).toBe('content');
  });

  test('refuses traversal, absolute escapes and escaping symlinks', async () => {
    await expect(executor.readFile('../etc/passwd')).rejects.toMatchObject({ code: 'path_escape' });
    await expect(executor.readFile(path.join(outside, 'secret.txt'))).rejects.toMatchObject({
      code: 'path_escape',
    });
    await expect(executor.readFile('leak.txt')).rejects.toMatchObject({ code: 'path_escape' });
  });

  test('explicit full access permits paths and command working directories outside the project', async () => {
    const full = new LocalExecutor(workspace, { fullAccess: true });
    const file = path.join(outside, 'full-access.txt');
    await full.writeFile(file, 'authorized');
    expect(await full.readFile(file)).toBe('authorized');
    expect((await full.exec(['pwd'], { cwd: outside })).stdout.trim()).toBe(outside);
    await full.remove(file);
    expect((await full.resolve('.git/config')).ok).toBe(true);
    await expect(full.resolve('bad\0path')).rejects.toThrow('Invalid path');
  });

  test('refuses sensitive files', async () => {
    await expect(executor.resolve('.git/config')).resolves.toMatchObject({ ok: false, code: 'sensitive_path' });
  });

  test('writes and reads an explicit absolute file outside the workspace', async () => {
    const target = path.join(outside, 'notes', 'deep', 'todo.md');
    const written = await executor.writeAbsoluteFile(target, '# outside\n');
    expect(written.absolutePath).toBe(target);
    expect(written.bytes).toBe(Buffer.byteLength('# outside\n'));
    expect(await readFile(target, 'utf8')).toBe('# outside\n');
    expect(await executor.readAbsoluteFile(target)).toBe('# outside\n');
  });

  test('restores or deletes an explicitly written absolute file', async () => {
    const target = path.join(outside, 'notes', 'restore.md');
    await executor.writeAbsoluteFile(target, 'new content');
    await executor.restoreAbsoluteFile(target, 'old content');
    expect(await readFile(target, 'utf8')).toBe('old content');
    await executor.restoreAbsoluteFile(target, null);
    await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('refuses an absolute write to a sensitive path', async () => {
    const target = path.join(os.homedir(), '.ssh', 'eva-do-not-write');
    await expect(executor.writeAbsoluteFile(target, 'nope')).rejects.toMatchObject({
      code: 'sensitive_path',
    });
    await expect(executor.readAbsoluteFile(target)).rejects.toMatchObject({ code: 'sensitive_path' });
  });

  test('caps output', async () => {
    const small = new LocalExecutor(workspace, { maxOutputBytes: 64 });
    const result = await small.exec(['sh', '-c', 'yes x | head -c 1000']);
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(64);
  });

  test('streams output to the callback', async () => {
    const chunks: string[] = [];
    await executor.exec(['printf', 'a\nb\n'], { onStdout: (chunk) => chunks.push(chunk) });
    expect(chunks.join('')).toBe('a\nb\n');
  });
});

describe('workspace management', () => {
  test('detects the project type and commands', async () => {
    const project = await detectProject(root);
    expect(project.languages).toContain('JavaScript');
    expect(project.packageManagers.length).toBeGreaterThan(0);
    expect(project.testCommands.some((command) => command.includes('test'))).toBe(true);
    expect(project.buildCommands.some((command) => command.includes('build'))).toBe(true);
  });

  test('detects git state', async () => {
    const git = await detectGit(root);
    expect(git.isRepository).toBe(false);
  });

  test('refuses the home directory and root', async () => {
    const manager = new WorkspaceManager();
    await expect(manager.add('/')).rejects.toMatchObject({ code: 'workspace_denied' });
    await expect(manager.add(os.homedir())).rejects.toMatchObject({ code: 'workspace_denied' });
  });

  test('re-adding the same root returns the same workspace', async () => {
    const manager = new WorkspaceManager();
    const first = await manager.add(root);
    const second = await manager.add(root);
    expect(second.id).toBe(first.id);
  });

  test('refuses a non-existent directory', async () => {
    const manager = new WorkspaceManager();
    await expect(manager.add(path.join(root, 'missing'))).rejects.toMatchObject({ code: 'invalid_path' });
  });
});
