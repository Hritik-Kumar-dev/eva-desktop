import React, { useMemo } from 'react';
import type { ApprovalView } from '@eva/shared';
import type { ActivityItem } from './store.js';

export function StatusDot({ status }: { status: 'ok' | 'bad' | 'busy' | 'idle' }): JSX.Element {
  return <span className={`dot ${status === 'idle' ? '' : status}`} />;
}

export function Pill({
  tone = 'default',
  children,
}: {
  tone?: 'default' | 'accent' | 'ok' | 'warn' | 'bad';
  children: React.ReactNode;
}): JSX.Element {
  return <span className={`pill ${tone === 'default' ? '' : tone}`}>{children}</span>;
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

/** Lightweight renderer: fenced code blocks, inline code, paragraphs. */
export function RichText({ text }: { text: string }): JSX.Element {
  const parts = useMemo(() => text.split(/```/), [text]);
  return (
    <>
      {parts.map((part, index) => {
        if (index % 2 === 1) {
          const newline = part.indexOf('\n');
          const language = newline === -1 ? '' : part.slice(0, newline).trim();
          const code = newline === -1 ? part : part.slice(newline + 1);
          return (
            <pre key={index} data-language={language}>
              <code>{code.replace(/\n$/, '')}</code>
            </pre>
          );
        }
        return <span key={index}>{part}</span>;
      })}
    </>
  );
}

export function ActivityChips({ items }: { items: ActivityItem[] }): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <div className="activity">
      {items.map((item) => (
        <span
          key={item.callId}
          className={`chip ${item.status === 'ok' ? 'ok' : item.status === 'failed' ? 'failed' : ''}`}
          title={item.detail ?? item.category}
        >
          {item.status === 'running' ? <span className="spinner" /> : null}
          {item.name}
        </span>
      ))}
    </div>
  );
}

export function ApprovalCard({
  approval,
  onRespond,
}: {
  approval: ApprovalView;
  onRespond: (id: string, granted: boolean) => void;
}): JSX.Element {
  return (
    <div className="approval">
      <h4>
        Approval required · {approval.title}{' '}
        <span className="pill warn">{approval.category.replace('_', ' ')}</span>
      </h4>
      <div className="muted" style={{ fontSize: 12 }}>{approval.reason}</div>
      <pre>{approval.preview}</pre>
      {approval.paths.length > 0 ? (
        <div className="hint mono">paths: {approval.paths.join(', ')}</div>
      ) : null}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="primary" onClick={() => onRespond(approval.id, true)}>
          Approve
        </button>
        <button className="danger" onClick={() => onRespond(approval.id, false)}>
          Reject
        </button>
        <span className="hint">This decision applies only to this exact action.</span>
      </div>
    </div>
  );
}

export function Empty({ title, body }: { title: string; body?: string }): JSX.Element {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {body ? <div>{body}</div> : null}
    </div>
  );
}

export function relativeTime(timestamp: number): string {
  const delta = Date.now() - timestamp;
  if (delta < 60_000) return 'just now';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  return `${Math.floor(delta / 86_400_000)}d ago`;
}
