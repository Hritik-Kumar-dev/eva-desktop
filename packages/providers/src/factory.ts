import type { ProviderKind } from '@eva/shared';
import { AnthropicAdapter } from './anthropic.js';
import { GeminiAdapter } from './gemini.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAiCompatibleAdapter } from './openai.js';
import type { ProviderAdapter, ProviderAdapterOptions } from './types.js';

const LABELS: Record<ProviderKind, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  'openai-compatible': 'Custom endpoint',
};

export function createAdapter(
  kind: ProviderKind,
  model: string,
  options: ProviderAdapterOptions = {}
): ProviderAdapter {
  switch (kind) {
    case 'anthropic':
      return new AnthropicAdapter(model, options);
    case 'gemini':
      return new GeminiAdapter(model, options);
    case 'ollama':
      return new OllamaAdapter(model, options);
    case 'openai':
    case 'openrouter':
    case 'openai-compatible':
      return new OpenAiCompatibleAdapter(kind, model, options, LABELS[kind]);
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unsupported provider kind: ${String(exhaustive)}`);
    }
  }
}
