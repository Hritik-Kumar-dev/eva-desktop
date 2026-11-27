import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { rpc } from '../../services/ipc.js';
import { Icon } from '../../components/Icon.js';
import { ExplorerPanel } from './ExplorerPanel.js';
import { SourceControlPanel } from './SourceControlPanel.js';
import { DiffViewer } from './DiffViewer.js';
import { EditorPane } from './EditorPane.js';
import type {
  DiffMode,
  DiffResponse,
  GitStatus,
  SelectedChange,
} from './types.js';

const MIN_WIDTH = 240;
const MAX_WIDTH = 480;
const STATUS_POLL_MS = 4000;

function readNumber(key: string, fallback: number): number {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function readBoolean(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

function readDiffMode(): DiffMode {
  try {
    return window.localStorage.getItem('eva.workbench.diffMode') === 'inline' ? 'inline' : 'split';
  } catch {
    return 'split';
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Persistence is a convenience; the workbench still works without it.
  }
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function Workbench({ mode }: { mode: 'explorer' | 'source-control' }): JSX.Element {
  const { state, setNav } = useApp();
  const workspaceId = state.activeWorkspaceId ?? null;
  const workspace =
    state.workspaces.find((item) => item.id === workspaceId) ??
    state.worktreeThreads.find((item) => item.id === workspaceId);

  const [width, setWidth] = useState(() =>
    Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, readNumber('eva.workbench.width', 268)))
  );
  const [collapsed, setCollapsed] = useState(() => readBoolean('eva.workbench.collapsed', false));
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedChange, setSelectedChange] = useState<SelectedChange | null>(null);
  const [diffMode, setDiffMode] = useState<DiffMode>(readDiffMode);
  const [editorDirty, setEditorDirty] = useState(false);
  const [treeToken, setTreeToken] = useState(0);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffToken, setDiffToken] = useState(0);

  const statusRef = useRef<GitStatus | null>(null);
  statusRef.current = status;
  const statusBusy = useRef(false);
  const statusQueued = useRef(false);

  useEffect(() => write('eva.workbench.width', String(width)), [width]);
  useEffect(() => write('eva.workbench.collapsed', collapsed ? '1' : '0'), [collapsed]);
  useEffect(() => write('eva.workbench.diffMode', diffMode), [diffMode]);

  const refreshStatus = useCallback(
    async (showSpinner = false) => {
      if (!workspaceId) {
        setStatus(null);
        setStatusError('');
        return;
      }
      if (statusBusy.current) {
        statusQueued.current = true;
        return;
      }
      statusBusy.current = true;
      if (showSpinner || !statusRef.current) setStatusLoading(true);
      try {
        const next = (await rpc('git.status', { workspaceId })) as GitStatus;
        setStatus(next);
        setStatusError('');
      } catch (reason) {
        setStatus(null);
        setStatusError(errorMessage(reason));
      } finally {
        statusBusy.current = false;
        setStatusLoading(false);
        if (statusQueued.current) {
          statusQueued.current = false;
          void refreshStatus();
        }
      }
    },
    [workspaceId]
  );

  const reloadDiff = useCallback(async () => {
    if (!workspaceId || !selectedChange) {
      setDiff(null);
      setDiffError('');
      setDiffLoading(false);
      return;
    }
    setDiffLoading(true);
    setDiffError('');
    try {
      const next = (await rpc('git.diff', {
        workspaceId,
        path: selectedChange.path,
        staged: selectedChange.staged,
      })) as DiffResponse;
      setDiff(next);
    } catch (reason) {
      setDiff(null);
      setDiffError(errorMessage(reason));
    } finally {
      setDiffLoading(false);
    }
  }, [workspaceId, selectedChange]);

  const refreshAll = useCallback(async () => {
    setTreeToken((value) => value + 1);
    await refreshStatus();
    await reloadDiff();
  }, [refreshStatus, reloadDiff]);

  useEffect(() => {
    if (!workspaceId) {
      setStatus(null);
      setStatusError('');
      return;
    }
    void refreshStatus();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshStatus();
    }, STATUS_POLL_MS);
    const onFocus = () => void refreshStatus();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [workspaceId, refreshStatus]);

  useEffect(() => {
    if (mode === 'source-control') void refreshStatus();
  }, [mode, refreshStatus]);

  const changeCount = useRef(state.fileChanges.length);
  useEffect(() => {
    if (state.fileChanges.length === changeCount.current) return;
    changeCount.current = state.fileChanges.length;
    setTreeToken((value) => value + 1);
    void refreshStatus();
    setDiffToken((value) => value + 1);
  }, [state.fileChanges.length, refreshStatus]);

  useEffect(() => {
    void reloadDiff();
  }, [reloadDiff, diffToken]);

  // Keep the selected change coherent with the latest status. Staging, unstaging,
  // committing or an external edit can remove the staged/unstaged side we are reviewing.
  useEffect(() => {
    if (!status) return;
    setSelectedChange((current) => {
      if (!current) return current;
      const entry = status.entries.find((item) => item.path === current.path);
      if (!entry) return null;
      if (current.staged && !entry.staged) {
        return entry.unstaged ? { ...current, staged: false, kind: entry.kind } : null;
      }
      if (!current.staged && !entry.unstaged) {
        return entry.staged ? { ...current, staged: true, kind: entry.kind } : null;
      }
      return entry.kind === current.kind ? current : { ...current, kind: entry.kind };
    });
  }, [status]);

  useEffect(() => {
    setSelectedPath(null);
    setSelectedChange(null);
    setDiff(null);
    setDiffError('');
    setEditorDirty(false);
  }, [workspaceId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setCollapsed((value) => !value);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openFile = useCallback(
    (path: string) => {
      if (editorDirty && selectedPath !== path && !window.confirm('Discard unsaved changes?')) {
        return;
      }
      setSelectedPath(path);
      setSelectedChange(null);
      setEditorDirty(false);
    },
    [editorDirty, selectedPath]
  );

  const handleChange = useCallback((change: SelectedChange) => {
    setSelectedChange(change);
  }, []);

  useEffect(() => {
    const request = state.focusFile;
    if (!request || request.workspaceId !== workspaceId) return;
    openFile(request.path);
  }, [state.focusFile?.nonce, state.focusFile?.path, state.focusFile?.workspaceId, workspaceId, openFile]);

  const handleFileDeleted = useCallback((path: string) => {
    setSelectedPath((current) =>
      current && (current === path || current.startsWith(`${path}/`)) ? null : current
    );
    setSelectedChange((current) =>
      current && (current.path === path || current.path.startsWith(`${path}/`)) ? null : current
    );
    setEditorDirty(false);
  }, []);

  const handleExplorerError = useCallback(() => {
    // The explorer renders its own inline error; this keeps the callback stable.
  }, []);

  const handleFileSaved = useCallback(async () => {
    await refreshStatus();
    setDiffToken((value) => value + 1);
  }, [refreshStatus]);

  const stage = useCallback(
    async (paths: string[]) => {
      if (!workspaceId) return;
      try {
        await rpc('git.stage', { workspaceId, paths });
        await refreshAll();
      } catch (reason) {
        setStatusError(errorMessage(reason));
      }
    },
    [workspaceId, refreshAll]
  );

  const unstage = useCallback(
    async (paths: string[]) => {
      if (!workspaceId) return;
      try {
        await rpc('git.unstage', { workspaceId, paths });
        await refreshAll();
      } catch (reason) {
        setStatusError(errorMessage(reason));
      }
    },
    [workspaceId, refreshAll]
  );

  const stageAll = useCallback(async () => {
    if (!workspaceId) return;
    try {
      await rpc('git.stageAll', { workspaceId });
      await refreshAll();
    } catch (reason) {
      setStatusError(errorMessage(reason));
    }
  }, [workspaceId, refreshAll]);

  const unstageAll = useCallback(async () => {
    if (!workspaceId) return;
    try {
      await rpc('git.unstageAll', { workspaceId });
      await refreshAll();
    } catch (reason) {
      setStatusError(errorMessage(reason));
    }
  }, [workspaceId, refreshAll]);

  const commit = useCallback(
    async (message: string) => {
      if (!workspaceId) return;
      await rpc('git.commit', { workspaceId, message, all: false });
      await refreshAll();
    },
    [workspaceId, refreshAll]
  );

  const refreshFromPanel = useCallback(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    document.body.classList.add('wb-resizing');
    const move = (moveEvent: PointerEvent) => {
      setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + moveEvent.clientX - startX)));
    };
    const stop = () => {
      document.body.classList.remove('wb-resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };

  const highlightPath = selectedChange?.path ?? selectedPath;
  const changed = status?.entries.length ?? 0;

  return (
    <div className="workbench">
      <aside
        className={`wb-sidebar ${collapsed ? 'collapsed' : ''}`}
        style={{ width: collapsed ? 38 : width }}
      >
        {collapsed ? (
          <div className="wb-rail">
            <button
              className="icon-button"
              title="Expand sidebar (Ctrl/Cmd+B)"
              onClick={() => setCollapsed(false)}
            >
              <Icon name="chevron-right" size={13} />
            </button>
            <button
              className={`rail-button ${mode === 'explorer' ? 'active' : ''}`}
              title="Explorer"
              onClick={() => setNav('files')}
            >
              <Icon name="files" size={14} />
            </button>
            <button
              className={`rail-button ${mode === 'source-control' ? 'active' : ''}`}
              title="Source Control"
              onClick={() => setNav('source-control')}
            >
              <Icon name="git-branch" size={14} />
            </button>
          </div>
        ) : null}
        <div className="wb-sidebar-inner" style={{ display: collapsed ? 'none' : 'flex' }}>
            <div className="wb-views">
              <button
                className={`wb-view-button ${mode === 'explorer' ? 'active' : ''}`}
                onClick={() => setNav('files')}
              >
                <Icon name="files" size={12} /> Explorer
              </button>
              <button
                className={`wb-view-button ${mode === 'source-control' ? 'active' : ''}`}
                onClick={() => setNav('source-control')}
              >
                <Icon name="git-branch" size={12} /> Source Control
                {changed > 0 ? <span className="wb-badge">{changed}</span> : null}
              </button>
              <button
                className="icon-button wb-collapse"
                title="Collapse sidebar (Ctrl/Cmd+B)"
                onClick={() => setCollapsed(true)}
              >
                <Icon name="chevron-left" size={13} />
              </button>
            </div>

            {!workspaceId ? (
              <div className="sc-empty">
                <div className="sc-empty-title">No project selected</div>
                <p className="hint">Choose a project to browse files and Git changes.</p>
                <button onClick={() => setNav('projects')}>Choose project</button>
              </div>
            ) : (
              <>
                <div className="wb-panel" style={{ display: mode === 'explorer' ? 'flex' : 'none' }}>
                  <ExplorerPanel
                    workspaceId={workspaceId}
                    workspaceName={workspace?.name ?? 'Workspace'}
                    selectedPath={highlightPath}
                    refreshToken={treeToken}
                    onOpenFile={openFile}
                    onFileDeleted={handleFileDeleted}
                    onChanged={() => {
                      void refreshAll();
                    }}
                    onError={handleExplorerError}
                  />
                </div>
                <div className="wb-panel" style={{ display: mode === 'source-control' ? 'flex' : 'none' }}>
                  <SourceControlPanel
                    status={status}
                    loading={statusLoading}
                    error={statusError}
                    selected={selectedChange}
                    onSelect={handleChange}
                    onStage={stage}
                    onUnstage={unstage}
                    onStageAll={stageAll}
                    onUnstageAll={unstageAll}
                    onCommit={commit}
                    onRefresh={refreshFromPanel}
                  />
                </div>
              </>
            )}
        </div>
      </aside>

      {!collapsed ? <div className="wb-resizer" onPointerDown={startResize} /> : null}

      <section className="wb-main">
        {selectedChange ? (
          <DiffViewer
            workspaceId={workspaceId ?? ''}
            path={selectedChange.path}
            diffPath={diff?.path ?? selectedChange.path}
            staged={selectedChange.staged}
            kind={selectedChange.kind}
            diff={diff?.diff ?? ''}
            binary={Boolean(diff?.binary)}
            loading={diffLoading}
            error={diffError}
            mode={diffMode}
            onModeChange={setDiffMode}
            onOpenFile={() => openFile(selectedChange.path)}
            onChanged={refreshAll}
          />
        ) : null}

        {selectedPath ? (
          <div className="wb-pane" style={{ display: selectedChange ? 'none' : 'flex' }}>
            <EditorPane
              key={`${workspaceId}:${selectedPath}`}
              workspaceId={workspaceId ?? ''}
              path={selectedPath}
              onDirtyChange={setEditorDirty}
              onSaved={() => {
                void handleFileSaved();
              }}
            />
          </div>
        ) : null}

        {!selectedChange && !selectedPath ? (
          <div className="wb-empty">
            <div className="wb-empty-mark">E</div>
            <h3>{workspace?.name ?? 'No project selected'}</h3>
            <p>
              {workspace
                ? 'Select a file in the Explorer or a change in Source Control.'
                : 'Choose a project to browse its files and review changes.'}
            </p>
            <div className="row">
              {workspace ? (
                <>
                  <button onClick={() => setNav('files')}>Browse files</button>
                  <button onClick={() => setNav('source-control')}>Review changes</button>
                </>
              ) : (
                <button className="primary" onClick={() => setNav('projects')}>
                  Choose project
                </button>
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
