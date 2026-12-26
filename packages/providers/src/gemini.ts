// Google Gemini generateContent adapter (streaming, function calling).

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

type GeminiPart =
  | { text: string; thoughtSignature?: string }
  | { functionCall: { name: string; args: Record<string, unknown> }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown> } }
  | { inlineData: { mimeType: string; data: string } };

function toGeminiContents(messages: LlmMessage[]): {
  systemInstruction?: { parts: GeminiPart[] };
  contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }>;
} {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');

  const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = [];

  for (const message of messages) {
    if (message.role === 'system') continue;

    if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        parts.push({
          functionCall: { name: call.name, args: call.args },
          // Gemini rejects the next request when a returned signature is dropped.
          ...(call.signature ? { thoughtSignature: call.signature } : {}),
        });
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }

    if (message.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          { functionResponse: { name: message.name, response: { content: message.content } } },
          ...(message.images ?? []).map((image) => ({ inlineData: { mimeType: image.mediaType, data: image.data } })),
        ],
      });
      continue;
    }

    contents.push({ role: 'user', parts: [{ text: message.content }] });
  }

  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
  };
}

/**
 * Free-tier Gemini keys allow only a handful of requests per minute and answer
 * with 429 plus a retry hint. Waiting that out is far better than failing a
 * long agent turn, so a bounded retry happens before the error is surfaced.
 */
function retryDelayMs(response: Response, body: string, attempt: number): number {
  const header = Number(response.headers.get('retry-after'));
  if (Number.isFinite(header) && header >= 0) return Math.min(header * 1_000, 25_000);
  const hinted = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  if (hinted) return Math.min(Number(hinted[1]) * 1_000, 25_000);
  return Math.min(2_000 * 2 ** attempt, 25_000);
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

const MAX_RATE_LIMIT_RETRIES = 2;

export class GeminiAdapter implements ProviderAdapter {
  readonly kind = 'gemini' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(model: string, options: ProviderAdapterOptions = {}) {
    this.model = model;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URLS.gemini;
    this.apiKey = options.apiKey;
    this.fetchImpl = resolveFetch(options.fetch);
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    if (!this.apiKey) {
      throw new EvaError('provider_misconfigured', 'Gemini requires an API key');
    }
    const model = request.model || this.model;
    const { systemInstruction, contents } = toGeminiContents(request.messages);
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
      },
    };
    if (systemInstruction) body.systemInstruction = systemInstruction;
    if (request.tools?.length) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        },
      ];
    }

    const url = `${joinUrl(
      this.baseUrl,
      `v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`
    )}?alt=sse&key=${encodeURIComponent(this.apiKey)}`;

    let response: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      } catch (error) {
        throw EvaError.from(error);
      }
      if (response.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES || request.signal?.aborted) break;
      const detail = await response.clone().text().catch(() => '');
      await wait(retryDelayMs(response, detail, attempt), request.signal);
      if (request.signal?.aborted) break;
    }
    await assertOk(response, 'Gemini');

    let toolCallIndex = 0;
    let sawToolCall = false;
    let finishReason = 'STOP';

    for await (const message of parseSse(response.body)) {
      let chunk: any;
      try {
        chunk = JSON.parse(message.data);
      } catch {
        continue;
      }

      if (chunk.usageMetadata) {
        yield {
          type: 'usage',
          promptTokens: chunk.usageMetadata.promptTokenCount,
          completionTokens: chunk.usageMetadata.candidatesTokenCount,
        };
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) continue;
      if (candidate.finishReason) finishReason = candidate.finishReason;

      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === 'string' && part.text) {
          yield { type: 'text', text: part.text };
        } else if (part.functionCall) {
          sawToolCall = true;
          const call: LlmToolCall = {
            id: `gemini_${toolCallIndex++}`,
            name: part.functionCall.name,
            args: (part.functionCall.args ?? {}) as Record<string, unknown>,
            ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
          };
          yield { type: 'tool_call', call };
        }
      }
    }

    yield {
      type: 'done',
      reason: sawToolCall
        ? 'tool_calls'
        : finishReason === 'MAX_TOKENS'
          ? 'length'
          : finishReason === 'STOP'
            ? 'stop'
            : 'other',
    };
  }

  async listModels(): Promise<string[]> {
    if (!this.apiKey) throw new EvaError('provider_misconfigured', 'Gemini requires an API key');
    const data = await fetchJson<{ models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> }>(
      this.fetchImpl,
      `${joinUrl(this.baseUrl, 'v1beta/models')}?key=${encodeURIComponent(this.apiKey)}`,
      { headers: { 'content-type': 'application/json' } },
      'Gemini'
    );
    return (data.models ?? [])
      .filter((model) => !model.supportedGenerationMethods || model.supportedGenerationMethods.includes('generateContent'))
      .map((model) => (model.name ?? '').replace(/^models\//, ''))
      .filter(Boolean)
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
