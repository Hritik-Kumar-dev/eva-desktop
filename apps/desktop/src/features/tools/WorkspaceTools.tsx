import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { DiffViewer } from '../workbench/DiffViewer.js';
import { BrowserView } from './BrowserView.js';
const TerminalView = lazy(() => import('./TerminalView.js').then((module) => ({ default: module.TerminalView })));
import type { GitEntryKind } from '../workbench/types.js';

type Tab = 'changes' | 'browser' | 'terminal';
export function WorkspaceTools({ workspaceId, initial = 'changes', onClose }: { workspaceId: string; initial?: Tab; onClose?: () => void }): JSX.Element {
  const [tab, setTab] = useState<Tab>(initial);
  return <aside className="workspace-tools" aria-label="Workspace tools">
    <div className="workspace-tool-tabs">
      {(['changes', 'browser', 'terminal'] as const).map((value) => <button key={value} className={tab === value ? 'active' : ''} onClick={() => setTab(value)}>{value === 'changes' ? 'Live changes' : value === 'browser' ? 'Browser' : 'Terminal'}</button>)}
      <span className="spacer" />{onClose ? <button onClick={onClose} aria-label="Close workspace tools">×</button> : null}
    </div>
    {tab === 'changes' ? <LiveChanges workspaceId={workspaceId} /> : null}
    {tab === 'browser' ? <BrowserView key={workspaceId} workspaceId={workspaceId} /> : null}
    {tab === 'terminal' ? <Suspense fallback={<div className="tools-empty">Opening terminal…</div>}><TerminalView key={workspaceId} workspaceId={workspaceId} /></Suspense> : null}
  </aside>;
}

function LiveChanges({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { state } = useApp();
  const [files, setFiles] = useState<Array<{ path: string; kind: GitEntryKind; staged: boolean; unstaged: boolean }>>([]);
  const [selected, setSelected] = useState('');
  const chosen = useRef(selected); chosen.current = selected;
  const [diff, setDiff] = useState<{ diff: string; binary: boolean; path: string }>();
  const [error, setError] = useState('');
  const latest = new Map(state.fileChanges.map((change) => [change.path, change]));
  const current = latest.get(selected);
  useEffect(() => {
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const status = await rpc('git.status', { workspaceId });
        if (cancelled) return;
        setFiles(status.entries);
        const file = status.entries.find((file: { path: string }) => file.path === chosen.current) ?? status.entries[0];
        if (file) {
          if (!chosen.current) { chosen.current = file.path; setSelected(file.path); }
          const result = await rpc('git.diff', { workspaceId, path: chosen.current, staged: file.staged && !file.unstaged });
          if (!cancelled && result.path === chosen.current) setDiff(result);
        } else setDiff(undefined);
        setError('');
      } catch (e) { if (!cancelled) setError(String(e)); }
      if (!cancelled) timer = setTimeout(() => void update(), 1500);
    };
    void update(); return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId, selected]);
  const paths = [...new Set([...files.map((file) => file.path), ...latest.keys()])];
  useEffect(() => { if (!selected && paths.length) setSelected(paths[0]!); }, [selected, paths.join('\0')]);
  const entry = files.find((file) => file.path === selected);
  const live = diff?.path === selected ? diff : undefined;
  return <div className="live-changes">
    <div className="tools-toolbar"><select aria-label="Changed file" value={selected} onChange={(e) => setSelected(e.target.value)}>
      {!paths.length ? <option value="">No changes yet</option> : null}
      {paths.map((file) => <option key={file} value={file}>{file}</option>)}
    </select></div>
    {selected ? <DiffViewer path={selected} diffPath={selected} staged={Boolean(entry?.staged && !entry.unstaged)} kind={entry?.kind ?? 'M'}
      diff={live?.diff ?? current?.diff ?? ''} binary={live?.binary ?? false} loading={false} error={current ? '' : error}
      mode="inline" onModeChange={() => {}} lockMode allowHunks={false} subtitle={live ? 'Live working tree · includes existing changes' : 'Latest agent edit'} />
      : <div className="tools-empty">Edits appear here as EVA or your terminal changes files.</div>}
  </div>;
}
