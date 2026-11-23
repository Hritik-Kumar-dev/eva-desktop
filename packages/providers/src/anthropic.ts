// Anthropic Messages API adapter (streaming, tool use).

import { EvaError } from '@eva/shared';
import {
  DEFAULT_BASE_URLS,
  type LlmMessage,
  type LlmRequest,
  type LlmStreamEvent,
  type LlmToolCall,
  type ProviderAdapter,
  type ProviderAdapterOptions,
  type ProviderTestResult,
} from './types.js';
import { assertOk, fetchJson, joinUrl, resolveFetch } from './http.js';
import { parseSse } from './sse.js';

const API_VERSION = '2023-06-01';

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

function toAnthropicMessages(messages: LlmMessage[]): {
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>;
} {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');

  const output: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];

  for (const message of messages) {
    if (message.role === 'system') continue;

    if (message.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      }
      if (blocks.length) output.push({ role: 'assistant', content: blocks });
      continue;
    }

    if (message.role === 'tool') {
      const block: AnthropicBlock = {
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      const last = output[output.length - 1];
      if (last && last.role === 'user' && last.content.every((item) => item.type === 'tool_result')) {
        last.content.push(block);
      } else {
        output.push({ role: 'user', content: [block] });
      }
      continue;
    }

    output.push({ role: 'user', content: [{ type: 'text', text: message.content }] });
  }

  return { ...(system ? { system } : {}), messages: output };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly kind = 'anthropic' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(model: string, options: ProviderAdapterOptions = {}) {
    this.model = model;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URLS.anthropic;
    this.apiKey = options.apiKey;
    this.fetchImpl = resolveFetch(options.fetch);
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': API_VERSION,
    };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;
    return headers;
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const { system, messages } = toAnthropicMessages(request.messages);
    const body: Record<string, unknown> = {
      model: request.model || this.model,
      max_tokens: request.maxTokens ?? 4096,
      messages,
      stream: true,
    };
    if (system) body.system = system;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, 'v1/messages'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throw EvaError.from(error);
    }
    await assertOk(response, 'Anthropic');

    const blocks = new Map<number, { id: string; name: string; json: string }>();
    let stopReason = 'end_turn';

    for await (const message of parseSse(response.body)) {
      if (!message.data) continue;
      let event: any;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }

      switch (event.type) {
        case 'message_start':
          if (event.message?.usage?.input_tokens !== undefined) {
            yield { type: 'usage', promptTokens: event.message.usage.input_tokens };
          }
          break;
        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') {
            blocks.set(event.index ?? 0, {
              id: event.content_block.id,
              name: event.content_block.name,
              json: '',
            });
          }
          break;
        case 'content_block_delta': {
          const delta = event.delta;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            yield { type: 'text', text: delta.text };
          } else if (delta?.type === 'input_json_delta') {
            const existing = blocks.get(event.index ?? 0);
            if (existing) existing.json += delta.partial_json ?? '';
          }
          break;
        }
        case 'message_delta':
          if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
          if (event.usage?.output_tokens !== undefined) {
            yield { type: 'usage', completionTokens: event.usage.output_tokens };
          }
          break;
        default:
          break;
      }
    }

    for (const [, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
      let args: Record<string, unknown> = {};
      try {
        args = block.json ? (JSON.parse(block.json) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      const call: LlmToolCall = { id: block.id, name: block.name, args };
      yield { type: 'tool_call', call };
    }

    yield {
      type: 'done',
      reason:
        stopReason === 'tool_use'
          ? 'tool_calls'
          : stopReason === 'max_tokens'
            ? 'length'
            : stopReason === 'end_turn' || stopReason === 'stop_sequence'
              ? 'stop'
              : 'other',
    };
  }

  async listModels(): Promise<string[]> {
    const data = await fetchJson<{ data?: Array<{ id?: string }> }>(
      this.fetchImpl,
      joinUrl(this.baseUrl, 'v1/models'),
      { headers: this.headers() },
      'Anthropic'
    );
    return (data.data ?? [])
      .map((entry) => entry.id)
      .filter((id): id is string => typeof id === 'string')
      .sort();
  }

  async test(model?: string): Promise<ProviderTestResult> {
    const startedAt = Date.now();
    try {
      const models = await this.listModels();
      return {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        message: models.includes(model ?? this.model)
          ? `Connected. ${model ?? this.model} is available.`
          : 'Connected (model list did not include the selected model).',
      };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - startedAt, message: EvaError.from(error).message };
    }
  }
}
