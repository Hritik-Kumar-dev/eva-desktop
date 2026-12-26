import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ToolRegistry, type ToolDefinition, type ToolContext, type WorkspaceExecutor } from '@eva/tools';
import type { LlmRequest, LlmStreamEvent, LlmToolCall, ProviderAdapter } from '@eva/providers';
import { runAgentTurn, type AgentEvent, type ApprovalGate } from './loop.js';
import { checkCompletion } from './verification.js';

interface ScriptedTurn {
  reason?: 'stop' | 'tool_calls' | 'length' | 'other';
  text?: string;
  toolCalls?: LlmToolCall[];
}

function scriptedProvider(turns: ScriptedTurn[]): {
  provider: ProviderAdapter;
  requests: LlmRequest[];
} {
  const requests: LlmRequest[] = [];
  let index = 0;
  const provider: ProviderAdapter = {
    kind: 'openai-compatible',
    model: 'test-model',
    async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
      requests.push(request);
      const turn = turns[index++] ?? { text: '(no more scripted turns)' };
      yield { type: 'text', text: turn.text ?? '' };
      for (const call of turn.toolCalls ?? []) yield { type: 'tool_call', call };
      yield { type: 'done', reason: turn.reason ?? (turn.toolCalls?.length ? 'tool_calls' : 'stop') };
    },
    listModels: async () => ['test-model'],
    test: async () => ({ ok: true, message: 'ok' }),
  };
  return { provider, requests };
}

const executed: Array<{ name: string; args: unknown }> = [];

function fakeTool(
  name: string,
  category: ToolDefinition['category'],
  options: { fail?: boolean; assess?: ToolDefinition['assess'] } = {}
): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    category,
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: [] },
    schema: z.object({ path: z.string().optional(), command: z.string().optional(), args: z.array(z.string()).optional() }),
    execute: async (args) => {
      executed.push({ name, args });
      if (options.fail) {
        return { ok: false, summary: `${name} failed`, error: { code: 'tool_failed', message: 'boom' } };
      }
      return { ok: true, summary: `${name} ok`, data: args };
    },
    ...(options.assess ? { assess: options.assess } : {}),
  } as ToolDefinition;
}

const executor = {
  workspace: {
    id: 'w',
    name: 'w',
    root: '/tmp/w',
    createdAt: 0,
    lastOpenedAt: 0,
    git: { isRepository: true, branch: 'main' },
    project: {
      languages: [],
      packageManagers: [],
      testCommands: [],
      buildCommands: [],
      instructionFiles: [],
      entryPoints: [],
      projectTypes: [],
    },
  },
} as unknown as WorkspaceExecutor;

const toolContext: ToolContext = { executor };

function baseOptions(turns: ScriptedTurn[], overrides: Record<string, unknown> = {}) {
  const { provider } = scriptedProvider(turns);
  const registry = new ToolRegistry([
    fakeTool('write_file', 'workspace_write'),
    fakeTool('run_command', 'workspace_write'),
    fakeTool('read_file', 'read'),
    fakeTool('delete_file', 'high_impact'),
    fakeTool('git_push', 'external'),
  ]);
  const gateCalls: unknown[] = [];
  const gate: ApprovalGate = {
    request: async (input) => {
      gateCalls.push(input);
      return { granted: false, reason: 'test denied' };
    },
  };
  return {
    options: {
      provider,
      providerId: 'test',
      model: 'test-model',
      role: 'main' as const,
      routeReason: 'test',
      systemPrompt: 'system',
      tools: registry,
      toolContext,
      userMessage: 'do the thing',
      autonomy: 'balanced' as const,
      gate,
      verifyCompletion: false,
      ...overrides,
    },
    gateCalls,
  };
}

describe('agent loop', () => {
  test('rejects an empty model response instead of reporting success', async () => {
    const { options } = baseOptions([{ text: '' }]);
    await expect(runAgentTurn(options)).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
  test('does not execute tool calls from an output-truncated response', async () => {
    executed.length = 0;
    const { options } = baseOptions([{ reason: 'length', toolCalls: [{ id: 'truncated', name: 'write_file', args: { path: 'a' } }] }]);
    await expect(runAgentTurn(options)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(executed).toHaveLength(0);
  });
  test('returns a plain answer without tools', async () => {
    const { options } = baseOptions([{ text: 'Hello.' }]);
    const result = await runAgentTurn(options);
    expect(result.text).toBe('Hello.');
    expect(result.toolCalls).toHaveLength(0);
    expect(result.cancelled).toBe(false);
  });

  test('executes an allowed tool and feeds the result back', async () => {
    executed.length = 0;
    const { options } = baseOptions([
      { text: 'Reading.', toolCalls: [{ id: '1', name: 'read_file', args: { path: 'a.ts' } }] },
      { text: 'It is fine.' },
    ]);
    const events: AgentEvent[] = [];
    const result = await runAgentTurn({ ...options, onEvent: (event) => events.push(event) });

    expect(executed).toEqual([{ name: 'read_file', args: { path: 'a.ts' } }]);
    expect(result.text).toBe('It is fine.');
    expect(events.some((event) => event.type === 'tool_start')).toBe(true);
    expect(result.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'It is fine.' });
  });

  test('asks for approval on high-impact tools and denial prevents execution', async () => {
    executed.length = 0;
    const { options, gateCalls } = baseOptions([
      { toolCalls: [{ id: '1', name: 'delete_file', args: { path: 'src/a.ts' } }] },
      { text: 'I did not delete it.' },
    ]);
    const result = await runAgentTurn(options);

    expect(gateCalls).toHaveLength(1);
    expect(executed).toHaveLength(0);
    expect(result.toolCalls[0]).toMatchObject({ name: 'delete_file', ok: false, denied: true });
    const toolMessage = result.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('Permission denied');
  });

  test('readonly autonomy denies workspace writes without asking', async () => {
    executed.length = 0;
    const { options, gateCalls } = baseOptions(
      [
        { toolCalls: [{ id: '1', name: 'write_file', args: { path: 'a.ts' } }] },
        { text: 'Blocked.' },
      ],
      { autonomy: 'readonly' }
    );
    await runAgentTurn(options);
    expect(gateCalls).toHaveLength(0);
    expect(executed).toHaveLength(0);
  });

  test('external tools always ask, even when trusted', async () => {
    const { options, gateCalls } = baseOptions(
      [
        { toolCalls: [{ id: '1', name: 'git_push', args: {} }] },
        { text: 'No push.' },
      ],
      { autonomy: 'trusted' }
    );
    await runAgentTurn(options);
    expect(gateCalls).toHaveLength(1);
  });

  test('returns cancelled without calling the model when already aborted', async () => {
    const { options } = baseOptions([{ text: 'should not run' }]);
    const controller = new AbortController();
    controller.abort();
    const result = await runAgentTurn({ ...options, signal: controller.signal });
    expect(result.cancelled).toBe(true);
  });

  test('feeds tool failures back to the model', async () => {
    const { provider } = scriptedProvider([
      { toolCalls: [{ id: '1', name: 'read_file', args: {} }] },
      { text: 'It failed.' },
    ]);
    const registry = new ToolRegistry([fakeTool('read_file', 'read', { fail: true })]);
    const result = await runAgentTurn({
      ...baseOptions([]).options,
      provider,
      tools: registry,
      userMessage: 'x',
    });
    const toolMessage = result.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('tool_failed');
  });

  test('throws after the iteration limit', async () => {
    const { options } = baseOptions(
      [
        { toolCalls: [{ id: '1', name: 'read_file', args: {} }] },
        { toolCalls: [{ id: '2', name: 'read_file', args: {} }] },
      ],
      { maxIterations: 2 }
    );
    await expect(runAgentTurn(options)).rejects.toMatchObject({ code: 'tool_failed' });
  });
});

describe('verification gate', () => {
  test('re-prompts after an unverified edit, then accepts verified work', async () => {
    executed.length = 0;
    const { options } = baseOptions(
      [
        { toolCalls: [{ id: '1', name: 'write_file', args: { path: 'src/a.ts' } }] },
        { text: 'Done! The bug is fixed.' },
        { toolCalls: [{ id: '2', name: 'run_command', args: { command: 'bun test' } }] },
        { text: 'Done. Tests pass.' },
      ],
      { verifyCompletion: true }
    );
    const events: AgentEvent[] = [];
    const result = await runAgentTurn({ ...options, onEvent: (event) => events.push(event) });

    expect(events.some((event) => event.type === 'verification')).toBe(true);
    expect(executed.map((call) => call.name)).toEqual(['write_file', 'run_command']);
    expect(result.verification.verified).toBe(true);
    expect(result.changedFiles).toContain('src/a.ts');
  });

  test('classifies mutations and verification commands', () => {
    expect(
      checkCompletion({
        answer: 'done',
        toolCalls: [{ name: 'write_file', args: { path: 'a' }, ok: true }],
      })
    ).toMatchObject({ required: true, verified: false });

    // Absolute writes outside the project are still real mutations.
    expect(
      checkCompletion({
        answer: 'done',
        toolCalls: [{ name: 'write_absolute_file', args: { path: '/tmp/a' }, ok: true }],
      })
    ).toMatchObject({ required: true, verified: false });

    expect(
      checkCompletion({
        answer: 'done',
        toolCalls: [
          { name: 'write_file', args: { path: 'a' }, ok: true },
          { name: 'run_command', args: { command: 'cargo test' }, ok: true },
        ],
      })
    ).toMatchObject({ required: true, verified: true });

    expect(
      checkCompletion({ answer: 'I could not verify this.', toolCalls: [] })
    ).toMatchObject({ required: false, verified: true });
  });

  test('a failed verification run does not count as evidence', () => {
    const result = checkCompletion({
      answer: 'done',
      toolCalls: [
        { name: 'write_file', args: { path: 'a' }, ok: true },
        { name: 'run_command', args: { command: 'bun test' }, ok: false },
      ],
    });
    expect(result.verified).toBe(false);
  });
});

describe('provider content', () => {
  test('is replayed within the turn and never persisted', async () => {
    const requests: LlmRequest[] = [];
    const saved: string[] = [];
    const thinking = [{ type: 'thinking', thinking: '', signature: 'sig' }];
    const provider: ProviderAdapter = {
      ...scriptedProvider([]).provider,
      async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        requests.push(structuredClone({ ...request, signal: undefined, tools: undefined }));
        if (requests.length === 1) {
          yield { type: 'tool_call', call: { id: '1', name: 'read_file', args: {} } };
          yield { type: 'provider_content', content: thinking };
          yield { type: 'done', reason: 'tool_calls' };
        } else {
          yield { type: 'text', text: 'Done.' };
          yield { type: 'done', reason: 'stop' };
        }
      },
    };
    const registry = new ToolRegistry();
    registry.register({
      ...fakeTool('read_file', 'read'),
      execute: async () => ({ ok: true, summary: 'seen', images: [{ mediaType: 'image/jpeg', data: 'c2VjcmV0LXNjcmVlbg==' }] }),
    } as ToolDefinition);
    const events: AgentEvent[] = [];
    const result = await runAgentTurn({
      provider,
      providerId: 'p',
      model: 'm',
      role: 'main',
      routeReason: 'test',
      systemPrompt: 's',
      tools: registry,
      toolContext,
      userMessage: 'go',
      autonomy: 'balanced',
      gate: { request: async () => ({ granted: true }) },
      onCheckpoint: (messages) => saved.push(JSON.stringify(messages)),
      onEvent: (event) => events.push(event),
    });
    expect(requests[1]!.messages.find((message) => message.role === 'assistant')).toMatchObject({ providerContent: thinking });
    expect(saved.join('') + JSON.stringify(result.messages)).not.toContain('providerContent');
    expect(requests[1]!.messages.find((message) => message.role === 'tool')).toHaveProperty('images');
    // Screenshots reach the model, but not storage or the UI.
    expect(saved.join('') + JSON.stringify([result.messages, events])).not.toContain('c2VjcmV0LXNjcmVlbg==');
  });
});
