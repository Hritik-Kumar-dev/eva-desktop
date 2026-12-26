import { describe, expect, test } from 'bun:test';
import { AnthropicAdapter } from './anthropic.js';
import { GeminiAdapter } from './gemini.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAiCompatibleAdapter } from './openai.js';
import { ModelRouter, type RegisteredProvider } from './router.js';
import { collectStream, type LlmRequest, type LlmStreamEvent, type ProviderConfig } from './types.js';
import { ndjsonResponse, sseResponse } from './sse.js';
import { EvaError } from '@eva/shared';

const request: LlmRequest = {
  model: 'test-model',
  messages: [
    { role: 'system', content: 'You are Eva.' },
    { role: 'user', content: 'fix the bug' },
  ],
  tools: [
    {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ],
};

function fakeFetch(handler: (url: string, init?: RequestInit) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
}

describe('openai-compatible adapter', () => {
  test('streams text, tool calls and usage', async () => {
    const sse = sseResponse([
      'data: {"choices":[{"delta":{"content":"I will "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"read it."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const adapter = new OpenAiCompatibleAdapter('openai', 'test-model', {
      apiKey: 'sk-test',
      fetch: fakeFetch(() => sse),
    });
    const result = await collectStream(adapter.stream(request));
    expect(result.text).toBe('I will read it.');
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'read_file', args: { path: 'src/a.ts' } }]);
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 7 });
    expect(result.finishReason).toBe('tool_calls');
  });

  test('sends the API key and tool schema', async () => {
    let captured: { url: string; body: any; headers: any } | undefined;
    const adapter = new OpenAiCompatibleAdapter('openrouter', 'test-model', {
      apiKey: 'sk-secret',
      baseUrl: 'https://example.test/v1',
      fetch: fakeFetch((url, init) => {
        captured = { url, body: JSON.parse(String(init?.body)), headers: init?.headers };
        return sseResponse(['data: [DONE]\n\n']);
      }),
    });
    await collectStream(adapter.stream(request));
    expect(captured?.url).toBe('https://example.test/v1/chat/completions');
    expect(captured?.headers.authorization).toBe('Bearer sk-secret');
    expect(captured?.body.tools[0].function.name).toBe('read_file');
    expect(captured?.body.stream).toBe(true);
  });

  test('uses reasoning-safe parameters for GPT-6 tool turns', async () => {
    let captured: any;
    const adapter = new OpenAiCompatibleAdapter('openai', 'gpt-6-luna', {
      apiKey: 'sk-test',
      fetch: fakeFetch((_url, init) => {
        captured = JSON.parse(String(init?.body));
        return sseResponse(['data: [DONE]\n\n']);
      }),
    });
    await collectStream(
      adapter.stream({ ...request, model: 'gpt-6-luna', maxTokens: 128, temperature: 0.2 })
    );
    expect(captured.max_completion_tokens).toBe(128);
    expect(captured.max_tokens).toBeUndefined();
    expect(captured.reasoning_effort).toBe('none');
    expect(captured.temperature).toBeUndefined();
  });

  test('maps 401 to auth_invalid and includes no key in the message', async () => {
    const adapter = new OpenAiCompatibleAdapter('openai', 'test-model', {
      apiKey: 'sk-super-secret-key',
      fetch: fakeFetch(() => new Response('invalid api key', { status: 401 })),
    });
    expect.assertions(3);
    try {
      await collectStream(adapter.stream(request));
    } catch (error) {
      expect(error).toBeInstanceOf(EvaError);
      expect((error as EvaError).code).toBe('auth_invalid');
      expect((error as EvaError).message).not.toContain('sk-super-secret-key');
    }
  });

  test('discovers models', async () => {
    const adapter = new OpenAiCompatibleAdapter('openai', 'test-model', {
      fetch: fakeFetch(() => Response.json({ data: [{ id: 'b' }, { id: 'a' }] })),
    });
    expect(await adapter.listModels()).toEqual(['a', 'b']);
  });
});

describe('anthropic adapter', () => {
  test('converts messages and assembles tool input json', async () => {
    let body: any;
    const adapter = new AnthropicAdapter('claude-test', {
      apiKey: 'sk-ant-test',
      fetch: fakeFetch((_url, init) => {
        body = JSON.parse(String(init?.body));
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":9}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking."}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
        ]);
      }),
    });

    const result = await collectStream(adapter.stream(request));
    expect(result.text).toBe('Checking.');
    expect(result.toolCalls[0]).toEqual({ id: 'tu_1', name: 'read_file', args: { path: 'a.ts' } });
    expect(result.finishReason).toBe('tool_calls');
    expect(body.system).toBe('You are Eva.');
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'fix the bug' }] }]);
    expect(body.tools[0].input_schema.type).toBe('object');
  });

  test('sends tool results back as tool_result blocks', async () => {
    let body: any;
    const adapter = new AnthropicAdapter('claude-test', {
      apiKey: 'key',
      fetch: fakeFetch((_url, init) => {
        body = JSON.parse(String(init?.body));
        return sseResponse(['data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n']);
      }),
    });
    await collectStream(
      adapter.stream({
        model: 'claude-test',
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'tu_1', name: 'read_file', args: { path: 'a.ts' } }],
          },
          { role: 'tool', toolCallId: 'tu_1', name: 'read_file', content: 'contents' },
        ],
      })
    );
    expect(body.messages[1].content[0].type).toBe('tool_use');
    expect(body.messages[2].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'tu_1',
      content: 'contents',
    });
  });
});

describe('gemini adapter', () => {
  test('parses text and function calls', async () => {
    const adapter = new GeminiAdapter('gemini-test', {
      apiKey: 'AIza-not-real',
      fetch: fakeFetch(() =>
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Reading."},{"functionCall":{"name":"read_file","args":{"path":"b.ts"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2}}\n\n',
        ])
      ),
    });
    const result = await collectStream(adapter.stream(request));
    expect(result.text).toBe('Reading.');
    expect(result.toolCalls[0]).toMatchObject({ name: 'read_file', args: { path: 'b.ts' } });
    expect(result.usage).toEqual({ promptTokens: 3, completionTokens: 2 });
    expect(result.finishReason).toBe('tool_calls');
  });

  test('requires an API key', async () => {
    const adapter = new GeminiAdapter('gemini-test', {});
    await expect(collectStream(adapter.stream(request))).rejects.toMatchObject({
      code: 'provider_misconfigured',
    });
  });

  test('keeps and echoes the thought signature of a function call', async () => {
    let sent: any;
    const adapter = new GeminiAdapter('gemini-test', {
      apiKey: 'AIza-not-real',
      fetch: fakeFetch((_url, init) => {
        sent = JSON.parse(String(init?.body));
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"b.ts"}},"thoughtSignature":"sig-123"}]},"finishReason":"STOP"}]}\n\n',
        ]);
      }),
    });

    const first = await collectStream(adapter.stream(request));
    expect(first.toolCalls[0]).toMatchObject({ name: 'read_file', signature: 'sig-123' });

    await collectStream(
      adapter.stream({
        ...request,
        messages: [
          { role: 'user', content: 'fix the bug' },
          { role: 'assistant', content: '', toolCalls: first.toolCalls },
          { role: 'tool', toolCallId: first.toolCalls[0]!.id, name: 'read_file', content: 'contents' },
        ],
      })
    );

    expect(sent.contents[1].parts[0]).toEqual({
      functionCall: { name: 'read_file', args: { path: 'b.ts' } },
      thoughtSignature: 'sig-123',
    });
  });

  test('waits out a rate limit instead of failing the turn', async () => {
    let calls = 0;
    const adapter = new GeminiAdapter('gemini-test', {
      apiKey: 'AIza-not-real',
      fetch: fakeFetch(() => {
        calls++;
        if (calls === 1) {
          return new Response('{"error":{"code":429,"details":[{"retryDelay":"0s"}]}}', {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n']);
      }),
    });

    const result = await collectStream(adapter.stream(request));
    expect(result.text).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('ollama adapter', () => {
  test('streams NDJSON and supports tools', async () => {
    const adapter = new OllamaAdapter('qwen2.5-coder', {
      fetch: fakeFetch(() =>
        ndjsonResponse([
          '{"message":{"role":"assistant","content":"Local "},"done":false}',
          '{"message":{"role":"assistant","content":"model."},"done":false}',
          '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"read_file","arguments":{"path":"c.ts"}}}]},"done":false}',
          '{"done":true,"done_reason":"stop","prompt_eval_count":4,"eval_count":6}',
        ])
      ),
    });
    const result = await collectStream(adapter.stream(request));
    expect(result.text).toBe('Local model.');
    expect(result.toolCalls[0]).toMatchObject({ name: 'read_file', args: { path: 'c.ts' } });
    expect(result.usage).toEqual({ promptTokens: 4, completionTokens: 6 });
    expect(result.finishReason).toBe('tool_calls');
  });

  test('explains a missing Ollama daemon', async () => {
    const adapter = new OllamaAdapter('llama3.2', {
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    const result = await adapter.test();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('ollama serve');
  });
});

describe('model router', () => {
  const config = (id: string, cloud: boolean, models: string[]): ProviderConfig => ({
    id,
    kind: cloud ? 'openai' : 'ollama',
    label: id,
    cloud,
    enabled: true,
    models,
  });

  const makeProvider = (id: string, cloud: boolean, models: string[]): RegisteredProvider => ({
    config: config(id, cloud, models),
    adapter: { model: models[0]!, kind: cloud ? 'openai' : ('ollama' as const), stream: async function* () {}, listModels: async () => models, test: async () => ({ ok: true, message: '' }) },
  });

  test('routes explicit model to its provider', () => {
    const router = new ModelRouter({
      providers: [makeProvider('local', false, ['qwen']), makeProvider('cloud', true, ['gpt'])],
      roles: {},
      allowCloud: true,
    });
    const result = router.select({ model: 'gpt' });
    expect(result.providerId).toBe('cloud');
    expect(result.reason).toContain('Explicit');
  });

  test('refuses a cloud model when cloud is disabled', () => {
    const router = new ModelRouter({
      providers: [makeProvider('cloud', true, ['gpt'])],
      roles: { main: { providerId: 'cloud', model: 'gpt' } },
      allowCloud: false,
    });
    expect(() => router.select({})).toThrow(EvaError);
    try {
      router.select({});
    } catch (error) {
      expect((error as EvaError).code).toBe('provider_misconfigured');
      expect((error as EvaError).message).toContain('Cloud provider');
    }
  });

  test('falls back from fast to main when no fast model is set', () => {
    const router = new ModelRouter({
      providers: [makeProvider('local', false, ['qwen'])],
      roles: { main: { providerId: 'local', model: 'qwen' } },
      allowCloud: false,
    });
    const result = router.select({ complexity: 'simple' });
    expect(result.role).toBe('main');
    expect(result.reason).toContain('No fast model');
  });

  test('requires a vision model for vision requests', () => {
    const router = new ModelRouter({
      providers: [makeProvider('local', false, ['qwen'])],
      roles: { main: { providerId: 'local', model: 'qwen' } },
      allowCloud: false,
    });
    expect(() => router.select({ requiresVision: true })).toThrow(/vision model/i);
  });

  test('uses the configured fast role', () => {
    const router = new ModelRouter({
      providers: [makeProvider('local', false, ['qwen', 'tiny'])],
      roles: {
        main: { providerId: 'local', model: 'qwen' },
        fast: { providerId: 'local', model: 'tiny' },
      },
      allowCloud: false,
    });
    expect(router.select({ complexity: 'simple' })).toMatchObject({ model: 'tiny', role: 'fast' });
  });
});

describe('anthropic adapter: thinking, errors and refusals', () => {
  const sse = (...events: unknown[]) => sseResponse(events.map((event) => `data: ${JSON.stringify(event)}\n\n`));
  const stop = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 3 } });

  test('replays thinking blocks unchanged and keeps a late system note in place', async () => {
    const sent: any[] = [];
    const adapter = new AnthropicAdapter('claude-opus-5-6', {
      apiKey: 'sk-ant-not-real',
      fetch: fakeFetch((_url, init) => {
        sent.push({ body: JSON.parse(String(init?.body)), headers: init?.headers });
        return sse(
          { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'read_file', input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } },
          stop('tool_use')
        );
      }),
    });
    const first = await collectEvents(adapter.stream({ ...request, model: 'claude-opus-5-6' }));
    const replay = first.find((event) => event.type === 'provider_content') as { content: unknown[] };
    await collectEvents(
      adapter.stream({
        ...request,
        model: 'claude-opus-5-6',
        messages: [
          { role: 'system', content: 'system prompt' },
          { role: 'user', content: 'go' },
          { role: 'assistant', content: '', providerContent: replay.content },
          { role: 'tool', toolCallId: 't1', name: 'read_file', content: 'x' },
          { role: 'system', content: 'run the tests' },
        ],
      })
    );
    expect(sent[1].body.system).toBe('system prompt');
    expect(sent[1].body.messages[1].content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a' } },
    ]);
    expect(sent[1].body.messages.at(-1).content[0].text).toContain('run the tests');
    expect(sent[0].body.fallbacks).toBe('default');
    expect(sent[0].headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01');
  });

  test('a mid-stream error or a truncated stream is not reported as success', async () => {
    const failing = new AnthropicAdapter('claude-haiku-5-5', {
      fetch: fakeFetch(() => sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })),
    });
    await expect(collectEvents(failing.stream(request))).rejects.toThrow('Overloaded');
    const truncated = new AnthropicAdapter('claude-haiku-5-5', {
      fetch: fakeFetch(() => sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } })),
    });
    await expect(collectEvents(truncated.stream(request))).rejects.toThrow('before it was complete');
  });

  test('a refusal runs no tools, and gateways get no beta fields', async () => {
    let body: any;
    const adapter = new AnthropicAdapter('claude-opus-5-6', {
      baseUrl: 'https://gateway.example/v1/',
      fetch: fakeFetch((url, init) => {
        expect(String(url)).toBe('https://gateway.example/v1/messages');
        body = JSON.parse(String(init?.body));
        return sse(
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'write_file', input: {} } },
          stop('refusal')
        );
      }),
    });
    const events = await collectEvents(adapter.stream(request));
    expect(events.some((event) => event.type === 'tool_call')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'refusal' });
    expect(body.fallbacks).toBeUndefined();
    expect(body.cache_control).toBeUndefined();
  });
});

async function collectEvents(stream: AsyncGenerator<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('tool result images', () => {
  const messages: LlmRequest['messages'] = [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'x', args: {} }, { id: 'b', name: 'x', args: {} }] },
    { role: 'tool', toolCallId: 'a', name: 'x', content: 'one', images: [{ mediaType: 'image/jpeg', data: 'AAAA' }] },
    { role: 'tool', toolCallId: 'b', name: 'x', content: 'two' },
  ];
  const capture = async (make: (fetchImpl: typeof fetch) => { stream(r: LlmRequest): AsyncGenerator<LlmStreamEvent> }) => {
    let body: any;
    const adapter = make(fakeFetch((_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('nope', { status: 400 });
    }));
    await collectEvents(adapter.stream({ model: 'm', messages })).catch(() => undefined);
    return body;
  };

  test('anthropic puts them inside the tool_result', async () => {
    const body = await capture((fetch) => new AnthropicAdapter('m', { fetch }));
    expect(body.messages[2].content[0].content[1].source.data).toBe('AAAA');
  });

  test('openai sends them after the whole batch of tool replies', async () => {
    const body = await capture((fetch) => new OpenAiCompatibleAdapter('openai', 'm', { fetch }));
    expect(body.messages.map((message: any) => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    expect(body.messages[4].content[1].image_url.url).toBe('data:image/jpeg;base64,AAAA');
  });
});
