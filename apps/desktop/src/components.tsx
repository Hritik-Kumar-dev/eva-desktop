import React, { useEffect, useMemo, useState } from 'react';
import type { ApprovalView } from '@eva/shared';
import type { ActivityItem } from './store.js';
import { Icon, type IconName } from './components/Icon.js';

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

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: React.ReactNode;
}): JSX.Element {
  return (
    <header className="page-head">
      <div className="page-head-copy">
        {eyebrow ? <div className="eyebrow">{eyebrow}</div> : null}
        <h2 className="page-title">{title}</h2>
        {description ? <p className="page-sub">{description}</p> : null}
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </header>
  );
}

export function Empty({
  title,
  body,
  icon = 'spark',
  action,
}: {
  title: string;
  body?: string;
  icon?: IconName;
  action?: React.ReactNode;
}): JSX.Element {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={20} />
      </span>
      <h3>{title}</h3>
      {body ? <p>{body}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Markdown and code                                                          */
/* -------------------------------------------------------------------------- */

const KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of',
  'private', 'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
  'def', 'elif', 'except', 'lambda', 'not', 'or', 'and', 'pass', 'raise', 'None', 'True', 'False',
  'fn', 'mut', 'pub', 'struct', 'enum', 'impl', 'use', 'match', 'mod', 'crate', 'where',
]);

const HASH_COMMENT_LANGUAGES = new Set(['sh', 'bash', 'shell', 'py', 'python', 'yaml', 'yml', 'toml', 'ruby', 'rb']);

function classifyToken(token: string, language: string): string {
  if (token.startsWith('//') || token.startsWith('/*')) return 'tok-comment';
  if (token.startsWith('#') && HASH_COMMENT_LANGUAGES.has(language)) return 'tok-comment';
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) return 'tok-string';
  if (/^\d/.test(token)) return 'tok-number';
  if (KEYWORDS.has(token)) return 'tok-keyword';
  return '';
}

function highlightCode(code: string, language: string): React.ReactNode {
  const lang = language.toLowerCase();
  if (lang === 'diff' || /^diff --git /m.test(code)) {
    return code.split('\n').map((line, index) => (
      <span
        key={index}
        className={`code-line ${line.startsWith('+') ? 'line-add' : line.startsWith('-') ? 'line-del' : line.startsWith('@@') ? 'line-hunk' : ''}`}
      >
        {line || ' '}
        {'\n'}
      </span>
    ));
  }

  const pattern =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/g;
  const parts = code.split(pattern);
  return parts.map((part, index) => {
    if (!part) return null;
    const tone = classifyToken(part, lang);
    return tone ? <span key={index} className={tone}>{part}</span> : <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
  return Promise.resolve();
}

export function CodeBlock({ code, language }: { code: string; language?: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const label = language?.trim() || 'text';

  const copy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  };

  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{label}</span>
        <button className="code-copy" onClick={copy} title="Copy code" aria-label="Copy code">
          <Icon name={copied ? 'check' : 'copy'} size={13} />
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre>
        <code>{highlightCode(code.replace(/\n$/, ''), label)}</code>
      </pre>
    </div>
  );
}

function InlineText({ text }: { text: string }): JSX.Element {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.startsWith('`') && token.endsWith('`')) {
          return <code key={index} className="inline-code">{token.slice(1, -1)}</code>;
        }
        if (token.startsWith('**') && token.endsWith('**')) {
          return <strong key={index}>{token.slice(2, -2)}</strong>;
        }
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
        if (link) {
          return (
            <a key={index} href={link[2]} target="_blank" rel="noreferrer">
              {link[1]}
            </a>
          );
        }
        return <React.Fragment key={index}>{token}</React.Fragment>;
      })}
    </>
  );
}

function TextBlocks({ text }: { text: string }): JSX.Element {
  const lines = text.split('\n');
  const blocks: React.ReactNode[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(
      <p key={`p-${blocks.length}`}>
        <InlineText text={paragraph.join('\n')} />
      </p>
    );
    paragraph = [];
  };

  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item, index) => <li key={index}><InlineText text={item} /></li>);
    blocks.push(
      list.ordered
        ? <ol key={`list-${blocks.length}`}>{items}</ol>
        : <ul key={`list-${blocks.length}`}>{items}</ul>
    );
    list = null;
  };

  for (const line of lines) {
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    const unordered = /^[-*]\s+(.+)$/.exec(line);
    const ordered = /^\d+\.\s+(.+)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);

    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]!.length;
      const Tag = (level === 1 ? 'h2' : level === 2 ? 'h3' : 'h4') as 'h2' | 'h3' | 'h4';
      blocks.push(<Tag key={`h-${blocks.length}`}><InlineText text={heading[2]!} /></Tag>);
      continue;
    }
    if (unordered || ordered) {
      flushParagraph();
      const isOrdered = Boolean(ordered);
      if (!list || list.ordered !== isOrdered) {
        flushList();
        list = { ordered: isOrdered, items: [] };
      }
      list.items.push((unordered ?? ordered)![1]!);
      continue;
    }
    if (quote) {
      flushParagraph();
      flushList();
      blocks.push(
        <blockquote key={`q-${blocks.length}`}>
          <InlineText text={quote[1]!} />
        </blockquote>
      );
      continue;
    }
    if (/^\s*---\s*$/.test(line)) {
      flushParagraph();
      flushList();
      blocks.push(<hr key={`hr-${blocks.length}`} />);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  return <>{blocks}</>;
}

/** Lightweight, dependency-free markdown renderer with fence-aware code blocks. */
export function RichText({ text }: { text: string }): JSX.Element {
  const parts = useMemo(() => text.split(/```/), [text]);
  return (
    <div className="rich-text">
      {parts.map((part, index) => {
        if (index % 2 === 1) {
          const newline = part.indexOf('\n');
          const language = newline === -1 ? '' : part.slice(0, newline).trim();
          const code = newline === -1 ? part : part.slice(newline + 1);
          return <CodeBlock key={index} code={code} language={language} />;
        }
        return part ? <TextBlocks key={index} text={part} /> : null;
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Agent activity                                                             */
/* -------------------------------------------------------------------------- */

function toolIcon(item: ActivityItem): IconName {
  const name = item.name.toLowerCase();
  if (name.includes('git') || name.includes('branch') || name.includes('commit')) return 'git-branch';
  if (name.includes('github') || name.includes('pull')) return 'git-pull-request';
  if (name.includes('command') || name.includes('exec') || name.includes('terminal')) return 'terminal';
  if (name.includes('write') || name.includes('patch') || name.includes('edit')) return 'edit';
  if (name.includes('read') || name.includes('file') || name.includes('search')) return 'file-text';
  return item.category === 'read' ? 'file-text' : item.category === 'workspace_write' ? 'edit' : 'plug';
}

const STATUS_LABEL: Record<ActivityItem['status'], string> = {
  running: 'Running',
  ok: 'Done',
  failed: 'Failed',
};

export function AgentActivity({
  items,
  status,
  progress,
  summary,
}: {
  items: ActivityItem[];
  status: 'idle' | 'running' | 'waiting' | 'completed' | 'unverified' | 'failed' | 'cancelled';
  progress?: string;
  summary?: string;
}): JSX.Element | null {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const running = items.filter((item) => item.status === 'running').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  const visible = status !== 'idle' || items.length > 0;

  useEffect(() => {
    if (status === 'running' || status === 'waiting') setOpen(true);
  }, [status]);

  if (!visible) return null;

  const label =
    status === 'waiting'
      ? 'Waiting for approval'
      : status === 'running'
        ? progress || (running > 0 ? 'Running tools' : 'Planning the next step')
        : status === 'failed'
          ? 'Task failed'
          : status === 'cancelled'
            ? 'Task cancelled'
            : status === 'unverified'
              ? 'Verification incomplete'
              : status === 'completed'
              ? 'Work complete'
              : 'Activity';

  const meta =
    status === 'completed'
      ? `${items.length} step${items.length === 1 ? '' : 's'}`
      : status === 'running' || status === 'waiting'
        ? `${items.length} step${items.length === 1 ? '' : 's'}`
        : failed > 0
          ? `${failed} failed`
          : `${items.length} step${items.length === 1 ? '' : 's'}`;

  return (
    <section className={`execution status-${status}`}>
      <button className="execution-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className={`execution-pulse ${status}`} />
        <span className="execution-title">Agent activity</span>
        <span className="execution-state">{label}</span>
        <span className="spacer" />
        <span className="execution-meta">{meta}</span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
      </button>
      {open ? (
        <div className="execution-body">
          {summary && (status === 'failed' || status === 'unverified') ? <p className="composer-notice danger-text" role="alert">{summary}</p> : null}
          {items.length === 0 && (status === 'running' || status === 'waiting') ? (
            <div className="execution-planning">
              <span className="spinner small" />
              <span>Reading the workspace and planning…</span>
            </div>
          ) : (
            items.map((item) => {
              const isOpen = expanded.has(item.callId);
              return (
                <div key={item.callId} className={`execution-step ${item.status}`}>
                  <div className="execution-step-line">
                    <span className="execution-icon">
                      {item.status === 'running' ? <span className="spinner small" /> : <Icon name={toolIcon(item)} size={14} />}
                    </span>
                    <span className="execution-name">{item.name.replace(/_/g, ' ')}</span>
                    <span className="execution-detail truncate" title={item.detail}>
                      {item.detail || item.category.replace(/_/g, ' ')}
                    </span>
                    <span className={`execution-status ${item.status}`}>
                      {item.durationMs !== undefined ? `${(item.durationMs / 1000).toFixed(1)}s` : STATUS_LABEL[item.status]}
                    </span>
                    {item.output ? (
                      <button
                        className="icon-button execution-expand"
                        onClick={() => setExpanded((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.callId)) next.delete(item.callId);
                          else next.add(item.callId);
                          return next;
                        })}
                        title={isOpen ? 'Hide output' : 'Show output'}
                        aria-label={isOpen ? 'Hide tool output' : 'Show tool output'}
                      >
                        <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={13} />
                      </button>
                    ) : null}
                  </div>
                  {isOpen && item.output ? <pre className="execution-output">{item.output}</pre> : null}
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
}

/** Compact tool chips retained for compatibility with older screens. */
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
          {item.status === 'running' ? <span className="spinner small" /> : <Icon name={toolIcon(item)} size={12} />}
          {item.name.replace(/_/g, ' ')}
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
      <div className="approval-head">
        <span className="approval-icon"><Icon name="shield" size={16} /></span>
        <div className="grow">
          <div className="approval-title">Approval required</div>
          <div className="approval-sub">{approval.title}</div>
        </div>
        <Pill tone="warn">{approval.category.replace(/_/g, ' ')}</Pill>
      </div>
      <p className="approval-reason">{approval.reason}</p>
      <pre className="approval-preview">{approval.preview}</pre>
      {approval.paths.length > 0 ? (
        <div className="approval-paths">
          {approval.paths.map((path) => <span key={path} className="path-chip">{path}</span>)}
        </div>
      ) : null}
      <div className="approval-actions">
        <span className="hint">Applies only to this exact action.</span>
        <span className="spacer" />
        <button onClick={() => onRespond(approval.id, false)}>Reject</button>
        <button className="primary" onClick={() => onRespond(approval.id, true)}>Approve</button>
      </div>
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
