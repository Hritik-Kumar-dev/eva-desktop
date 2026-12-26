import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvaDatabase } from '@eva/database';
import { EvaRuntime } from '../runtime.js';
import { MemorySecretStore } from '../secrets.js';
import type { EvaEvent, Workspace } from '@eva/shared';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, label: string): Promise<void> {
  await waitFor(() => !isAlive(pid), label);
}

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
      expect(invocations[0]).toContain('--permission-mode acceptEdits -- Do the thing');
      expect(invocations[1]).toContain('--resume fake-session');
      expect(runtime.db.listAgentSessions(workspace.id).length).toBe(2);
    } finally {
      await runtime.shutdown();
    }
  });

  test('opens a real PTY, exchanges input, and cleans the session up on close', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-pty-'));
    roots.push(root);
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const executable = path.join(root, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
if [ "$1" = "--resume" ]; then echo "resuming:$2"; fi
echo "ready"
while IFS= read -r line; do
  echo "reply:$line"
done
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);

    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const events: EvaEvent[] = [];
    const runtime = await EvaRuntime.create({
      dataDir: path.join(root, 'data'),
      secretStore: new MemorySecretStore(),
      emit: (event) => events.push(event),
    });
    try {
      const workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const pty = (await runtime.handle('agent.pty.open', {
        workspaceId: workspace.id,
        agentId: 'claude-code',
        cols: 80,
        rows: 24,
      })) as { id: string; conversationId: string; sequence: number };

      await waitFor(
        () => events.some((event) => event.type === 'agent.pty.output' && event.sessionId === pty.id && event.data.includes('ready')),
        'PTY banner'
      );
      await runtime.handle('agent.pty.write', { sessionId: pty.id, data: 'hello\n' });
      await waitFor(
        () => events.some((event) => event.type === 'agent.pty.output' && event.sessionId === pty.id && event.data.includes('reply:hello')),
        'PTY reply'
      );

      const session = runtime.db.latestAgentSession(pty.conversationId, 'claude-code');
      expect(session?.workingDir).toBe(project);
      expect(session?.status).toBe('running');

      await runtime.handle('agent.pty.close', { sessionId: pty.id });
      await waitFor(
        () => events.some((event) => event.type === 'agent.pty.exit' && event.sessionId === pty.id),
        'PTY exit'
      );
      expect(runtime.db.getAgentSession(pty.id)?.status).toBe('cancelled');
    } finally {
      await runtime.shutdown();
    }
  });

  test('persists the agent used per conversation across a runtime restart', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-conversation-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const executable = path.join(bin, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
exit 0
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });

    let runtime = await EvaRuntime.create({
      dataDir: path.join(root, 'data'),
      secretStore: new MemorySecretStore(),
    });
    try {
      const workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const sent = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'Use Claude',
        agentId: 'claude-code',
      })) as { taskId: string; conversationId: string };
      await waitForTask(runtime, sent.taskId);
      const loaded = (await runtime.handle('conversation.messages', {
        conversationId: sent.conversationId,
      })) as { conversation: { agentId: string } };
      expect(loaded.conversation.agentId).toBe('claude-code');

      const nativeConversation = runtime.db.createConversation(workspace.id, 'Native chat', 'native');
      await runtime.shutdown();
      runtime = await EvaRuntime.create({
        dataDir: path.join(root, 'data'),
        secretStore: new MemorySecretStore(),
      });
      expect(runtime.db.getConversation(sent.conversationId)?.agentId).toBe('claude-code');
      expect(runtime.db.getConversation(nativeConversation.id)?.agentId).toBe('native');
      const resumed = (await runtime.handle('conversation.resume', { workspaceId: workspace.id })) as {
        conversation: { id: string };
      };
      expect(resumed.conversation.id).toBe(sent.conversationId);
      const restored = (await runtime.handle('conversation.messages', {
        conversationId: resumed.conversation.id,
      })) as { conversation: { agentId: string } };
      expect(restored.conversation.agentId).toBe('claude-code');
    } finally {
      await runtime.shutdown();
    }
  });

  test('cancels a running external task and terminates its process tree', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-cancel-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    const pidFile = path.join(root, 'agent.pid');
    const childFile = path.join(root, 'child.pid');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const executable = path.join(bin, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
echo $$ > "${pidFile}"
sleep 60 &
echo $! > "${childFile}"
wait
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
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const sent = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'Run until cancelled',
        agentId: 'claude-code',
      })) as { taskId: string; conversationId: string };
      await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(childFile), 'agent process start');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      const childPid = Number(fs.readFileSync(childFile, 'utf8').trim());
      expect(pid).toBeGreaterThan(0);
      expect(childPid).toBeGreaterThan(0);

      await runtime.handle('chat.cancel', { taskId: sent.taskId });
      await waitForTask(runtime, sent.taskId);
      expect(runtime.db.getTask(sent.taskId)?.status).toBe('cancelled');
      expect(runtime.db.latestAgentSession(sent.conversationId, 'claude-code')?.status).toBe('cancelled');
      await waitForExit(pid, 'agent process exit');
      await waitForExit(childPid, 'agent child process exit');
      expect(runtime.db.listMessages(sent.conversationId).filter((message) => message.role === 'assistant')).toHaveLength(0);
    } finally {
      await runtime.shutdown();
    }
  }, 15_000);

  test('resumes a persisted external session after a runtime restart', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-resume-restart-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const executable = path.join(bin, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
case "$*" in
  *"--resume fake-session"*)
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"resumed reply"}]}}'
    ;;
  *)
    echo '{"type":"system","subtype":"init","session_id":"fake-session"}'
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"first reply"}]}}'
    ;;
esac
exit 0
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const dataDir = path.join(root, 'data');

    let runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
    let workspace: Workspace;
    let conversationId: string;
    try {
      workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const first = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'First turn',
        agentId: 'claude-code',
      })) as { taskId: string; conversationId: string };
      await waitForTask(runtime, first.taskId);
      conversationId = first.conversationId;
      await runtime.shutdown();

      runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
      const second = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        conversationId,
        content: 'Second turn',
        agentId: 'claude-code',
      })) as { taskId: string };
      await waitForTask(runtime, second.taskId);
      const messages = runtime.db.listMessages(conversationId);
      expect(messages.at(-1)?.content).toContain('resumed reply');
      const sessions = runtime.db.listAgentSessions(workspace.id);
      expect(sessions).toHaveLength(2);
      expect(sessions[0]?.externalSessionId).toBe('fake-session');
    } finally {
      await runtime.shutdown();
    }
  }, 15_000);

  test('resumes a persisted Codex session after a runtime restart', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-codex-resume-restart-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const executable = path.join(bin, 'fake-codex');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-codex 1.0"; exit 0; fi
case "$*" in
  *"resume fake-codex-thread"*)
    echo '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"codex resumed"}}'
    ;;
  *)
    echo '{"type":"thread.started","thread_id":"fake-codex-thread"}'
    echo '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"codex first"}}'
    ;;
esac
exit 0
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    let runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
    let workspace: Workspace;
    let conversationId: string;
    try {
      workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'codex-cli', executable });
      const first = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'Codex first turn',
        agentId: 'codex-cli',
      })) as { taskId: string; conversationId: string };
      await waitForTask(runtime, first.taskId);
      conversationId = first.conversationId;
      await runtime.shutdown();

      runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
      const second = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        conversationId,
        content: 'Codex second turn',
        agentId: 'codex-cli',
      })) as { taskId: string };
      await waitForTask(runtime, second.taskId);
      const messages = runtime.db.listMessages(conversationId);
      expect(messages.at(-1)?.content).toContain('codex resumed');
      const sessions = runtime.db.listAgentSessions(workspace.id);
      expect(sessions).toHaveLength(2);
      expect(sessions.some((session) => session.externalSessionId === 'fake-codex-thread')).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  }, 15_000);

  test('cleans up a streaming agent process when the runtime shuts down', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-shutdown-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const bin = path.join(root, 'bin');
    const pidFile = path.join(root, 'agent.pid');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    const executable = path.join(bin, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
echo $$ > "${pidFile}"
sleep 60
echo finished
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
    let taskId = '';
    let sessionId = '';
    try {
      const workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const sent = (await runtime.handle('chat.send', {
        workspaceId: workspace.id,
        content: 'Keep running',
        agentId: 'claude-code',
      })) as { taskId: string; conversationId: string };
      taskId = sent.taskId;
      await waitFor(() => fs.existsSync(pidFile), 'agent process start');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      sessionId = runtime.db.latestAgentSession(sent.conversationId, 'claude-code')?.id ?? '';
      expect(sessionId).not.toBe('');

      await runtime.shutdown();
      await waitForExit(pid, 'agent process exit on shutdown');

      const db = new EvaDatabase(path.join(dataDir, 'eva.sqlite'));
      try {
        expect(db.getTask(taskId)?.status).toBe('cancelled');
        expect(db.getAgentSession(sessionId)?.status).toBe('cancelled');
      } finally {
        db.close();
      }
    } finally {
      await runtime.shutdown();
    }
  }, 15_000);

  test('cleans up an interactive PTY when the runtime shuts down', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-agent-pty-shutdown-'));
    roots.push(root);
    const project = path.join(root, 'project');
    const pidFile = path.join(root, 'agent.pid');
    fs.mkdirSync(project);
    const executable = path.join(root, 'fake-claude');
    fs.writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-claude 1.0"; exit 0; fi
echo $$ > "${pidFile}"
sleep 60
`,
      'utf8'
    );
    fs.chmodSync(executable, 0o755);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const runtime = await EvaRuntime.create({ dataDir, secretStore: new MemorySecretStore() });
    let sessionId = '';
    try {
      const workspace = (await runtime.handle('workspace.add', { path: project })) as Workspace;
      await runtime.handle('agent.configure', { agentId: 'claude-code', executable });
      const pty = (await runtime.handle('agent.pty.open', {
        workspaceId: workspace.id,
        agentId: 'claude-code',
        cols: 80,
        rows: 24,
      })) as { id: string };
      sessionId = pty.id;
      await waitFor(() => fs.existsSync(pidFile), 'PTY process start');
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());

      await runtime.shutdown();
      await waitForExit(pid, 'PTY process exit on shutdown');

      const db = new EvaDatabase(path.join(dataDir, 'eva.sqlite'));
      try {
        expect(db.getAgentSession(sessionId)?.status).toBe('cancelled');
      } finally {
        db.close();
      }
    } finally {
      await runtime.shutdown();
    }
  }, 15_000);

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
