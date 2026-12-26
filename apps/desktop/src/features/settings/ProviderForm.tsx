import React, { useState } from 'react';
import type { ProviderKind } from '@eva/shared';
import { useApp } from '../../store.js';
import { Field } from '../../components.js';

const KINDS: Array<{ value: ProviderKind; label: string; local?: boolean }> = [
  { value: 'ollama', label: 'Ollama (local)', local: true },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'openai-compatible', label: 'Custom OpenAI-compatible endpoint', local: true },
];

const DEFAULT_URLS: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434',
  'openai-compatible': 'http://127.0.0.1:1234/v1',
};

const MODEL_EXAMPLES: Record<ProviderKind, string> = {
  ollama: 'qwen2.5-coder:7b',
  openai: 'gpt-4.1',
  anthropic: 'claude-opus-5-6',
  gemini: 'gemini-2.5-flash',
  openrouter: 'anthropic/claude-sonnet-4.5',
  'openai-compatible': 'local-model',
};

export function ProviderForm({
  initialKind = 'ollama',
  onSaved,
  compact,
}: {
  initialKind?: ProviderKind;
  onSaved?: (providerId: string, model?: string) => void;
  compact?: boolean;
}): JSX.Element {
  const { saveProvider, testProvider, refreshProviders, state } = useApp();
  const [savedId, setSavedId] = useState<string>();
  const [kind, setKind] = useState<ProviderKind>(initialKind);
  const [label, setLabel] = useState(KINDS.find((k) => k.value === initialKind)?.label ?? 'Provider');
  const [baseUrl, setBaseUrl] = useState(DEFAULT_URLS[initialKind] ?? '');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string>('');

  const isLocal = KINDS.find((k) => k.value === kind)?.local;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setResult('');
    try {
      const provider = await saveProvider({
        ...(savedId ? { id: savedId } : {}),
        kind,
        label: label.trim() || kind,
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
      });
      setSavedId(provider.id);
      setApiKey('');
      const test = await testProvider(provider.id, model.trim() || undefined);
      await refreshProviders();
      setResult(test.ok ? `Connected. ${test.message}` : `Saved, but the test failed: ${test.message}`);
      onSaved?.(provider.id, model.trim() || provider.models[0]);
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="col" onSubmit={submit}>
      <div className="row wrap">
        <div className="grow">
          <Field label="Provider">
            <select
              value={kind}
              onChange={(event) => {
                const next = event.target.value as ProviderKind;
                setKind(next);
                setSavedId(undefined);
                setApiKey('');
                setModel('');
                setBaseUrl(DEFAULT_URLS[next] ?? '');
                setLabel(KINDS.find((k) => k.value === next)?.label ?? next);
                setResult('');
              }}
            >
              {KINDS.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {!compact ? (
          <div className="grow">
            <Field label="Label">
              <input value={label} onChange={(event) => setLabel(event.target.value)} />
            </Field>
          </div>
        ) : null}
      </div>

      <Field label="Endpoint" hint={kind === 'ollama' ? 'Eva talks to Ollama directly; no OpenAI shim required.' : undefined}>
        <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} spellCheck={false} />
      </Field>

      {!isLocal || kind === 'openai-compatible' ? (
        <Field
          label={isLocal ? 'API key (optional)' : 'API key'}
          hint="Stored in your OS keychain, never in the database or logs."
        >
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            autoComplete="off"
            placeholder={kind === 'openai' ? 'sk-…' : ''}
          />
        </Field>
      ) : null}

      <Field label="Default model" hint="Leave empty to discover the models available at this endpoint.">
        <input value={model} onChange={(event) => setModel(event.target.value)} placeholder={`e.g. ${MODEL_EXAMPLES[kind]}`} />
      </Field>

      <div className="row">
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Checking…' : savedId ? 'Update and test' : 'Save and test'}
        </button>
        {state.providers.length > 0 ? <span className="hint">{state.providers.length} configured</span> : null}
      </div>
      {result ? <div className="hint" style={{ color: result.startsWith('Connected') ? 'var(--ok)' : 'var(--warn)' }}>{result}</div> : null}
    </form>
  );
}
