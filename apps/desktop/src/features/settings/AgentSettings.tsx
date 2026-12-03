import React, { useEffect, useState } from 'react';
import type { AgentInfo } from '@eva/shared';
import { useApp } from '../../store.js';
import { Pill } from '../../components.js';
import { Icon } from '../../components/Icon.js';

const CAPABILITY_LABELS: Record<string, string> = {
  streaming: 'live output',
  interactive: 'interactive',
  session_resume: 'resume',
  structured_events: 'events',
  permissions: 'approvals',
  file_operations: 'files',
  cancellation: 'cancel',
};

function AgentRow({ agent }: { agent: AgentInfo }): JSX.Element {
  const { state, configureAgent, updateSettings } = useApp();
  const [draft, setDraft] = useState(agent.executable ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = (state.settings?.agentId ?? 'native') === agent.id;
  const external = agent.kind === 'external';

  useEffect(() => { setDraft(agent.executable ?? ''); }, [agent.executable]);

  const save = async (executable: string | null) => {
    setBusy(true);
    setError('');
    try {
      await configureAgent(agent.id, executable);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const statusTone =
    agent.status === 'ready' ? 'ok' : agent.status === 'unavailable' ? 'default' : agent.status === 'unauthenticated' ? 'warn' : 'bad';
  const statusText =
    agent.status === 'ready'
      ? agent.session?.active
        ? 'running'
        : 'ready'
      : agent.status === 'unavailable'
        ? 'not installed'
        : agent.status;
  const authText =
    agent.authenticated === true
      ? 'login detected'
      : agent.authenticated === false
        ? 'sign-in needed'
        : 'login not detected';

  return (
    <div className="agent-row">
      <div className="agent-row-head">
        <div className="agent-row-icon"><Icon name="agent" size={15} /></div>
        <div className="grow stack">
          <div className="row wrap">
            <strong>{agent.name}</strong>
            <Pill tone={agent.kind === 'external' ? 'accent' : 'default'}>{external ? 'CLI' : 'native'}</Pill>
            <Pill tone={statusTone}>{statusText}</Pill>
            {external && agent.installed ? <Pill>{authText}</Pill> : null}
            {agent.version ? <span className="hint mono">{agent.version}</span> : null}
          </div>
          <div className="hint">{agent.description}</div>
          {agent.executable ? <div className="mono faint agent-path">{agent.executable}</div> : null}
          {agent.error && !agent.installed ? <div className="hint warn-text">{agent.error}</div> : null}
          <div className="row wrap agent-capabilities">
            {agent.capabilities.map((capability) => (
              <span key={capability} className="agent-capability">{CAPABILITY_LABELS[capability] ?? capability}</span>
            ))}
          </div>
        </div>
        <div className="agent-row-actions">
          {selected ? (
            <Pill tone="ok">default</Pill>
          ) : (
            <button
              onClick={() => void updateSettings({ agentId: agent.id })}
              disabled={agent.kind === 'external' && !agent.installed}
            >
              Set default
            </button>
          )}
        </div>
      </div>

      {external ? (
        <form
          className="agent-path-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft.trim() || null);
          }}
        >
          <label className="hint" htmlFor={`agent-path-${agent.id}`}>Executable path</label>
          <div className="row">
            <input
              id={`agent-path-${agent.id}`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="/absolute/path/to/agent"
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" disabled={busy || !draft.trim() || draft.trim() === (agent.executable ?? '')}>
              {busy ? 'Checking…' : 'Save'}
            </button>
            {agent.executable ? (
              <button type="button" onClick={() => { setDraft(''); void save(null); }} disabled={busy}>
                Auto-detect
              </button>
            ) : null}
          </div>
          <div className="hint">
            {agent.configHint} EVA launches the installed CLI directly; it does not copy or replace its credentials.
          </div>
          {error ? <div className="hint danger-text" role="alert">{error}</div> : null}
        </form>
      ) : null}
    </div>
  );
}

export function AgentSettings(): JSX.Element {
  const { state, refreshAgents } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void refreshAgents(false).catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, [refreshAgents]);

  const refresh = async () => {
    setBusy(true);
    setError('');
    try {
      await refreshAgents(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 6 }}>
        <div className="grow stack">
          <div className="card-title" style={{ margin: 0 }}>Coding agents</div>
          <div className="hint">
            Bring your own installed coding agents. EVA runs their real CLI in the active project, streams their output,
            and leaves authentication, model choice and permission policy to each agent. Each chat remembers its own
            agent; the default below applies to new chats.
          </div>
        </div>
        <button onClick={() => void refresh()} disabled={busy}>{busy ? 'Scanning…' : 'Refresh discovery'}</button>
      </div>
      {error ? <div className="hint danger-text" role="alert">{error}</div> : null}
      {state.agents.length === 0 ? (
        <div className="hint">No agents discovered yet. Refresh after installing a CLI.</div>
      ) : (
        <div className="col agent-list">
          {state.agents.map((agent) => <AgentRow key={agent.id} agent={agent} />)}
        </div>
      )}
      <div className="hint" style={{ marginTop: 10 }}>
        Discovered from PATH and common user-local install locations. Set an absolute executable path when a CLI lives
        outside PATH. Agent sessions are tied to the project they started in.
      </div>
    </div>
  );
}
