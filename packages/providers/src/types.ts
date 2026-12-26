import type { ModelRole, ProviderKind } from '@eva/shared';

export type JsonSchema = Record<string, unknown>;

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /**
   * Provider continuation token that must be echoed back with the call.
   * Gemini returns a `thoughtSignature` on functionCall parts and rejects the
   * follow-up request when it is missing.
   */
  signature?: string;
}

export interface LlmImage {
  mediaType: 'image/jpeg' | 'image/png';
  /** Base64 without a data: prefix. */
  data: string;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: LlmToolCall[];
      /**
       * The provider's own content blocks, replayed verbatim by the adapter that
       * produced them (Anthropic thinking blocks). Valid only within the turn that
       * produced it: never persist it.
       */
      providerContent?: unknown[];
    }
  /** `images` live only for the turn that captured them and are never persisted. */
  | { role: 'tool'; toolCallId: string; name: string; content: string; images?: LlmImage[] };

export interface LlmRequest {
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export type LlmStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; call: LlmToolCall }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | { type: 'provider_content'; content: unknown[] }
  | { type: 'done'; reason: 'stop' | 'tool_calls' | 'length' | 'refusal' | 'other' };

export interface LlmResponse {
  text: string;
  toolCalls: LlmToolCall[];
  usage?: { promptTokens?: number; completionTokens?: number };
  finishReason: 'stop' | 'tool_calls' | 'length' | 'refusal' | 'other';
}

export interface ProviderTestResult {
  ok: boolean;
  message: string;
  models?: string[];
  latencyMs?: number;
}

export interface ProviderAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Injectable for tests and for custom transports. */
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  readonly model: string;
  stream(request: LlmRequest): AsyncGenerator<LlmStreamEvent>;
  listModels(): Promise<string[]>;
  test(model?: string): Promise<ProviderTestResult>;
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl?: string;
  /** Whether requests leave the machine. Ollama is local. */
  cloud: boolean;
  enabled: boolean;
  models: string[];
}

export interface RouteRequest {
  role?: ModelRole;
  complexity?: 'simple' | 'complex';
  requiresVision?: boolean;
  model?: string;
  providerId?: string;
}

export interface RouteResult {
  provider: ProviderAdapter;
  providerId: string;
  model: string;
  role: ModelRole;
  reason: string;
}

export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434',
  'openai-compatible': 'http://127.0.0.1:1234/v1',
};

export function isCloudKind(kind: ProviderKind): boolean {
  return kind !== 'ollama';
}

export async function collectStream(
  stream: AsyncGenerator<LlmStreamEvent>
): Promise<LlmResponse> {
  let text = '';
  const toolCalls: LlmToolCall[] = [];
  let usage: LlmResponse['usage'];
  let finishReason: LlmResponse['finishReason'] = 'other';

  for await (const event of stream) {
    if (event.type === 'text') text += event.text;
    else if (event.type === 'tool_call') toolCalls.push(event.call);
    else if (event.type === 'usage') {
      // Providers may report the two counts in separate events.
      usage = {
        promptTokens: event.promptTokens ?? usage?.promptTokens,
        completionTokens: event.completionTokens ?? usage?.completionTokens,
      };
    } else if (event.type === 'done') finishReason = event.reason;
  }

  return { text, toolCalls, usage, finishReason };
}
