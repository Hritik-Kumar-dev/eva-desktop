import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLineBuffer, EXTERNAL_AGENTS, agentDefinition } from './adapters.js';
import { discoverAgents, resolveExecutable } from './discovery.js';
import { AgentProcessManager, AnsiStripper, stripAnsi } from './process.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = path.join(os.tmpdir(), `eva-agents-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function script(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('agent discovery', () => {
  test('finds a user-local CLI and reads its real version output', async () => {
    const home = tempDir();
    const bin = path.join(home, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const executable = script(bin, 'claude', 'if [ "$1" = "--version" ]; then echo "9.9.9 (test build)"; exit 0; fi\nexit 0');
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');

    const agents = await discoverAgents({
      home,
      env: { PATH: bin, HOME: home },
      versionTimeoutMs: 2_000,
    });
    const claude = agents.find((agent) => agent.id === 'claude-code');
    expect(claude?.installed).toBe(true);
    expect(claude?.executable).toBe(fs.realpathSync(executable));
    expect(claude?.version).toBe('9.9.9 (test build)');
    expect(claude?.authenticated).toBe(true);
    expect(claude?.status).toBe('ready');
  });

  test('reports missing agents without throwing', async () => {
    const home = tempDir();
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    const agents = await discoverAgents({ home, env: { PATH: '', HOME: home }, versionTimeoutMs: 1_000 });
    const gemini = agents.find((agent) => agent.id === 'gemini-cli');
    expect(gemini?.installed).toBe(false);
    expect(gemini?.status).toBe('unavailable');
    expect(gemini?.error).toContain('not found');
    expect(agents[0]?.id).toBe('native');
  });

  test('uses a manual executable path and rejects a broken one', async () => {
    const home = tempDir();
    const bin = tempDir();
    const executable = script(bin, 'my-codex', 'echo "0.0.1-custom"');
    const agents = await discoverAgents({
      home,
      env: { PATH: '', HOME: home },
      manual: { 'codex-cli': executable },
      versionTimeoutMs: 2_000,
    });
    const codex = agents.find((agent) => agent.id === 'codex-cli');
    expect(codex?.installed).toBe(true);
    expect(codex?.version).toBe('0.0.1-custom');

    const broken = await discoverAgents({
      home,
      env: { PATH: '', HOME: home },
      manual: { 'codex-cli': path.join(bin, 'missing') },
      versionTimeoutMs: 1_000,
    });
    expect(broken.find((agent) => agent.id === 'codex-cli')?.status).toBe('error');
  });

  test('does not resolve a non-executable file', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'claude'), 'not executable');
    expect(await resolveExecutable('claude', [dir])).toBeUndefined();
  });
});

describe('agent adapters', () => {
  test('every external adapter has an id, executable and version probe', () => {
    for (const adapter of EXTERNAL_AGENTS) {
      expect(adapter.id.length).toBeGreaterThan(0);
      expect(adapter.binaries.length).toBeGreaterThan(0);
      expect(adapter.versionArgs.length).toBeGreaterThan(0);
      expect(adapter.buildArgs({ prompt: 'hi' })).toContain('hi');
    }
  });

  test('interactive adapters launch their own TUI and resume through CLI flags', () => {
    for (const adapter of EXTERNAL_AGENTS) {
      expect(adapter.capabilities).toContain('interactive');
    }
    expect(agentDefinition('claude-code')!.buildInteractiveArgs({ sessionId: 's1' })).toEqual(['--resume', 's1']);
    expect(agentDefinition('codex-cli')!.buildInteractiveArgs({ sessionId: 's1' })).toEqual(['resume', 's1']);
    expect(agentDefinition('opencode')!.buildInteractiveArgs({ sessionId: 's1' })).toEqual(['--session', 's1']);
    expect(agentDefinition('kiro-cli')!.buildInteractiveArgs({ sessionId: 's1' })).toEqual(['chat', '--resume-id', 's1']);
    expect(agentDefinition('aider')!.buildInteractiveArgs({})).toEqual([]);
  });

  test('Claude stream-json is normalized and the session id is captured', () => {
    const adapter = agentDefinition('claude-code')!;
    const events = adapter.parseLine!(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'session-123',
        model: 'claude-test',
      })
    );
    expect(events.some((event) => event.type === 'session' && event.id === 'session-123')).toBe(true);

    const assistant = adapter.parseLine!(
      JSON.stringify({
        type: 'assistant',
        session_id: 'session-123',
        message: { content: [{ type: 'text', text: 'Working on it.' }, { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'a.ts' } }] },
      })
    );
    expect(assistant).toContainEqual({ type: 'text', text: 'Working on it.' });
    expect(assistant).toContainEqual({ type: 'tool_start', id: 'tool-1', name: 'Read', args: { path: 'a.ts' } });
  });

  test('Codex JSONL captures the thread id and agent message', () => {
    const adapter = agentDefinition('codex-cli')!;
    expect(adapter.parseLine!(JSON.stringify({ type: 'thread.started', thread_id: 'thread-9' }))).toContainEqual({
      type: 'session',
      id: 'thread-9',
    });
    expect(
      adapter.parseLine!(
        JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Done.' } })
      )
    ).toContainEqual({ type: 'text', text: 'Done.\n' });
  });

  test('line buffers preserve a trailing partial line', () => {
    const lines: string[] = [];
    const buffer = createLineBuffer((line) => lines.push(line));
    buffer.push('{"a":1}\n{"b"');
    expect(lines).toEqual(['{"a":1}']);
    buffer.push(':2}\n');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    buffer.flush();
  });

  test('ANSI sequences are removed for chat output', () => {
    expect(stripAnsi('\u001b[32mready\u001b[0m')).toBe('ready');
  });

  test('ANSI sequences split across chunks are still removed', () => {
    const stripper = new AnsiStripper();
    expect(stripper.push('\u001b[9')).toBe('');
    expect(stripper.push('1mError: ')).toBe('Error: ');
    expect(stripper.push('\u001b[0mInvalid URL')).toBe('Invalid URL');
    expect(stripper.flush()).toBe('');
  });

  test('Kiro trusts file tools for non-interactive runs', () => {
    expect(agentDefinition('kiro-cli')!.buildArgs({ prompt: 'hello' })).toEqual([
      'chat',
      '--no-interactive',
      '--trust-tools=fs_read,fs_write',
      'hello',
    ]);
  });

  test('Kiro does not trust writes in read-only mode', () => {
    expect(agentDefinition('kiro-cli')!.buildArgs({ prompt: 'hello', autonomy: 'readonly' })).toContain('--trust-tools=fs_read');
  });

  test('Claude Code gets a permission mode matching the autonomy preset', () => {
    const claude = agentDefinition('claude-code')!;
    const mode = (autonomy: 'readonly' | 'strict' | 'balanced' | 'trusted' | 'full-access') => {
      const args = claude.buildArgs({ prompt: 'hello', autonomy });
      const at = args.indexOf('--permission-mode');
      return at === -1 ? undefined : args[at + 1];
    };
    expect(mode('readonly')).toBe('plan');
    expect(mode('strict')).toBeUndefined();
    expect(mode('balanced')).toBe('acceptEdits');
    expect(mode('trusted')).toBe('acceptEdits');
    expect(mode('full-access')).toBe('bypassPermissions');
    expect(claude.buildArgs({ prompt: '--version' }).slice(-2)).toEqual(['--', '--version']);
  });

  test('Claude Code permission denials are surfaced', () => {
    const events = agentDefinition('claude-code')!.parseLine!(
      JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Write' })
    );
    expect(events.some((event) => event.type === 'notice' && event.message.includes('Write'))).toBe(true);
  });

  test('Kiro also trusts shell commands under full access', () => {
    expect(agentDefinition('kiro-cli')!.buildArgs({ prompt: 'hello', autonomy: 'full-access' })).toEqual([
      'chat',
      '--no-interactive',
      '--trust-tools=fs_read,fs_write,execute_bash',
      'hello',
    ]);
  });
});

describe('agent process manager', () => {
  test('streams stdout and stderr and captures the exit code', async () => {
    const dir = tempDir();
    const executable = script(dir, 'emit', 'echo "out:$1"\necho "err" >&2\nexit "$2"');
    const manager = new AgentProcessManager();
    let stdout = '';
    let stderr = '';
    const result = await manager.run({
      executable,
      args: ['hello', '3'],
      cwd: dir,
      signal: new AbortController().signal,
      onStdout: (chunk) => (stdout += chunk),
      onStderr: (chunk) => (stderr += chunk),
      timeoutMs: 5_000,
    });
    expect(stdout).toContain('out:hello');
    expect(stderr).toContain('err');
    expect(result.code).toBe(3);
    expect(result.aborted).toBe(false);
    await manager.shutdown();
  });

  test('cancels a running process with a signal', async () => {
    const dir = tempDir();
    const executable = script(dir, 'slow', 'echo started\nsleep 10\necho finished');
    const manager = new AgentProcessManager();
    const controller = new AbortController();
    const started = Date.now();
    const run = manager.run({
      executable,
      args: [],
      cwd: dir,
      signal: controller.signal,
      onStdout: () => undefined,
      timeoutMs: 20_000,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await run;
    expect(result.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
    await manager.shutdown();
  });

  test('falls back to SIGKILL when an agent ignores SIGTERM', async () => {
    const dir = tempDir();
    const executable = script(dir, 'stubborn', "trap '' TERM\necho ready\nwhile :; do sleep 1; done");
    const manager = new AgentProcessManager();
    const controller = new AbortController();
    const started = Date.now();
    const run = manager.run({
      executable,
      args: [],
      cwd: dir,
      signal: controller.signal,
      onStdout: () => undefined,
      timeoutMs: 20_000,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await run;
    const elapsed = Date.now() - started;
    expect(result.aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(1_800);
    expect(elapsed).toBeLessThan(6_000);
    await manager.shutdown();
  }, 10_000);

  test('opens a real PTY session and receives terminal output', async () => {
    const dir = tempDir();
    const manager = new AgentProcessManager();
    let data = '';
    const pty = manager.openPty({
      executable: '/bin/sh',
      args: ['-c', 'echo pty-ok'],
      cwd: dir,
      onData: (chunk) => (data += chunk),
    });
    const code = await pty.exited;
    expect(code).toBe(0);
    expect(data).toContain('pty-ok');
    await manager.shutdown();
  });
});
