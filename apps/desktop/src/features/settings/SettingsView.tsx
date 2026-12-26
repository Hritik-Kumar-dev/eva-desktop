import React, { useEffect, useState } from 'react';
import type { AutonomyPreset } from '@eva/shared';
import { useApp } from '../../store.js';
import { Field, PageHeader, Pill } from '../../components.js';
import { VoiceSettings } from './VoiceSettings.js';
import { McpSettings } from './McpSettings.js';
import { ProviderForm } from './ProviderForm.js';
import { AgentSettings } from './AgentSettings.js';
import { selectableChatModels } from '../../models.js';

export function SettingsView(): JSX.Element {
  const {
    state,
    beginAuth,
    cancelAuth,
    setNav,
    logout,
    testProvider,
    discoverModels,
    removeProvider,
    setRoles,
    updateSettings,
  } = useApp();
  const [error, setError] = useState('');
  const attempt = async (action: () => Promise<unknown>) => {
    setError('');
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const [apiUrl, setApiUrl] = useState(state.settings?.apiBaseUrl ?? '');
  const [roleDraft, setRoleDraft] = useState<Record<string, string>>({
    main: state.settings?.roles.main ? `${state.settings.roles.main.providerId}::${state.settings.roles.main.model}` : '',
    fast: state.settings?.roles.fast ? `${state.settings.roles.fast.providerId}::${state.settings.roles.fast.model}` : '',
    vision: state.settings?.roles.vision ? `${state.settings.roles.vision.providerId}::${state.settings.roles.vision.model}` : '',
  });

  useEffect(() => {
    const roles = state.settings?.roles ?? {};
    setRoleDraft(Object.fromEntries(Object.entries(roles).map(([role, ref]) => [role, `${ref.providerId}::${ref.model}`])));
  }, [state.settings?.roles]);

  const options = state.providers.flatMap((provider) =>
    selectableChatModels(provider.models).map((model) => ({
      value: `${provider.id}::${model}`,
      label: `${provider.label} · ${model}`,
    }))
  );

  const saveRoles = async () => {
    const roles: Record<string, { providerId: string; model: string }> = {};
    for (const [role, value] of Object.entries(roleDraft)) {
      if (!value) continue;
      const [providerId, model] = value.split('::');
      if (providerId && model) roles[role] = { providerId, model };
    }
    await setRoles(roles);
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="Preferences"
        title="Settings"
        description="Providers, model routing, autonomy, and account controls. Credentials stay in your OS keychain. Model requests go directly to your chosen provider."
      />

      {error ? <div role="alert" className="hint danger-text">{error}</div> : null}
      <div className="card">
        <div className="card-title">GitHub (optional)</div>
        {state.auth.authenticated ? (
          <div className="row">
            <div className="grow muted">
              Signed in as <strong>{state.auth.user?.login}</strong>
              {state.auth.offline ? ' (offline cached session)' : ''}
            </div>
            <button onClick={() => setNav('github')}>Repositories</button>
            <button onClick={() => setNav('pull-requests')}>Pull requests</button>
            <button onClick={() => void logout()}>Sign out</button>
          </div>
        ) : (
          <div className="row">
            <div className="grow muted">Connect GitHub to browse repositories and manage pull requests.</div>
            <button className="primary" onClick={() => void beginAuth()} disabled={state.authBusy}>
              {state.authBusy ? 'Waiting…' : 'Connect GitHub'}
            </button>
            {state.authBusy ? <button onClick={cancelAuth}>Cancel sign-in</button> : null}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">AI providers</div>
        {state.providers.length === 0 ? (
          <div className="hint" style={{ marginBottom: 12 }}>
            No providers configured. Add a local Ollama instance or bring an API key.
          </div>
        ) : (
          <div className="col" style={{ marginBottom: 14 }}>
            {state.providers.map((provider) => (
              <div key={provider.id} className="provider-row">
                <div className="grow stack">
                  <div className="row">
                    <strong>{provider.label}</strong>
                    <Pill>{provider.kind}</Pill>
                    <Pill tone={provider.cloud ? 'warn' : 'ok'}>{provider.cloud ? 'cloud' : 'local'}</Pill>
                    <Pill tone={provider.hasCredential ? 'ok' : provider.cloud ? 'warn' : 'default'}>
                      {provider.hasCredential ? 'key stored' : provider.cloud ? 'no key' : 'no key needed'}
                    </Pill>
                  </div>
                  <div className="mono faint" style={{ fontSize: 10.5 }}>{provider.baseUrl}</div>
                  <div className="hint">{provider.models.length} model(s): {provider.models.slice(0, 6).join(', ') || 'none discovered'}</div>
                  {testResult[provider.id] ? <div className="hint">{testResult[provider.id]}</div> : null}
                </div>
                <div className="row wrap">
                  <button
                    onClick={() => void attempt(async () => {
                      const result = await testProvider(provider.id);
                      setTestResult((current) => ({ ...current, [provider.id]: result.message }));
                    })}
                  >
                    Test
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        const models = await discoverModels(provider.id);
                        setTestResult((current) => ({
                          ...current,
                          [provider.id]: `Discovered ${models.length} model(s).`,
                        }));
                      } catch (error) {
                        setTestResult((current) => ({
                          ...current,
                          [provider.id]: error instanceof Error ? error.message : String(error),
                        }));
                      }
                    }}
                  >
                    Models
                  </button>
                  <button
                    className="danger"
                    onClick={() => void attempt(() => removeProvider(provider.id))}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <details>
          <summary className="label" style={{ cursor: 'pointer' }}>Add a provider</summary>
          <div style={{ marginTop: 12 }}>
            <ProviderForm />
          </div>
        </details>
      </div>

      <AgentSettings />

      <div className="card">
        <div className="card-title">Model roles</div>
        <p className="hint" style={{ marginTop: 0 }}>
          Choose the provider and model used for coding, fast tasks, and image understanding. The active coding
          model is also available in the Chat composer. Cloud requests stay disabled when cloud access is off below.
        </p>
        <div className="col">
          {(['main', 'fast', 'vision'] as const).map((role) => (
            <Field
              key={role}
              label={role === 'main' ? 'Main / coding' : role === 'fast' ? 'Fast (optional)' : 'Vision (optional)'}
            >
              <select
                value={roleDraft[role] ?? ''}
                onChange={(event) => setRoleDraft({ ...roleDraft, [role]: event.target.value })}
              >
                <option value="">Not configured</option>
                {options.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
          ))}
          <div className="row wrap">
            <button className="primary" onClick={() => void attempt(saveRoles)}>
              Save roles
            </button>
            <span className="hint">A single model may serve every role. Add and test a provider above if the list is empty.</span>
          </div>
        </div>
      </div>

      <VoiceSettings />
      <McpSettings />
      <div className="card">
        <div className="card-title">Screen control</div>
        <div className="col">
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              disabled={!state.settings?.computerControlSupported}
              checked={state.settings?.computerControl ?? false}
              onChange={(event) => void attempt(() => updateSettings({ computerControl: event.target.checked }))}
            />
            <span>Let Eva see your screen, click and type</span>
          </label>
          <div className="hint">
            {state.settings?.computerControlSupported
              ? 'Ask by typing or by voice, for example “open my calendar”. Eva asks once per task before it starts, and again before anything it judges to send, pay or delete. Screenshots go to your model provider and are not masked, so close private windows first. Press Stop to take back control. Works with the built-in agent (with a model that reads images) and Claude Code.'
              : 'Available on Linux with Python 3 for now.'}
          </div>
        </div>
      </div>
      <div className="card">
        <div className="card-title">Autonomy and privacy</div>
        <div className="col">
          <Field label="Autonomy preset" hint="Full access allows tools, filesystem access, commands and connected services without approval, using your operating-system account permissions.">
            <select
              value={state.settings?.autonomy ?? 'balanced'}
              onChange={(event) =>
                void attempt(() => updateSettings({ autonomy: event.target.value as AutonomyPreset }))
              }
            >
              <option value="readonly">Read-only — no changes</option>
              <option value="strict">Strict — approve every change</option>
              <option value="balanced">Balanced — approve high-impact actions</option>
              <option value="trusted">Trusted — fewer prompts (force-push still asks)</option>
              <option value="full-access">Full access — all tools, no approval prompts</option>
            </select>
          </Field>

          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={state.settings?.allowCloud ?? true}
              onChange={(event) => void attempt(() => updateSettings({ allowCloud: event.target.checked }))}
            />
            <span>Allow cloud model providers</span>
          </label>

          <Field
            label="Eva API endpoint"
            hint="Point this at your own self-hosted backend. Account and GitHub features use it; coding never does."
          >
            <div className="row">
              <input value={apiUrl} onChange={(event) => setApiUrl(event.target.value)} spellCheck={false} />
              <button
                onClick={() => void attempt(() => updateSettings({ apiBaseUrl: apiUrl.trim() }))}
                disabled={!apiUrl.trim() || apiUrl.trim() === state.settings?.apiBaseUrl}
              >
                Save
              </button>
            </div>
          </Field>

          <div className="hint">
            Local data lives in <code className="inline">{state.runtime?.dataDir ?? '~/.local/share/eva-desktop'}</code>.
            Source code, conversations and AI keys are never sent to the Eva API. Provider requests go directly from
            this machine to the provider you configured.
          </div>
        </div>
      </div>
    </div>
  );
}
