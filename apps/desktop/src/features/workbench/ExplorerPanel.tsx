import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '../../services/ipc.js';
import { FileIcon } from './FileIcon.js';
import { Icon } from '../../components/Icon.js';
import { baseName, joinPath, parentDir, type FileEntry } from './types.js';

interface DialogState {
  kind: 'new-file' | 'new-dir' | 'rename' | 'delete';
  targetDir: string;
  node?: FileEntry;
  value: string;
}

interface MenuState {
  x: number;
  y: number;
  node: FileEntry | null;
  targetDir: string;
}

function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    return aDir - bDir || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function ExplorerPanel({
  workspaceId,
  workspaceName,
  selectedPath,
  refreshToken,
  onOpenFile,
  onFileDeleted,
  onChanged,
  onError,
}: {
  workspaceId: string;
  workspaceName: string;
  selectedPath: string | null;
  refreshToken: number;
  onOpenFile: (path: string) => void;
  onFileDeleted: (path: string) => void;
  onChanged: () => void;
  onError: (message: string) => void;
}): JSX.Element {
  const [children, setChildren] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
  const [rootLoading, setRootLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<FileEntry[] | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);

  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const childrenRef = useRef(children);
  childrenRef.current = children;

  const loadDir = useCallback(
    async (dir: string) => {
      setLoadingDirs((prev) => new Set(prev).add(dir));
      try {
        const result = (await rpc('file.list', { workspaceId, path: dir })) as {
          entries: FileEntry[];
        };
        setChildren((prev) => ({ ...prev, [dir]: sortEntries(result.entries ?? []) }));
        setError('');
      } catch (reason) {
        const message = errorMessage(reason);
        setError(message);
        onError(message);
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dir);
          return next;
        });
      }
    },
    [workspaceId, onError]
  );

  const reloadLoaded = useCallback(async () => {
    const dirs = [
      '.',
      ...new Set([...Object.keys(childrenRef.current), ...expandedRef.current]),
    ];
    setRootLoading(true);
    let rootError = '';
    try {
      const loaded = await Promise.all(
        dirs.map(async (dir) => {
          try {
            const result = (await rpc('file.list', { workspaceId, path: dir })) as {
              entries: FileEntry[];
            };
            return [dir, sortEntries(result.entries ?? [])] as const;
          } catch (reason) {
            // A folder that disappeared should drop out of the cache instead
            // of blocking the refresh of every other folder.
            if (dir === '.') rootError = errorMessage(reason);
            return null;
          }
        })
      );
      setChildren(Object.fromEntries(loaded.filter((entry) => entry !== null)));
      setError(rootError);
    } finally {
      setRootLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    setChildren({});
    setExpanded(new Set());
    setQuery('');
    setResults(null);
    setRootLoading(true);
    void loadDir('.');
  }, [workspaceId, loadDir]);

  useEffect(() => {
    if (refreshToken > 0) void reloadLoaded();
  }, [refreshToken, reloadLoaded]);


  useEffect(() => {
    if (!query.trim()) {
      setResults(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void rpc('file.find', { workspaceId, query: query.trim(), limit: 100 })
        .then((result: { files: FileEntry[] }) => {
          if (cancelled) return;
          setResults(
            sortEntries(
              (result.files ?? []).map((entry) => ({
                ...entry,
                name: baseName(entry.path),
              }))
            ).sort((a, b) => a.path.length - b.path.length)
          );
        })
        .catch((reason) => {
          if (!cancelled) setError(errorMessage(reason));
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, workspaceId]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const toggleDir = (node: FileEntry) => {
    const willExpand = !expanded.has(node.path);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(node.path);
      else next.delete(node.path);
      return next;
    });
    if (willExpand && !children[node.path]) void loadDir(node.path);
  };

  const revealAndOpen = async (path: string) => {
    const parts = path.split('/');
    const dirs = ['.'];
    for (let index = 1; index < parts.length; index += 1) {
      dirs.push(parts.slice(0, index).join('/'));
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const dir of dirs) if (dir !== '.') next.add(dir);
      return next;
    });
    await Promise.all(dirs.filter((dir) => dir !== '.' && !children[dir]).map((dir) => loadDir(dir)));
    onOpenFile(path);
  };

  const openMenu = (event: React.MouseEvent, node: FileEntry | null, targetDir: string) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({
      x: Math.min(event.clientX, window.innerWidth - 200),
      y: Math.min(event.clientY, window.innerHeight - 230),
      node,
      targetDir,
    });
  };

  const openDialog = (kind: DialogState['kind'], targetDir: string, node?: FileEntry) => {
    setMenu(null);
    setDialogError('');
    setDialog({
      kind,
      targetDir,
      ...(node ? { node } : {}),
      value: kind === 'rename' && node ? node.name : '',
    });
  };

  const submitDialog = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dialog || busy) return;
    const name = dialog.value.trim();
    setBusy(true);
    setDialogError('');
    try {
      if (dialog.kind === 'delete') {
        if (!dialog.node) return;
        await rpc('file.delete', {
          workspaceId,
          path: dialog.node.path,
          recursive: dialog.node.type === 'dir',
        });
        onFileDeleted(dialog.node.path);
        setDialog(null);
        setExpanded((prev) => {
          const next = new Set(prev);
          for (const dir of prev) {
            if (dir === dialog.node!.path || dir.startsWith(`${dialog.node!.path}/`)) next.delete(dir);
          }
          return next;
        });
        onChanged();
        return;
      }

      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        setDialogError('Enter a name without slashes.');
        return;
      }

      if (dialog.kind === 'new-file' || dialog.kind === 'new-dir') {
        const path = joinPath(dialog.targetDir, name);
        await rpc('file.create', {
          workspaceId,
          path,
          type: dialog.kind === 'new-dir' ? 'dir' : 'file',
        });
        if (dialog.targetDir !== '.') {
          setExpanded((prev) => new Set(prev).add(dialog.targetDir));
        }
        await loadDir(dialog.targetDir);
        setDialog(null);
        onChanged();
        if (dialog.kind === 'new-file') onOpenFile(path);
        return;
      }

      if (!dialog.node) return;
      const to = joinPath(parentDir(dialog.node.path), name);
      await rpc('file.rename', { workspaceId, from: dialog.node.path, to });
      setDialog(null);
      onChanged();
      if (selectedPath === dialog.node.path) onOpenFile(to);
    } catch (reason) {
      setDialogError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const tree = useMemo(() => {
    const renderDir = (dir: string, depth: number): React.ReactNode => {
      const entries = children[dir];
      if (!entries) {
        return (
          <div key={`${dir}-loading`} className="tree-note" style={{ paddingLeft: depth * 12 + 24 }}>
            {loadingDirs.has(dir) ? 'Loading…' : 'Not loaded'}
          </div>
        );
      }
      if (entries.length === 0) {
        return (
          <div key={`${dir}-empty`} className="tree-note" style={{ paddingLeft: depth * 12 + 24 }}>
            Empty folder
          </div>
        );
      }
      return entries.map((entry) => {
        const isOpen = entry.type === 'dir' && expanded.has(entry.path);
        return (
          <React.Fragment key={entry.path}>
            <div
              className={`tree-row ${selectedPath === entry.path ? 'selected' : ''}`}
              style={{ paddingLeft: depth * 12 + 4 }}
              title={entry.path}
              onClick={() => {
                if (entry.type === 'dir') toggleDir(entry);
                else void revealAndOpen(entry.path);
              }}
              onContextMenu={(event) =>
                openMenu(event, entry, entry.type === 'dir' ? entry.path : parentDir(entry.path))
              }
            >
              <span className={`tree-caret ${entry.type === 'dir' ? '' : 'blank'}`}>
                {entry.type === 'dir' ? (isOpen ? '▾' : '▸') : ''}
              </span>
              <FileIcon name={entry.name} type={entry.type} open={isOpen} />
              <span className="tree-name">{entry.name}</span>
            </div>
            {isOpen ? renderDir(entry.path, depth + 1) : null}
          </React.Fragment>
        );
      });
    };
    return renderDir('.', 0);
  }, [children, expanded, selectedPath, loadingDirs]);

  return (
    <div className="explorer">
      <div className="panel-title">
        <span className="workspace-mark" />
        <span className="truncate" title={workspaceName}>
          {workspaceName}
        </span>
        <span className="spacer" />
        {rootLoading ? <span className="spinner small" /> : null}
        <button className="icon-button" title="New file" onClick={() => openDialog('new-file', '.')}>
          <Icon name="plus" size={12} />
        </button>
        <button className="icon-button" title="New folder" onClick={() => openDialog('new-dir', '.')}>
          <Icon name="folder-open" size={12} />
        </button>
        <button className="icon-button" title="Refresh" onClick={onChanged}>
          <Icon name="refresh" size={12} />
        </button>
        <button className="icon-button" title="Collapse all folders" onClick={() => setExpanded(new Set())}>
          <Icon name="chevron-down" size={12} />
        </button>
      </div>

      <div className="explorer-search-wrap">
        <input
          className="explorer-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search files"
          spellCheck={false}
        />
        {query ? (
          <button className="search-clear" onClick={() => setQuery('')} title="Clear search">
            ×
          </button>
        ) : null}
      </div>

      <div
        className="tree"
        onContextMenu={(event) => {
          if (event.target === event.currentTarget) openMenu(event, null, '.');
        }}
      >
        {rootLoading && !children['.'] ? <div className="tree-note">Loading project…</div> : null}
        {results ? (
          results.length === 0 ? (
            <div className="tree-note">No files match “{query}”.</div>
          ) : (
            results.map((entry) => (
              <div
                key={entry.path}
                className={`tree-row search-result ${selectedPath === entry.path ? 'selected' : ''}`}
                title={entry.path}
                onClick={() => void revealAndOpen(entry.path)}
              >
                <FileIcon name={entry.name} type="file" />
                <span className="tree-name">{entry.name}</span>
                <span className="tree-path">{parentDir(entry.path)}</span>
              </div>
            ))
          )
        ) : (
          tree
        )}
        {error ? <div className="panel-error">{error}</div> : null}
      </div>

      {menu ? (
        <div
          className="context-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {menu.node ? (
            <>
              {menu.node.type === 'file' ? (
                <button onClick={() => { setMenu(null); void revealAndOpen(menu.node!.path); }}>Open</button>
              ) : (
                <button onClick={() => { setMenu(null); toggleDir(menu.node!); }}>
                  {expanded.has(menu.node.path) ? 'Collapse' : 'Expand'}
                </button>
              )}
              <div className="context-separator" />
              <button onClick={() => openDialog('rename', menu.targetDir, menu.node ?? undefined)}>Rename…</button>
              <button className="danger-text" onClick={() => openDialog('delete', menu.targetDir, menu.node ?? undefined)}>
                Delete…
              </button>
              <div className="context-separator" />
            </>
          ) : null}
          <button onClick={() => openDialog('new-file', menu.targetDir)}>New File…</button>
          <button onClick={() => openDialog('new-dir', menu.targetDir)}>New Folder…</button>
        </div>
      ) : null}

      {dialog ? (
        <div className="dialog-backdrop" onMouseDown={() => !busy && setDialog(null)}>
          <form className="dialog" onSubmit={submitDialog} onMouseDown={(event) => event.stopPropagation()}>
            <div className="dialog-title">
              {dialog.kind === 'new-file'
                ? 'New file'
                : dialog.kind === 'new-dir'
                  ? 'New folder'
                  : dialog.kind === 'rename'
                    ? 'Rename'
                    : 'Delete'}
            </div>
            {dialog.kind === 'delete' ? (
              <p className="dialog-body">
                Delete <span className="mono">{dialog.node?.path}</span>
                {dialog.node?.type === 'dir' ? ' and everything inside it' : ''}? This cannot be undone.
              </p>
            ) : (
              <>
                <div className="hint mono dialog-target">
                  {dialog.kind === 'rename' ? parentDir(dialog.node?.path ?? '') : dialog.targetDir}
                </div>
                <input
                  autoFocus
                  value={dialog.value}
                  onChange={(event) => setDialog({ ...dialog, value: event.target.value })}
                  placeholder={dialog.kind === 'new-dir' ? 'folder name' : 'file name'}
                  spellCheck={false}
                />
              </>
            )}
            {dialogError ? <div className="panel-error">{dialogError}</div> : null}
            <div className="dialog-actions">
              <button type="button" onClick={() => setDialog(null)} disabled={busy}>
                Cancel
              </button>
              <button
                type="submit"
                className={dialog.kind === 'delete' ? 'danger' : 'primary'}
                disabled={busy}
              >
                {busy ? 'Working…' : dialog.kind === 'delete' ? 'Delete' : 'Create'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
