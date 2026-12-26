// Native Ollama adapter (`/api/chat`, NDJSON). Using the native API means local
// models work without an OpenAI compatibility shim and model discovery is real.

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

interface OllamaChunk {
  message?: {
    role?: string;
    content?: string;
    tool_calls?: Array<{ function?: { name?: string; arguments?: Record<string, unknown> | string } }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

function toOllamaMessages(messages: LlmMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const payload: Record<string, unknown> = { role: 'assistant', content: message.content };
      if (message.toolCalls?.length) {
        payload.tool_calls = message.toolCalls.map((call) => ({
          function: { name: call.name, arguments: call.args },
        }));
      }
      return payload;
    }
    if (message.role === 'tool') {
      return {
        role: 'tool',
        content: message.content,
        ...(message.images?.length ? { images: message.images.map((image) => image.data) } : {}),
      };
    }
    return { role: message.role, content: message.content };
  });
}

async function* parseNdjson(body: ReadableStream<Uint8Array> | null): AsyncGenerator<OllamaChunk> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          yield JSON.parse(line) as OllamaChunk;
        } catch {
          continue;
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      try {
        yield JSON.parse(tail) as OllamaChunk;
      } catch {
        // ignore truncated tail
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class OllamaAdapter implements ProviderAdapter {
  readonly kind = 'ollama' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders: Record<string, string>;

  constructor(model: string, options: ProviderAdapterOptions = {}) {
    this.model = model;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URLS.ollama;
    this.fetchImpl = resolveFetch(options.fetch);
    this.extraHeaders = options.headers ?? {};
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const body: Record<string, unknown> = {
      model: request.model || this.model,
      messages: toOllamaMessages(request.messages),
      stream: true,
      options: {
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxTokens !== undefined ? { num_predict: request.maxTokens } : {}),
      },
    };
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }

    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, 'api/chat'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.extraHeaders },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throw EvaError.from(error);
    }
    await assertOk(response, 'Ollama');

    let toolIndex = 0;
    let sawToolCall = false;
    let doneReason = 'stop';

    for await (const chunk of parseNdjson(response.body)) {
      if (chunk.error) {
        throw new EvaError('provider_unavailable', `Ollama: ${chunk.error}`);
      }
      if (chunk.message?.content) {
        yield { type: 'text', text: chunk.message.content };
      }
      for (const raw of chunk.message?.tool_calls ?? []) {
        if (!raw.function?.name) continue;
        let args: Record<string, unknown> = {};
        if (typeof raw.function.arguments === 'string') {
          try {
            args = JSON.parse(raw.function.arguments) as Record<string, unknown>;
          } catch {
            args = {};
          }
        } else {
          args = raw.function.arguments ?? {};
        }
        sawToolCall = true;
        const call: LlmToolCall = { id: `ollama_${toolIndex++}`, name: raw.function.name, args };
        yield { type: 'tool_call', call };
      }
      if (chunk.done) {
        doneReason = chunk.done_reason ?? 'stop';
        if (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined) {
          yield {
            type: 'usage',
            promptTokens: chunk.prompt_eval_count,
            completionTokens: chunk.eval_count,
          };
        }
      }
    }

    yield {
      type: 'done',
      reason: sawToolCall ? 'tool_calls' : doneReason === 'length' ? 'length' : 'stop',
    };
  }

  async listModels(): Promise<string[]> {
    const data = await fetchJson<{ models?: Array<{ name?: string; model?: string }> }>(
      this.fetchImpl,
      joinUrl(this.baseUrl, 'api/tags'),
      { headers: this.extraHeaders },
      'Ollama'
    );
    return (data.models ?? [])
      .map((model) => model.name ?? model.model ?? '')
      .filter(Boolean)
      .sort();
  }

  async test(model?: string): Promise<ProviderTestResult> {
    const startedAt = Date.now();
    try {
      const models = await this.listModels();
      if (models.length === 0) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          message: 'Ollama is running but no models are installed. Run `ollama pull <model>`.',
        };
      }
      const wanted = model ?? this.model;
      return {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        message: models.includes(wanted)
          ? `Ollama is running. ${wanted} is available.`
          : `Ollama is running. Installed models: ${models.join(', ')}`,
      };
    } catch (error) {
      const message = EvaError.from(error).message;
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: /ECONNREFUSED|fetch failed/i.test(message)
          ? 'Ollama is not reachable at the configured address. Install it from https://ollama.com and run `ollama serve`.'
          : message,
      };
    }
  }
}
