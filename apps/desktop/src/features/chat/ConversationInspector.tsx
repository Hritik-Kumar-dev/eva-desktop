import { useEffect, useState } from 'react';
import type { AgentSessionRecord } from '@eva/shared';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { copyText, relativeTime } from '../../components.js';
import { Icon } from '../../components/Icon.js';

const STATUS_LABELS: Record<AgentSessionRecord['status'], string> = {
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

interface ConversationInspectorProps {
  workspaceId: string;
  conversationId: string;
  onClose: () => void;
}

export function ConversationInspector({
  workspaceId,
  conversationId,
  onClose,
}: ConversationInspectorProps): JSX.Element {
  const { state } = useApp();
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  const conversation = state.conversations.find((item) => item.id === conversationId);
  const conversationAgentId = conversation?.agentId ?? state.agentId ?? 'native';
  const conversationAgent = state.agents.find((agent) => agent.id === conversationAgentId);
  const conversationAgentName =
    conversationAgent?.name ?? (conversationAgentId === 'native' ? 'EVA Native' : conversationAgentId);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    rpc('agent.sessions', { workspaceId })
      .then((result: { sessions: AgentSessionRecord[] }) => {
        if (cancelled) return;
        setSessions(result.sessions.filter((session) => session.conversationId === conversationId));
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, conversationId, refreshKey, state.runStatus]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const agentName = (agentId: string): string => {
    const agent = state.agents.find((item) => item.id === agentId);
    return agent?.name ?? (agentId === 'native' ? 'EVA Native' : agentId);
  };

  const copyResumeId = async (id: string) => {
    try {
      await copyText(id);
      setCopied(id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <div className="inspector-backdrop" role="presentation" onMouseDown={onClose}>
      <aside
        className="conversation-inspector"
        role="dialog"
        aria-modal="true"
        aria-label="Conversation inspector"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="inspector-head">
          <div className="inspector-heading">
            <span className="inspector-eyebrow">Conversation inspector</span>
            <h2 title={conversation?.title}>{conversation?.title || 'Untitled chat'}</h2>
          </div>
          <button className="icon-button inspector-close" onClick={onClose} aria-label="Close inspector" title="Close inspector">
            <Icon name="close" size={14} />
          </button>
        </header>

        <div className="inspector-summary">
          <div className="inspector-summary-item">
            <span>Agent</span>
            <strong>{conversationAgentName}</strong>
          </div>
          <div className="inspector-summary-item">
            <span>Persisted sessions</span>
            <strong>{loading ? '…' : sessions.length}</strong>
          </div>
        </div>

        <div className="inspector-section-head">
          <span>Agent session history</span>
          <button
            className="inspector-refresh"
            onClick={() => setRefreshKey((value) => value + 1)}
            disabled={loading}
            title="Refresh session status"
          >
            <Icon name="refresh" size={12} />
            Refresh
          </button>
        </div>

        <div className="inspector-body">
          {error ? (
            <div className="inspector-error" role="alert">
              <Icon name="alert" size={13} />
              <span>{error}</span>
            </div>
          ) : null}

          {loading && sessions.length === 0 ? (
            <div className="inspector-loading"><span className="spinner small" /> Loading sessions…</div>
          ) : null}

          {!loading && !error && sessions.length === 0 ? (
            <div className="inspector-empty">
              <Icon name="history" size={18} />
              <strong>No external agent sessions</strong>
              <p>
                Sessions appear after this chat runs an installed coding-agent CLI. Native EVA turns do not create CLI
                sessions.
              </p>
            </div>
          ) : null}

          <div className="inspector-sessions">
            {sessions.map((session) => (
              <article className="inspector-session" key={session.id}>
                <div className="inspector-session-head">
                  <span className={`inspector-status is-${session.status}`}>{STATUS_LABELS[session.status]}</span>
                  <strong>{agentName(session.agentId)}</strong>
                  <span className="inspector-session-age" title={new Date(session.updatedAt).toLocaleString()}>
                    {relativeTime(session.updatedAt)}
                  </span>
                </div>

                <div className="inspector-field">
                  <span className="inspector-field-label">Resume ID</span>
                  {session.externalSessionId ? (
                    <div className="inspector-resume">
                      <code title={session.externalSessionId}>{session.externalSessionId}</code>
                      <button
                        className="inspector-copy"
                        onClick={() => void copyResumeId(session.externalSessionId!)}
                        title="Copy resume ID"
                        aria-label={`Copy resume ID for ${agentName(session.agentId)}`}
                      >
                        <Icon name={copied === session.externalSessionId ? 'check' : 'copy'} size={11} />
                        {copied === session.externalSessionId ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  ) : (
                    <span className="inspector-missing">Not captured for this session</span>
                  )}
                </div>

                <div className="inspector-field">
                  <span className="inspector-field-label">Working directory</span>
                  <code className="inspector-path" title={session.workingDir}>{session.workingDir}</code>
                </div>

                <div className="inspector-field">
                  <span className="inspector-field-label">Session record</span>
                  <code className="inspector-record" title={session.id}>{session.id}</code>
                </div>

                <div className="inspector-field inspector-field-inline">
                  <span className="inspector-field-label">Started</span>
                  <span>{new Date(session.createdAt).toLocaleString()}</span>
                </div>
              </article>
            ))}
          </div>
        </div>
      </aside>
    </div>
  );
}
