import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { DiffViewer } from '../workbench/DiffViewer.js';
import { FileIcon } from '../workbench/FileIcon.js';
import { baseName, fileStatFor, type GitEntryKind, type GitStatus } from '../workbench/types.js';
import { Icon } from '../../components/Icon.js';
import { BrowserView } from './BrowserView.js';
const TerminalView = lazy(() => import('./TerminalView.js').then((module) => ({ default: module.TerminalView })));

type Tab = 'changes' | 'browser' | 'terminal';

const TABS: Array<{ id: Tab; label: string; icon: 'diff' | 'search' | 'terminal' }> = [
  { id: 'changes', label: 'Changes', icon: 'diff' },
  { id: 'browser', label: 'Browser', icon: 'search' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
];

export function WorkspaceTools({ workspaceId, initial = 'changes', width, onClose }: {
  workspaceId: string;
  initial?: Tab;
  width?: number;
  onClose?: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<Tab>(initial);
  return <aside className="workspace-tools" style={width ? { width } : undefined} aria-label="Workspace tools">
    <div className="workspace-tool-tabs" role="tablist" aria-label="Workspace tool">
      {TABS.map(({ id, label, icon }) => (
        <button
          key={id}
          role="tab"
          aria-selected={tab === id}
          className={tab === id ? 'active' : ''}
          onClick={() => setTab(id)}
        >
          <Icon name={icon} size={12} />
          {label}
        </button>
      ))}
      <span className="spacer" />
      {onClose ? (
        <button className="icon-button tools-close" onClick={onClose} aria-label="Close workspace tools" title="Close panel">
          <Icon name="close" size={13} />
        </button>
      ) : null}
    </div>
    {tab === 'changes' ? <LiveChanges workspaceId={workspaceId} /> : null}
    {tab === 'browser' ? <BrowserView key={workspaceId} workspaceId={workspaceId} /> : null}
    {tab === 'terminal' ? <Suspense fallback={<div className="tools-empty">Opening terminal…</div>}><TerminalView key={workspaceId} workspaceId={workspaceId} /></Suspense> : null}
  </aside>;
}

type LiveFile = { path: string; kind: GitEntryKind; staged: boolean; unstaged: boolean };
type FetchedDiff = { diff: string; binary: boolean; path: string };

function LiveChanges({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { state, acceptFileChange, rejectFileChange, openFile, setNav } = useApp();
  const [files, setFiles] = useState<LiveFile[]>([]);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [diffs, setDiffs] = useState<Record<string, FetchedDiff>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [fetching, setFetching] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');

  const latest = new Map(state.fileChanges.map((change) => [change.path, change]));
  const latestRef = useRef(latest); latestRef.current = latest;
  const filesRef = useRef(files); filesRef.current = files;
  const expandedRef = useRef(expanded); expandedRef.current = expanded;
  const signatureRef = useRef('');

  const loadDiff = useCallback(async (file: string) => {
    const entry = filesRef.current.find((item) => item.path === file);
    if (!entry && !latestRef.current.has(file)) return;
    setFetching((prev) => new Set(prev).add(file));
    setErrors((prev) => {
      if (!prev[file]) return prev;
      const next = { ...prev };
      delete next[file];
      return next;
    });
    try {
      const result = await rpc('git.diff', {
        workspaceId,
        path: file,
        staged: Boolean(entry?.staged && !entry.unstaged),
      }) as FetchedDiff;
      setDiffs((prev) => ({ ...prev, [file]: result }));
    } catch (reason) {
      setErrors((prev) => ({ ...prev, [file]: reason instanceof Error ? reason.message : String(reason) }));
    } finally {
      setFetching((prev) => {
        const next = new Set(prev);
        next.delete(file);
        return next;
      });
    }
  }, [workspaceId]);

  // Poll the working tree, and refresh the diffs that are currently open when
  // anything in the repository changes. Closed files keep their cached diff so
  // reopening one is instant.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const next = await rpc('git.status', { workspaceId }) as GitStatus;
        if (cancelled) return;
        filesRef.current = next.entries;
        setStatus(next);
        setFiles(next.entries);
        const signature = `${JSON.stringify(next.entries)}:${JSON.stringify(next.stats ?? {})}`;
        if (signature !== signatureRef.current) {
          signatureRef.current = signature;
          for (const file of expandedRef.current) void loadDiff(file);
        }
        setError('');
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      }
      if (!cancelled) timer = setTimeout(() => void update(), 1800);
    };
    void update();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId, loadDiff]);

  const paths = [...new Set([...files.map((file) => file.path), ...latest.keys()])];

  const toggle = (file: string) => {
    const open = !expandedRef.current.has(file);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(file);
      else next.delete(file);
      return next;
    });
    expandedRef.current = open
      ? new Set([...expandedRef.current, file])
      : new Set([...expandedRef.current].filter((item) => item !== file));
    if (open) void loadDiff(file);
  };

  const allOpen = paths.length > 0 && paths.every((file) => expanded.has(file));
  const toggleAll = () => {
    if (allOpen) {
      setExpanded(new Set());
      expandedRef.current = new Set();
      return;
    }
    const next = new Set(paths);
    setExpanded(next);
    expandedRef.current = next;
    for (const file of paths) void loadDiff(file);
  };

  return <div className="live-changes">
    <div className="live-files-head">
      <Icon name="diff" size={12} />
      <span>Changed files</span>
      <span className="live-count">{paths.length}</span>
      <span className="spacer" />
      {paths.length > 1 ? (
        <button className="link-button" onClick={toggleAll}>{allOpen ? 'Collapse all' : 'Expand all'}</button>
      ) : null}
      {state.fileChanges.length > 0 ? (
        <button className="link-button" onClick={() => setNav('changes')}>Review edits</button>
      ) : null}
    </div>
    <div className="live-files-scroll">
      {paths.length === 0 ? (
        <div className="tools-empty">Edits appear here as EVA or your terminal changes files.</div>
      ) : paths.map((file) => {
        const entry = files.find((item) => item.path === file);
        const agent = latest.get(file);
        const staged = Boolean(entry?.staged && !entry.unstaged);
        const stat = entry ? fileStatFor(status, file, staged) : undefined;
        const isOpen = expanded.has(file);
        const fetched = diffs[file];
        const diffText = fetched?.diff ?? agent?.diff ?? '';
        return (
          <section key={file} className={`live-file-group ${isOpen ? 'open' : ''}`}>
            <button
              className={`live-file ${isOpen ? 'active' : ''}`}
              onClick={() => toggle(file)}
              aria-expanded={isOpen}
              title={`${isOpen ? 'Collapse' : 'Expand'} ${file}`}
            >
              <span className="live-caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
              <FileIcon name={baseName(file)} type="file" />
              <span className="live-file-path">{file}</span>
              {agent?.status === 'pending' ? <span className="live-badge">EVA</span> : null}
              {entry ? (
                <span className={`live-stage ${staged ? 'staged' : 'unstaged'}`}>{staged ? 'staged' : 'unstaged'}</span>
              ) : null}
              {stat ? (
                <span className="live-stat"><span className="add">+{stat.additions}</span><span className="del">−{stat.deletions}</span></span>
              ) : null}
            </button>
            {isOpen ? (
              <div className="live-file-diff">
                <DiffViewer
                  workspaceId={workspaceId}
                  path={file}
                  diffPath={file}
                  staged={staged}
                  kind={entry?.kind ?? 'M'}
                  diff={diffText}
                  binary={fetched?.binary ?? false}
                  loading={fetching.has(file) && !diffText}
                  error={errors[file] ?? ''}
                  mode="inline"
                  onModeChange={() => {}}
                  lockMode
                  allowHunks={false}
                  subtitle={agent ? 'Latest agent edit' : staged ? 'Staged · index vs HEAD' : 'Working tree vs index'}
                  onOpenFile={() => openFile(workspaceId, file)}
                  actions={agent?.status === 'pending' && !state.busy ? (
                    <div className="live-actions">
                      <button onClick={() => void rejectFileChange(agent.id)}>Reject</button>
                      <button className="primary" onClick={() => acceptFileChange(agent.id)}>Accept</button>
                    </div>
                  ) : undefined}
                />
              </div>
            ) : null}
          </section>
        );
      })}
      {error ? <div className="panel-error">{error}</div> : null}
    </div>
  </div>;
}
