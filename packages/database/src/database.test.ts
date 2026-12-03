import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvaDatabase } from './database.js';
import type { Workspace } from '@eva/shared';

function workspace(id = 'w1'): Workspace {
  return {
    id,
    name: 'demo',
    root: `/tmp/${id}`,
    createdAt: 1,
    lastOpenedAt: 2,
    git: { isRepository: true, branch: 'main' },
    project: {
      languages: ['TypeScript'],
      packageManagers: ['bun'],
      testCommands: ['bun test'],
      buildCommands: ['bun run build'],
      instructionFiles: [],
      entryPoints: [],
      projectTypes: ['application'],
    },
  };
}

describe('database', () => {
  test('runs migrations and stores workspaces', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    const loaded = db.getWorkspace('w1');
    expect(loaded?.root).toBe('/tmp/w1');
    expect(loaded?.git.branch).toBe('main');
    db.close();
  });

  test('is idempotent across reopen', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'eva-db-'));
    const file = path.join(dir, 'eva.sqlite');
    const first = new EvaDatabase(file);
    first.upsertWorkspace(workspace());
    first.close();

    const second = new EvaDatabase(file);
    expect(second.listWorkspaces()).toHaveLength(1);
    second.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('backfills a conversation agent from its latest agent session', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'eva-db-agent-'));
    const file = path.join(dir, 'eva.sqlite');
    const first = new EvaDatabase(file);
    first.upsertWorkspace(workspace());
    const conversation = first.createConversation('w1', 'Claude chat', 'native');
    first.createAgentSession({
      workspaceId: 'w1',
      conversationId: conversation.id,
      agentId: 'claude-code',
      workingDir: '/tmp/w1',
    });
    // Simulate an older database that already recorded the session before the
    // per-conversation agent column was backfilled.
    first.db.query('DELETE FROM schema_migrations WHERE version = 6').run();
    first.close();

    const second = new EvaDatabase(file);
    expect(second.getConversation(conversation.id)?.agentId).toBe('claude-code');
    second.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('stores conversations and messages in order', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    const conversation = db.createConversation('w1', 'Fix auth');
    db.addMessage({ conversationId: conversation.id, role: 'user', content: 'fix it' });
    db.addMessage({ conversationId: conversation.id, role: 'assistant', content: 'done' });

    const messages = db.listMessages(conversation.id);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    db.close();
  });

  test('cascades deletes from workspace to conversations', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    const conversation = db.createConversation('w1', 'x');
    db.addMessage({ conversationId: conversation.id, role: 'user', content: 'y' });
    db.removeWorkspace('w1');
    expect(db.listConversations()).toHaveLength(0);
    expect(db.listMessages(conversation.id)).toHaveLength(0);
    db.close();
  });

  test('deletes a conversation with its messages and tasks', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    const conversation = db.createConversation('w1', 'remove me');
    const kept = db.createConversation('w1', 'keep me');
    db.addMessage({ conversationId: conversation.id, role: 'user', content: 'y' });
    const task = db.createTask({ conversationId: conversation.id, workspaceId: 'w1', goal: 'work' });
    db.saveContext(conversation.id, [{ role: 'user', content: 'y' }]);

    expect(db.deleteConversation(conversation.id)).toBe(true);
    expect(db.getConversation(conversation.id)).toBeUndefined();
    expect(db.listMessages(conversation.id)).toHaveLength(0);
    expect(db.getTask(task.id)).toBeUndefined();

    expect(db.loadContext(conversation.id)).toBeUndefined();
    expect(db.listConversations()).toHaveLength(1);
    expect(db.listConversations()[0]?.id).toBe(kept.id);
    expect(db.deleteConversation(conversation.id)).toBe(false);
    db.close();
  });

  test('tracks task lifecycle and events', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    const conversation = db.createConversation('w1', 'go');
    const task = db.createTask({ conversationId: conversation.id, workspaceId: 'w1', goal: 'do it' });

    db.updateTask(task.id, {
      status: 'completed',
      summary: 'done',
      changedFiles: ['a.ts'],
      verification: { required: true, verified: true, reason: 'tests passed' },
      completedAt: 5,
    });
    db.addTaskEvent(task.id, 'tool.result', { name: 'run_command', ok: true });

    const loaded = db.getTask(task.id)!;
    expect(loaded.status).toBe('completed');
    expect(loaded.changedFiles).toEqual(['a.ts']);
    expect(loaded.verification?.verified).toBe(true);
    expect(db.listTaskEvents(task.id)).toHaveLength(1);
    db.close();
  });

  test('deduplicates memories and supports lexical search', () => {
    const db = new EvaDatabase(':memory:');
    const first = db.remember({ workspaceId: 'w1', kind: 'fact', text: 'Uses bun for tests' });
    const second = db.remember({ workspaceId: 'w1', kind: 'fact', text: 'uses bun for tests' });
    expect(second.id).toBe(first.id);
    expect(second.hits).toBe(2);

    db.remember({ workspaceId: 'w1', kind: 'fact', text: 'Auth lives in src/auth' });
    expect(db.searchMemories('w1', 'auth')).toHaveLength(1);
    expect(db.listMemories('w1')).toHaveLength(2);
    db.close();
  });

  test('stores providers without secrets', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertProvider({
      id: 'p1',
      kind: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      cloud: true,
      enabled: true,
      models: ['gpt-4.1'],
      createdAt: 1,
    });
    const providers = db.listProviders();
    expect(providers[0]?.label).toBe('OpenAI');
    const columns = db.db.query('PRAGMA table_info(providers)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain('api_key');
    db.close();
  });

  test('stores model roles and preferences as JSON', () => {
    const db = new EvaDatabase(':memory:');
    db.setModelRoles({ main: { providerId: 'p1', model: 'm' } });
    expect(db.getModelRoles().main?.model).toBe('m');
    db.setPreference('autonomy', 'strict');
    expect(db.getPreference('autonomy', 'balanced')).toBe('strict');
    db.close();
  });

  test('rolls back a failed transaction', () => {
    const db = new EvaDatabase(':memory:');
    db.upsertWorkspace(workspace());
    expect(() =>
      db.transaction(() => {
        db.createConversation('w1', 'first');
        throw new Error('boom');
      })
    ).toThrow('boom');
    expect(db.listConversations()).toHaveLength(0);
    db.close();
  });
});
