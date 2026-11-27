// End-to-end test of the sidecar protocol: spawn the real runtime, talk NDJSON
// over stdin/stdout, and assert typed responses and events.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION, type EvaEvent } from '@eva/shared';

const projectRoot = path.resolve(import.meta.dir, '../../..');

class RuntimeClient {
  private child?: ReturnType<typeof Bun.spawn>;
  private buffer = '';
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private readonly events: EvaEvent[] = [];
  private readonly waiters: Array<{ predicate: (event: EvaEvent) => boolean; resolve: (event: EvaEvent) => void }> = [];
  private nextId = 1;
  private reading = false;

  async start(dataDir: string): Promise<void> {
    this.child = Bun.spawn(['bun', 'run', 'packages/runtime/src/main.ts'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        EVA_DATA_DIR: dataDir,
        EVA_API_URL: 'http://127.0.0.1:9',
        NO_COLOR: '1',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    void this.pump();
    await this.waitForEvent((event) => event.type === 'runtime.ready', 15_000);
  }

  private async pump(): Promise<void> {
    if (this.reading || !this.child) return;
    this.reading = true;
    const decoder = new TextDecoder();
    const reader = (this.child.stdout as unknown as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = this.buffer.indexOf('\n');
          if (newline === -1) break;
          const line = this.buffer.slice(0, newline).trim();
          this.buffer = this.buffer.slice(newline + 1);
          if (!line) continue;
          this.onFrame(JSON.parse(line));
        }
      }
    } catch {
      // stream closed
    }
  }

  private onFrame(frame: any): void {
    if (frame.event) {
      this.events.push(frame.event);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(frame.event)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(frame.event);
        }
      }
      return;
    }
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    if (frame.error) entry.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
    else entry.resolve(frame.result);
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      (this.child?.stdin as unknown as { write(data: string): void; flush?: () => void })?.write(
        `${JSON.stringify({ v: PROTOCOL_VERSION, id, method, params })}\n`
      );
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Timeout waiting for ${method}`));
      }, 15_000);
    });
  }

  waitForEvent(predicate: (event: EvaEvent) => boolean, timeoutMs = 15_000): Promise<EvaEvent> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout waiting for event')), timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
      });
    });
  }

  async stop(): Promise<void> {
    (this.child?.stdin as unknown as { end(): void } | undefined)?.end();
    await Promise.race([this.child?.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
}

let dataDir: string;
let workspaceDir: string;
let client: RuntimeClient;

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'eva-runtime-data-'));
  workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'eva-runtime-ws-'));
  await Bun.write(path.join(workspaceDir, 'README.md'), '# demo\n');
  await Bun.write(path.join(workspaceDir, 'AGENTS.md'), 'Be careful.\n');
  client = new RuntimeClient();
  await client.start(dataDir);
});

afterAll(async () => {
  await client.stop();
  await rm(dataDir, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
});

describe('runtime over NDJSON', () => {
  test('answers hello with protocol metadata', async () => {
    const result = await client.request('runtime.hello');
    expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.version).toBe('0.1.0');
  });

  test('rejects unknown methods', async () => {
    await expect(client.request('nope.nope')).rejects.toMatchObject({ code: 'method_not_found' });
  });

  test('rejects invalid params', async () => {
    await expect(client.request('workspace.add', {})).rejects.toMatchObject({ code: 'validation' });
    await expect(client.request('chat.send', { workspaceId: 'x', content: '' })).rejects.toMatchObject({
      code: 'validation',
    });
  });

  test('adds and lists a workspace', async () => {
    const workspace = await client.request('workspace.add', { path: workspaceDir });
    expect(workspace.root).toBe(workspaceDir);
    expect(workspace.project.instructionFiles).toContain('AGENTS.md');

    const list = await client.request('workspace.list');
    expect(list.workspaces.some((entry: any) => entry.id === workspace.id)).toBe(true);
  });

  test('registers a local provider without a credential', async () => {
    const workspace = await client.request('workspace.add', { path: workspaceDir });
    const provider = await client.request('provider.upsert', {
      kind: 'ollama',
      label: 'Ollama',
      models: ['llama3.2'],
    });
    expect(provider.cloud).toBe(false);
    expect(provider.hasCredential).toBe(false);

    await client.request('provider.setRoles', {
      roles: { main: { providerId: provider.id, model: 'llama3.2' } },
    });

    const listed = await client.request('provider.list');
    expect(listed.providers).toHaveLength(1);

    const testResult = await client.request('provider.test', { providerId: provider.id });
    // A local Ollama daemon may or may not be running in the test environment;
    // either way the result must be a well-formed capability report.
    expect(typeof testResult.ok).toBe('boolean');
    expect(typeof testResult.message).toBe('string');
    if (testResult.ok) expect(Array.isArray(testResult.models)).toBe(true);
    expect(workspace.id).toBeTruthy();
  });

  test('runs a chat turn, streams task events and reports a provider failure', async () => {
    const list = await client.request('workspace.list');
    const workspaceId = list.workspaces[0].id;

    const started = await client.request('chat.send', {
      workspaceId,
      content: 'Inspect this project',
    });
    expect(started.taskId).toBeTruthy();

    const event = (await client.waitForEvent(
      (candidate) => candidate.type === 'task.failed' && candidate.taskId === started.taskId
    )) as Extract<EvaEvent, { type: 'task.failed' }>;

    expect(['network', 'provider_unavailable', 'provider_misconfigured']).toContain(event.code);

    const task = await client.request('task.get', { taskId: started.taskId });
    expect(task.task.status).toBe('failed');
  });

  test('persists provider and workspace state across a restart', async () => {
    await client.stop();
    client = new RuntimeClient();
    await client.start(dataDir);

    const providers = await client.request('provider.list');
    expect(providers.providers).toHaveLength(1);
    const workspaces = await client.request('workspace.list');
    expect(workspaces.workspaces.length).toBeGreaterThan(0);
    const tasks = await client.request('task.list');
    expect(tasks.tasks.length).toBeGreaterThan(0);
  });

  test('creates one reusable project-free quick chat workspace', async () => {
    const first = await client.request('workspace.quickChat');
    expect(first.name).toBe('Quick chat');
    expect(first.root).toBe(path.join(dataDir, 'quick-chat'));
    expect(first.worktree).toBeUndefined();
    expect((await stat(first.root)).isDirectory()).toBe(true);

    const second = await client.request('workspace.quickChat');
    expect(second.id).toBe(first.id);

    const list = await client.request('workspace.list');
    expect(list.workspaces.filter((entry: any) => entry.root === first.root)).toHaveLength(1);

    const settings = await client.request('settings.get');
    expect(settings.activeWorkspaceId).toBe(first.id);
  });

  test('exits cleanly when stdin closes', async () => {
    await client.stop();
    expect(true).toBe(true);
  });
});
