import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvaRuntime } from '../runtime.js';
import { MemorySecretStore } from '../secrets.js';
import type { Workspace } from '@eva/shared';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitForTask(runtime: EvaRuntime, taskId: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const task = runtime.db.getTask(taskId);
    if (task && task.status !== 'running') return;
    await Bun.sleep(50);
  }
  throw new Error('external agent task did not finish');
}

describe('external agent runtime integration', () => {
  test('runs a manually configured CLI in the project, captures its session and resumes it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-runtime-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const argsFile = path.join(root, 'args.log');
    const cwdFile = path.join(root, 'cwd.log');
    const executable = path.join(bin, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
printf '%s\\n' "$*" >> "${argsFile}"
pwd >> "${cwdFile}"
echo '{"type":"system","subtype":"init","session_id":"fake-session"}'
echo '{"type":"assistant","session_id":"fake-session","message":{"content":[{"type":"text","text":"first reply"}]}}'
exit 0
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);

    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const runtime = await EvaRuntime.create({
      dataDir: path.join(root, 'data'),
      secretStore: new MemorySecretStore(),
    });
    try {
      const workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      const configured = (await runtime.handle('agent.configure', {
        agentId: 'claude-code',
        executable,
      })) as { agents: Array<{ id: string; installed: boolean; version?: string }> };
      expect(configured.agents.find((agent) => agent.id === 'claude-code')?.installed).toBe(true);

      const first = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'Do the thing',
        agentId: 'claude-code',
      })) as { taskId: string; conversationId: string };
      await waitForTask(runtime, first.taskId);

      const task = runtime.db.getTask(first.taskId);
      expect(task?.status).toBe('unverified');
      const messages = runtime.db.listMessages(first.conversationId);
      expect(messages.at(-1)?.role).toBe('assistant');
      expect(messages.at(-1)?.content).toContain('first reply');
      const session = runtime.db.latestAgentSession(first.conversationId, 'claude-code');
      expect(session?.status).toBe('completed');
      expect(session?.externalSessionId).toBe('fake-session');
      expect(session?.workingDir).toBe(project);
      expect(fs.readFileSync(cwdFile, 'utf8').trim()).toBe(project);

      const second = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        conversationId: first.conversationId,
        content: 'Follow up',
        agentId: 'claude-code',
      })) as { taskId: string };
      await waitForTask(runtime, second.taskId);
      const invocations = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
      expect(invocations[0]).toContain('-p Do the thing');
      expect(invocations[1]).toContain('--resume fake-session');
      expect(runtime.db.listAgentSessions(workspace.id).length).toBe(2);
    } finally {
      await runtime.shutdown();
    }
  });

  test('rejects an unavailable external agent before creating a task', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-missing-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'project'));
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const runtime = await EvaRuntime.create({
      dataDir: path.join(root, 'data'),
      secretStore: new MemorySecretStore(),
    });
    try {
      const workspace = (await runtime.handle('workspace.add', { path: path.join(root, 'project') })) as Workspace;
      await expect(
        runtime.handle('chat.send', { workspaceId: workspace.id, content: 'hello', agentId: 'gemini-cli' })
      ).rejects.toMatchObject({ code: 'agent_unavailable' });
      expect(runtime.db.listConversations(workspace.id)).toHaveLength(0);
      expect(runtime.db.listAgentSessions(workspace.id)).toHaveLength(0);
    } finally {
      await runtime.shutdown();
    }
  });
});
