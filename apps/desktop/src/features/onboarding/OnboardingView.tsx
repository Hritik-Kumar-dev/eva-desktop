import React, { useState } from 'react';
import { useApp } from '../../store.js';
import { Field } from '../../components.js';
import { BrandMark, Icon } from '../../components/Icon.js';
import { ProviderForm } from '../settings/ProviderForm.js';
import { selectableChatModels } from '../../models.js';

export function OnboardingView(): JSX.Element {
  const { state, addWorkspace, setRoles, updateSettings, testProvider, startQuickChat, setNav } = useApp();
  const [selectedModel, setSelectedModel] = useState(() => state.settings?.roles.main
    ? `${state.settings.roles.main.providerId}::${state.settings.roles.main.model}` : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const models = state.providers.flatMap((provider) => selectableChatModels(provider.models).map((model) => ({
    value: `${provider.id}::${model}`, label: `${provider.label} · ${model}`, providerId: provider.id, model,
  })));
  const selected = models.find((model) => model.value === selectedModel) ?? (models.length === 1 ? models[0] : undefined);
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);

  const cli = state.agents.find((agent) => agent.kind === 'external' && agent.installed);

  const useCli = async () => {
    if (!cli) return;
    setBusy(true);
    try {
      if (!state.activeWorkspaceId) await startQuickChat();
      await updateSettings({ agentId: cli.id, onboardingComplete: true });
      setNav('chat');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const finish = async (later = false) => {
    setBusy(true);
    setError('');
    try {
      if (!later) {
        if (!selected) throw new Error('Choose a coding model first.');
        const result = await testProvider(selected.providerId, selected.model);
        if (!result.ok) throw new Error(result.message);
        await setRoles({ ...state.settings?.roles, main: { providerId: selected.providerId, model: selected.model } });
      }
      if (!state.activeWorkspaceId) await startQuickChat();
      await updateSettings({ onboardingComplete: true });
      setNav(later ? 'settings' : 'chat');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  return (
    <div className="onboarding">
      <div className="onboarding-card setup-card">
        <div className="setup-heading"><BrandMark /><span className="brand-name">Eva</span></div>
        <h1 className="page-title">Connect a model. Start working.</h1>
        <p className="muted">Use a local model or your own API key. GitHub is optional and can be connected in Settings.</p>
        {cli ? (
          <div className="setup-project">
            <div><strong>{cli.name} is installed</strong><div className="hint">Use it with the login you already have. No API key needed.</div></div>
            <button className="primary" onClick={() => void useCli()} disabled={busy}>Use {cli.name}</button>
          </div>
        ) : null}
        <ProviderForm compact onSaved={(providerId, model) => { if (model) setSelectedModel(`${providerId}::${model}`); }} />
        {models.length > 0 ? <Field label="Coding model">
          <select value={selected?.value ?? ''} onChange={(event) => setSelectedModel(event.target.value)} disabled={busy}>
            <option value="">Choose a model</option>
            {models.map((model) => <option key={model.value} value={model.value}>{model.label}</option>)}
          </select>
        </Field> : null}
        <div className="setup-project">
          <div><strong>{workspace?.name ?? 'Project folder'}</strong><div className="hint">{workspace?.root ?? 'Optional. You can open a project later.'}</div></div>
          <button onClick={() => void addWorkspace()} disabled={busy}><Icon name="folder" size={14} />{workspace ? 'Change' : 'Open folder'}</button>
        </div>
        {error ? <div className="hint danger-text" role="alert">{error}</div> : null}
        <div className="setup-actions">
          <button className="ghost" onClick={() => void finish(true)} disabled={busy}>Set up later</button>
          <button className="primary" onClick={() => void finish()} disabled={!selected || busy}>{busy ? 'Checking connection…' : 'Start chatting'}</button>
        </div>
      </div>
    </div>
  );
}
