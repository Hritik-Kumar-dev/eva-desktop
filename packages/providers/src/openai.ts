// OpenAI-compatible adapter. Covers OpenAI, OpenRouter, LM Studio, vLLM and
// any custom `/v1` endpoint that follows the chat-completions contract.

import { EvaError } from '@eva/shared';
import {
  DEFAULT_BASE_URLS,
  type LlmImage,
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

interface OpenAiChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function toOpenAiMessages(messages: LlmMessage[]): unknown[] {
  // The API accepts images only in user messages, and no other message may sit
  // between the replies to one batch of tool calls.
  let images: LlmImage[] = [];
  return messages.flatMap((message, index) => {
    const payload = toOpenAiMessage(message);
    if (message.role !== 'tool') return [payload];
    images.push(...(message.images ?? []));
    if (messages[index + 1]?.role === 'tool' || images.length === 0) return [payload];
    const attached = images;
    images = [];
    return [
      payload,
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Images returned by the tool calls above:' },
          ...attached.map((image) => ({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } })),
        ],
      },
    ];
  });
}

function toOpenAiMessage(message: LlmMessage): unknown {
    if (message.role === 'assistant') {
      const payload: Record<string, unknown> = { role: 'assistant', content: message.content || null };
      if (message.toolCalls?.length) {
        payload.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }));
      }
      return payload;
    }
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    }
    return { role: message.role, content: message.content };
}

export class OpenAiCompatibleAdapter implements ProviderAdapter {
  readonly kind;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders: Record<string, string>;
  private readonly label: string;

  constructor(
    kind: ProviderAdapter['kind'],
    model: string,
    options: ProviderAdapterOptions = {},
    label = 'OpenAI'
  ) {
    this.kind = kind;
    this.model = model;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URLS[kind];
    this.apiKey = options.apiKey;
    this.fetchImpl = resolveFetch(options.fetch);
    this.extraHeaders = options.headers ?? {};
    this.label = label;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.extraHeaders,
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    if (this.kind === 'openrouter') {
      headers['http-referer'] ??= 'https://github.com/eva-desktop/eva-desktop';
      headers['x-title'] ??= 'Eva Desktop';
    }
    return headers;
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const model = request.model || this.model;
    const reasoningModel = this.kind === 'openai' && /^(o[1-9]|gpt-5|gpt-6)/i.test(model);
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAiMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = 'auto';
      // Some GPT-6 models default to reasoning mode in chat completions, which
      // rejects function tools. Turning reasoning off for tool turns keeps the
      // agent loop compatible while preserving reasoning for plain replies.
      if (this.kind === 'openai' && /^gpt-6/i.test(model)) body.reasoning_effort = 'none';
    }
    if (request.temperature !== undefined && !reasoningModel) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) {
      body[reasoningModel ? 'max_completion_tokens' : 'max_tokens'] = request.maxTokens;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throw EvaError.from(error);
    }
    await assertOk(response, this.label);

    const pending = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: 'stop' | 'tool_calls' | 'length' | 'other' = 'other';

    for await (const message of parseSse(response.body)) {
      if (message.data === '[DONE]') break;
      let chunk: OpenAiChunk;
      try {
        chunk = JSON.parse(message.data) as OpenAiChunk;
      } catch {
        continue;
      }

      if (chunk.usage) {
        yield {
          type: 'usage',
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
        };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      if (choice.delta?.content) {
        yield { type: 'text', text: choice.delta.content };
      }

      for (const toolCall of choice.delta?.tool_calls ?? []) {
        const index = toolCall.index ?? 0;
        const existing = pending.get(index) ?? { id: '', name: '', args: '' };
        if (toolCall.id) existing.id = toolCall.id;
        if (toolCall.function?.name) existing.name += toolCall.function.name;
        if (toolCall.function?.arguments) existing.args += toolCall.function.arguments;
        pending.set(index, existing);
      }

      if (choice.finish_reason) {
        finishReason =
          choice.finish_reason === 'tool_calls'
            ? 'tool_calls'
            : choice.finish_reason === 'length'
              ? 'length'
              : 'stop';
      }
    }

    for (const [index, call] of [...pending.entries()].sort(([a], [b]) => a - b)) {
      if (!call.name) continue;
      let args: Record<string, unknown> = {};
      try {
        args = call.args ? (JSON.parse(call.args) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      const toolCall: LlmToolCall = {
        id: call.id || `call_${index}`,
        name: call.name,
        args,
      };
      yield { type: 'tool_call', call: toolCall };
    }

    yield {
      type: 'done',
      reason: pending.size > 0 ? 'tool_calls' : finishReason,
    };
  }

  async listModels(): Promise<string[]> {
    try {
      const data = await fetchJson<{ data?: Array<{ id?: string }> }>(
        this.fetchImpl,
        joinUrl(this.baseUrl, 'models'),
        { headers: this.headers() },
        this.label
      );
      return (data.data ?? [])
        .map((entry) => entry.id)
        .filter((id): id is string => typeof id === 'string')
        .sort();
    } catch (error) {
      throw EvaError.from(error);
    }
  }

  async test(model?: string): Promise<ProviderTestResult> {
    const startedAt = Date.now();
    try {
      const models = await this.listModels();
      if (models.length === 0) {
        return { ok: false, message: 'Endpoint reachable but returned no models' };
      }
      const wanted = model ?? this.model;
      const present = models.includes(wanted);
      return {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        message: present
          ? `Connected. ${wanted} is available.`
          : `Connected. Note: ${wanted} was not in the model list.`,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: EvaError.from(error).message,
      };
    }
  }
}
