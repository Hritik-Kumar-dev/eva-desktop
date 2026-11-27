import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Workspace } from '@eva/shared';
import { Icon } from '../../components/Icon.js';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { FileIcon } from '../workbench/FileIcon.js';
import { baseName, type FileEntry } from '../workbench/types.js';

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

const CHANGE_TONE: Record<'create' | 'update' | 'delete', string> = {
  create: 'ok',
  update: 'warn',
  delete: 'bad',
};

export function ChatProjectPanel({
  workspace,
  refreshToken,
  onClose,
}: {
  workspace: Workspace;
  refreshToken: number;
  onClose: () => void;
}): JSX.Element {
  const { state, openFile } = useApp();
  const [children, setChildren] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');

  const changedPaths = useMemo(
    () => new Map(state.fileChanges.map((change) => [change.path, change.operation])),
    [state.fileChanges]
  );

  const loadDir = useCallback(
    async (dir: string) => {
      setLoading((prev) => new Set(prev).add(dir));
      try {
        const result = (await rpc('file.list', { workspaceId: workspace.id, path: dir })) as {
          entries: FileEntry[];
        };
        setChildren((prev) => ({ ...prev, [dir]: result.entries ?? [] }));
        setError('');
      } catch (reason) {
        setError(errorMessage(reason));
      } finally {
        setLoading((prev) => {
          const next = new Set(prev);
          next.delete(dir);
          return next;
        });
      }
    },
    [workspace.id]
  );

  useEffect(() => {
    setChildren({});
    setExpanded(new Set());
    setError('');
    void loadDir('.');
  }, [loadDir]);

  useEffect(() => {
    if (refreshToken === 0) return;
    void loadDir('.');
    for (const dir of expanded) void loadDir(dir);
    // Refresh expanded directories when the agent writes a file. `expanded` is
    // intentionally read at trigger time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken, loadDir]);

  const toggle = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else {
        next.add(dir);
        if (!children[dir]) void loadDir(dir);
      }
      return next;
    });
  };

  const renderEntries = (dir: string, depth: number): React.ReactNode => {
    const entries = children[dir];
    if (!entries) {
      return loading.has(dir) ? (
        <div className="tree-note" style={{ paddingLeft: 12 + depth * 12 }}>
          <span className="spinner small" /> Loading…
        </div>
      ) : null;
    }
    return entries.map((entry) => {
      const isDir = entry.type === 'dir';
      const open = expanded.has(entry.path);
      const operation = changedPaths.get(entry.path);
      return (
        <React.Fragment key={entry.path}>
          <button
            className={`chat-tree-row ${operation ? 'changed' : ''} ${open ? 'open' : ''}`}
            style={{ paddingLeft: 7 + depth * 12 }}
            onClick={() => (isDir ? toggle(entry.path) : openFile(workspace.id, entry.path))}
            title={entry.path}
          >
            <span className={`tree-caret ${isDir ? '' : 'blank'}`}>
              {isDir ? <Icon name={open ? 'chevron-down' : 'chevron-right'} size={10} /> : null}
            </span>
            <FileIcon name={entry.name} type={entry.type} open={open} />
            <span className="chat-tree-name truncate">{entry.name}</span>
            {operation ? <span className={`tree-change-mark ${operation}`} title={`${operation}d by EVA`} /> : null}
            {isDir && loading.has(entry.path) ? <span className="spinner small" /> : null}
          </button>
          {isDir && open ? renderEntries(entry.path, depth + 1) : null}
        </React.Fragment>
      );
    });
  };

  return (
    <aside className="chat-project-panel" aria-label="Project files">
      <div className="chat-panel-head">
        <div className="chat-panel-title">
          <Icon name="files" size={13} />
          <span className="truncate">{workspace.name}</span>
        </div>
        <button className="icon-button" title="Refresh files" onClick={() => void loadDir('.')}>
          <Icon name="refresh" size={12} />
        </button>
        <button className="icon-button" title="Hide file panel" onClick={onClose}>
          <Icon name="chevron-left" size={13} />
        </button>
      </div>
      {error ? <div className="panel-error">{error}</div> : null}
      <div className="chat-project-tree">{renderEntries('.', 0)}</div>
      <div className="chat-panel-foot">
        <span className="dot ok" />
        <span className="truncate">{workspace.git.isRepository ? workspace.git.branch ?? 'detached' : 'no git'}</span>
        {state.fileChanges.length > 0 ? <span className="pill warn">{state.fileChanges.length} changed</span> : null}
      </div>
    </aside>
  );
}

export function ChatChangesPanel({
  workspaceId,
  onClose,
}: {
  workspaceId: string;
  onClose: () => void;
}): JSX.Element {
  const { state, acceptFileChange, rejectFileChange, openFile } = useApp();
  const changes = state.fileChanges;
  const [selectedId, setSelectedId] = useState<string | undefined>(changes[changes.length - 1]?.id);

  useEffect(() => {
    if (changes.length === 0) {
      setSelectedId(undefined);
      return;
    }
    if (!selectedId || !changes.some((change) => change.id === selectedId)) {
      setSelectedId(changes[changes.length - 1]!.id);
    }
  }, [changes, selectedId]);

  const current = changes.find((change) => change.id === selectedId) ?? changes[changes.length - 1];
  const absolute = current?.path.startsWith('/') ?? false;
  const diffLines = current?.diff ? current.diff.split('\n').slice(0, 180) : [];
  const changedFiles = changes.length;

  return (
    <aside className="chat-changes-panel" aria-label="Live agent changes">
      <div className="chat-panel-head">
        <div className="chat-panel-title">
          <span className={`execution-pulse ${state.busy ? 'running' : changedFiles ? 'completed' : ''}`} />
          <span>Live changes</span>
          {changedFiles > 0 ? <span className="pill">{changedFiles}</span> : null}
        </div>
        <button className="icon-button" title="Hide changes panel" onClick={onClose}>
          <Icon name="chevron-right" size={13} />
        </button>
      </div>

      {changes.length === 0 ? (
        <div className="chat-panel-empty">
          {state.busy ? <span className="spinner" /> : <Icon name="diff" size={20} />}
          <div className="sc-empty-title">{state.busy ? 'Watching for edits' : 'No changes yet'}</div>
          <p className="hint">
            {state.busy
              ? 'Files appear here as soon as EVA writes them.'
              : 'Ask EVA to change a file. Its diff, status, and accept/reject controls will appear here in real time.'}
          </p>
        </div>
      ) : (
        <>
          <div className="chat-change-list">
            {changes.map((change) => (
              <button
                key={change.id}
                className={`chat-change-item ${change.id === current?.id ? 'active' : ''}`}
                onClick={() => setSelectedId(change.id)}
                title={change.path}
              >
                <span className={`change-op ${change.operation}`}>{change.operation === 'create' ? 'A' : change.operation === 'delete' ? 'D' : 'M'}</span>
                <span className="chat-change-copy">
                  <span className="chat-change-name truncate">{baseName(change.path)}</span>
                  <span className="chat-change-path truncate">{change.path}</span>
                </span>
                <span className={`history-status ${change.status}`}>{change.status}</span>
              </button>
            ))}
          </div>

          {current ? (
            <div className="chat-change-detail">
              <div className="chat-change-detail-head">
                <span className={`pill ${CHANGE_TONE[current.operation]}`}>{current.operation}</span>
                <span className="truncate mono">{current.path}</span>
                {!absolute ? (
                  <button className="link-button" onClick={() => openFile(workspaceId, current.path)}>
                    Open
                  </button>
                ) : (
                  <span className="pill">outside project</span>
                )}
              </div>
              {diffLines.length > 0 ? (
                <div className="chat-diff-view" aria-label={`Diff for ${current.path}`}>
                  {diffLines.map((line, index) => {
                    const added = line.startsWith('+') && !line.startsWith('+++');
                    const removed = line.startsWith('-') && !line.startsWith('---');
                    const hunk = line.startsWith('@@');
                    return (
                      <div
                        key={`${index}-${line.slice(0, 12)}`}
                        className={`chat-diff-line ${added ? 'add' : removed ? 'del' : hunk ? 'hunk' : ''}`}
                      >
                        {line || ' '}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="chat-panel-empty compact">
                  <span className="hint">No textual diff was recorded for this change.</span>
                </div>
              )}
              <div className="chat-change-actions">
                <span className="hint grow">
                  {current.status === 'pending' ? 'Review before committing.' : `Marked ${current.status}.`}
                </span>
                <button
                  onClick={() => void rejectFileChange(current.id)}
                  disabled={current.status !== 'pending'}
                >
                  Reject
                </button>
                <button
                  className="primary"
                  onClick={() => acceptFileChange(current.id)}
                  disabled={current.status !== 'pending'}
                >
                  Accept
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
      <div className="chat-panel-foot">
        <span className={`dot ${state.busy ? 'busy' : 'ok'}`} />
        <span>{state.busy ? 'Agent working · live' : 'Idle · ready'}</span>
        <span className="spacer" />
        <span className="mono faint">{changedFiles} file{changedFiles === 1 ? '' : 's'}</span>
      </div>
    </aside>
  );
}

