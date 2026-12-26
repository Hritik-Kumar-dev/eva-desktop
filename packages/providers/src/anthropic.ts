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
// Thinking counts toward this ceiling, and responses are streamed.
const DEFAULT_MAX_TOKENS = 32_000;
// Models whose refusals the API can re-run on a fallback model in the same call.
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])(-\d{8})?$/;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string | ToolResultPart[] };

type ToolResultPart =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

/** A response block as received, kept so it can be replayed unchanged. */
type ResponseBlock = { type: string; [key: string]: any };

function toAnthropicMessages(messages: LlmMessage[]): {
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>;
} {
  // Only the leading system messages form the system prompt. A later one (the
  // loop's completion check) stays in place: hoisting it would rewrite the
  // history the model already answered and discard the prompt cache.
  let start = 0;
  while (messages[start]?.role === 'system') start++;
  const system = messages
    .slice(0, start)
    .map((message) => message.content)
    .join('\n\n');

  const output: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];

  for (const message of messages.slice(start)) {
    if (message.role === 'assistant') {
      if (message.providerContent?.length) {
        output.push({ role: 'assistant', content: message.providerContent as AnthropicBlock[] });
        continue;
      }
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
        content: message.images?.length
          ? [
              { type: 'text', text: message.content },
              ...message.images.map((image) => ({
                type: 'image' as const,
                source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
              })),
            ]
          : message.content,
      };
      const last = output[output.length - 1];
      if (last && last.role === 'user' && last.content.every((item) => item.type === 'tool_result')) {
        last.content.push(block);
      } else {
        output.push({ role: 'user', content: [block] });
      }
      continue;
    }

    const text = message.role === 'system' ? `[Note from Eva, not the user]\n${message.content}` : message.content;
    output.push({ role: 'user', content: [{ type: 'text', text }] });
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
    // Endpoints are joined with `v1/...`, so accept a base URL that already ends in it.
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '').replace(/\/v1$/, '');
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
    const model = request.model || this.model;
    // Gateways and proxies may reject the newer request fields.
    const official = this.baseUrl === DEFAULT_BASE_URLS.anthropic;
    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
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
    const headers = this.headers();
    if (official) {
      // The agent loop resends a growing prefix on every step.
      body.cache_control = { type: 'ephemeral' };
      if (FALLBACK_MODELS.test(model)) {
        body.fallbacks = 'default';
        headers['anthropic-beta'] = FALLBACK_BETA;
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, 'v1/messages'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throw EvaError.from(error);
    }
    await assertOk(response, 'Anthropic');

    const blocks = new Map<number, ResponseBlock>();
    const inputs = new Map<number, string>();
    let stopReason: string | undefined;

    for await (const message of parseSse(response.body)) {
      if (!message.data) continue;
      let event: any;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }

      switch (event.type) {
        case 'message_start': {
          const usage = event.message?.usage;
          if (usage?.input_tokens !== undefined) {
            yield {
              type: 'usage',
              promptTokens:
                usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
            };
          }
          break;
        }
        case 'content_block_start': {
          const block = event.content_block;
          if (!block?.type) break;
          if (block.type === 'fallback') {
            // What the declining model thought or asked to run must not be replayed or executed.
            for (const [index, earlier] of blocks) {
              if (earlier.type !== 'text' && earlier.type !== 'fallback') blocks.delete(index);
            }
          }
          blocks.set(event.index ?? 0, { ...block });
          if (block.type === 'text' && block.text) yield { type: 'text', text: block.text };
          break;
        }
        case 'content_block_delta': {
          const delta = event.delta;
          const index = event.index ?? 0;
          let block = blocks.get(index);
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            if (!block) blocks.set(index, (block = { type: 'text', text: '' }));
            block.text = (block.text ?? '') + delta.text;
            yield { type: 'text', text: delta.text };
          } else if (!block) {
            break;
          } else if (delta?.type === 'input_json_delta') {
            inputs.set(index, (inputs.get(index) ?? '') + (delta.partial_json ?? ''));
          } else if (delta?.type === 'thinking_delta') {
            block.thinking = (block.thinking ?? '') + (delta.thinking ?? '');
          } else if (delta?.type === 'signature_delta') {
            block.signature = delta.signature;
          }
          break;
        }
        case 'message_delta':
          if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
          if (event.usage?.output_tokens !== undefined) {
            yield { type: 'usage', completionTokens: event.usage.output_tokens };
          }
          break;
        case 'error':
          throw new EvaError(
            event.error?.type === 'rate_limit_error' ? 'rate_limited' : 'provider_unavailable',
            `Anthropic stream failed: ${event.error?.message ?? event.error?.type ?? 'unknown error'}`,
            { hint: 'Retry the request in a moment.' }
          );
        default:
          break;
      }
    }

    if (!stopReason) {
      throw new EvaError('provider_unavailable', 'The Anthropic response ended before it was complete.', {
        hint: 'Check the network connection and retry.',
      });
    }

    const content: ResponseBlock[] = [];
    const calls: LlmToolCall[] = [];
    for (const [index, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
      if (block.type === 'tool_use') {
        let args: Record<string, unknown> = {};
        try {
          const json = inputs.get(index);
          args = json ? (JSON.parse(json) as Record<string, unknown>) : (block.input ?? {});
        } catch {
          args = {};
        }
        block.input = args;
        calls.push({ id: block.id, name: block.name, args });
      }
      // The API rejects empty text blocks on replay.
      if (block.type !== 'text' || block.text) content.push(block);
    }

    if (stopReason !== 'refusal') {
      for (const call of calls) yield { type: 'tool_call', call };
      if (content.some((block) => ['thinking', 'redacted_thinking', 'fallback'].includes(block.type))) {
        yield { type: 'provider_content', content };
      }
    }

    yield {
      type: 'done',
      reason:
        stopReason === 'tool_use'
          ? 'tool_calls'
          : stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded'
            ? 'length'
            : stopReason === 'refusal'
              ? 'refusal'
              : stopReason === 'end_turn' || stopReason === 'stop_sequence'
                ? 'stop'
                : 'other',
    };
  }

  async listModels(): Promise<string[]> {
    const data = await fetchJson<{ data?: Array<{ id?: string }> }>(
      this.fetchImpl,
      joinUrl(this.baseUrl, 'v1/models?limit=1000'),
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
