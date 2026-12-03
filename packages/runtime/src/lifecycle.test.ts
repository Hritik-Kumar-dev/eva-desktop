import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvaRuntime } from './runtime.js';
import { MemorySecretStore } from './secrets.js';
import type { Workspace } from '@eva/shared';

let root: string;
let runtime: EvaRuntime;
let workspace: Workspace;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'eva-lifecycle-'));
  await mkdir(path.join(root, 'project'));
  runtime = await EvaRuntime.create({ dataDir: root, secretStore: new MemorySecretStore(),
    fetch: (async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) reject(new DOMException('Aborted', 'AbortError'));
      else signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })) as typeof fetch });
  workspace = await runtime.handle('workspace.add', { path: path.join(root, 'project') }) as Workspace;
  const provider = await runtime.handle('provider.upsert', { kind: 'ollama', label: 'Test', models: ['test'] }) as { id: string };
  await runtime.handle('provider.setRoles', { roles: { main: { providerId: provider.id, model: 'test' } } });
});
afterEach(async () => { await runtime.shutdown(); await rm(root, { recursive: true, force: true }); });

describe('task lifecycle', () => {
  test('local setup does not require the keyring or a GitHub session', async () => {
    let lookups = 0;
    await mkdir(path.join(root, 'local'));
    const local = await EvaRuntime.create({ dataDir: path.join(root, 'local'), secretStore: {
      get: async () => { lookups++; throw new Error('No keyring'); },
      set: async () => { throw new Error('No keyring'); }, delete: async () => {},
    } });
    try {
      await local.handle('provider.upsert', { kind: 'ollama', label: 'Local', models: ['test'] });
      await local.handle('provider.list', {});
      expect(await local.handle('auth.status', {})).toEqual({ authenticated: false });
      expect(lookups).toBe(0);
    } finally { await local.shutdown(); }
  });
  test('exposes pending approvals so the renderer can recover after reconnecting', async () => {
    const pending = runtime.approvals.request({ taskId: 'task', workspaceId: workspace.id, category: 'high_impact', tool: 'delete_file', title: 'Delete file', reason: 'Deletion', preview: 'a.txt', paths: ['a.txt'], args: { path: 'a.txt' } });
    const result = await runtime.handle('approval.list', {}) as { approvals: Array<{ id: string }> };
    expect(result.approvals[0]?.id).toBe(pending.view.id);
    runtime.approvals.respond(pending.view.id, false);
    expect(await runtime.handle('approval.list', {})).toEqual({ approvals: [] });
  });
  test('rejects overlapping tasks in one workspace but permits another workspace', async () => {
    const first = await runtime.handle('chat.send', { workspaceId: workspace.id, content: 'Work' }) as { taskId: string };
    await expect(runtime.handle('chat.send', { workspaceId: workspace.id, content: 'Duplicate' })).rejects.toMatchObject({ code: 'conflict' });
    expect(runtime.db.listConversations(workspace.id)).toHaveLength(1);
    await expect(runtime.handle('workspace.remove', { workspaceId: workspace.id })).rejects.toMatchObject({ code: 'conflict' });
    await expect(runtime.handle('worktree.remove', { workspaceId: workspace.id })).rejects.toMatchObject({ code: 'conflict' });
    await mkdir(path.join(root, 'second'));
    const second = await runtime.handle('workspace.add', { path: path.join(root, 'second') }) as Workspace;
    const next = await runtime.handle('chat.send', { workspaceId: second.id, content: 'Other work' }) as { taskId: string };
    expect(next.taskId).not.toBe(first.taskId);
    await runtime.shutdown();
  });
  test('rejects unknown conversations instead of silently creating a new one', async () => {
    await expect(runtime.handle('chat.send', { workspaceId: workspace.id, conversationId: 'missing', content: 'Work' })).rejects.toMatchObject({ code: 'not_found' });
    expect(runtime.db.listConversations()).toHaveLength(0);
  });
  test('deletes a chat, its messages, and clears it as the resumable conversation', async () => {
    const conversation = runtime.db.createConversation(workspace.id, 'Delete me');
    runtime.db.addMessage({ conversationId: conversation.id, role: 'user', content: 'hi' });
    await runtime.handle('conversation.messages', { conversationId: conversation.id });
    expect(await runtime.handle('conversation.delete', { conversationId: conversation.id })).toEqual({ ok: true });
    expect(runtime.db.getConversation(conversation.id)).toBeUndefined();
    expect(runtime.db.listMessages(conversation.id)).toHaveLength(0);
    expect(await runtime.handle('conversation.resume', { workspaceId: workspace.id })).toEqual({ conversation: null });
    await expect(runtime.handle('conversation.delete', { conversationId: conversation.id })).rejects.toMatchObject({ code: 'not_found' });
  });
  test('restores the selected project conversation and tool context after restart', async () => {
    const older = runtime.db.createConversation(workspace.id, 'Resume me');
    runtime.db.createConversation(workspace.id, 'Newer chat');
    const context = [{ role: 'user', content: 'Remember the test result' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'run_tests', args: {} }] },
      { role: 'tool', toolCallId: 'call', name: 'run_tests', content: 'All 19 tests pass' }];
    runtime.db.saveContext(older.id, context);
    await runtime.handle('conversation.messages', { conversationId: older.id });
    await runtime.shutdown();
    runtime = await EvaRuntime.create({ dataDir: root, secretStore: new MemorySecretStore() });
    expect(await runtime.handle('conversation.resume', { workspaceId: workspace.id })).toMatchObject({ conversation: { id: older.id } });
    expect(runtime.db.loadContext(older.id)).toEqual(context);
  });
  test('marks interrupted tasks as cancelled when the database reopens', async () => {
    const conversation = runtime.db.createConversation(workspace.id, 'Interrupted');
    const task = runtime.db.createTask({ workspaceId: workspace.id, conversationId: conversation.id, goal: 'Work' });
    await runtime.shutdown();
    runtime = await EvaRuntime.create({ dataDir: root, secretStore: new MemorySecretStore() });
    expect(runtime.db.getTask(task.id)?.status).toBe('cancelled');
  });
});

describe('project creation and media preview', () => {
  test('creates, scaffolds and registers a project at an absolute path', async () => {
    const target = path.join(root, 'projects', 'demo-app');
    const created = await runtime.manager.createProject({ path: target, name: 'Demo App', initGit: false });
    expect(created.name).toBe('Demo App');
    expect(created.root).toBe(await realpath(target));
    expect(await readFile(path.join(target, 'README.md'), 'utf8')).toContain('# Demo App');
    expect(runtime.manager.get(created.id)?.root).toBe(created.root);
    expect(runtime.db.getWorkspace(created.id)?.name).toBe('Demo App');
  });
  test('refuses to scaffold over a non-empty folder', async () => {
    const target = path.join(root, 'projects', 'taken');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'keep.txt'), 'user data');
    await expect(runtime.manager.createProject({ path: target, initGit: false })).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('user data');
  });
  test('reports per-file line counts in git status', async () => {
    const file = path.join(workspace.root, 'counted.txt');
    await writeFile(file, 'one\ntwo\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: workspace.root });
    execFileSync('git', ['-c', 'user.email=eva@example.test', '-c', 'user.name=Eva', 'add', '.'], { cwd: workspace.root });
    execFileSync('git', ['-c', 'user.email=eva@example.test', '-c', 'user.name=Eva', 'commit', '-m', 'init'], { cwd: workspace.root });
    await writeFile(file, 'one\nthree\nfour\n');
    const status = await runtime.handle('git.status', { workspaceId: workspace.id }) as {
      stats: { staged: Record<string, { additions: number; deletions: number }>;
        unstaged: Record<string, { additions: number; deletions: number }> };
    };
    expect(status.stats.unstaged['counted.txt']).toEqual({ additions: 2, deletions: 1 });
    expect(status.stats.staged['counted.txt']).toBeUndefined();
  });
  test('serves image previews and reports non-media files', async () => {
    await writeFile(path.join(workspace.root, 'pixel.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    await writeFile(path.join(workspace.root, 'notes.txt'), 'hello');
    const image = await runtime.handle('file.media', { workspaceId: workspace.id, path: 'pixel.png' }) as {
      kind: string | null; mime: string | null; dataUrl: string | null; size: number;
    };
    expect(image.kind).toBe('image');
    expect(image.mime).toBe('image/png');
    expect(image.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(image.size).toBe(8);
    const text = await runtime.handle('file.media', { workspaceId: workspace.id, path: 'notes.txt' }) as { kind: string | null };
    expect(text.kind).toBeNull();
  });
});

describe('restoring agent edits', () => {
  test('restores an unchanged edit and refuses to overwrite subsequent user edits', async () => {
    const file = path.join(workspace.root, 'a.txt');
    await writeFile(file, 'agent');
    await runtime.handle('file.restore', { workspaceId: workspace.id, path: 'a.txt', content: 'original', expectedContent: 'agent' });
    expect(await readFile(file, 'utf8')).toBe('original');
    await writeFile(file, 'user edit');
    await expect(runtime.handle('file.restore', { workspaceId: workspace.id, path: 'a.txt', content: 'original', expectedContent: 'agent' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(file, 'utf8')).toBe('user edit');
  });
  test('does not recursively delete a directory when rejecting a file creation', async () => {
    await mkdir(path.join(workspace.root, 'a.txt'));
    await writeFile(path.join(workspace.root, 'a.txt', 'keep'), 'user data');
    await expect(runtime.handle('file.restore', { workspaceId: workspace.id, path: 'a.txt', content: null, expectedContent: 'agent' })).rejects.toThrow();
    expect(await readFile(path.join(workspace.root, 'a.txt', 'keep'), 'utf8')).toBe('user data');
  });
  test('refuses restore during a running task', async () => {
    await runtime.handle('chat.send', { workspaceId: workspace.id, content: 'Work' });
    await expect(runtime.handle('file.restore', { workspaceId: workspace.id, path: 'a.txt', content: null, expectedContent: null })).rejects.toMatchObject({ code: 'conflict' });
  });
});
