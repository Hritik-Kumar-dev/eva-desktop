import React, { useEffect, useMemo, useState } from 'react';
import { rpc } from '../../services/ipc.js';
import { canStageHunks, diffStat, hunkPatch, parseUnifiedDiff, splitHunk, type DiffLine } from './diff.js';
import { FileIcon } from './FileIcon.js';
import { baseName, type DiffMode, type GitEntryKind } from './types.js';
import { highlightCode, languageOf } from '../../syntax.js';

function readWrap(): boolean {
  try {
    return window.localStorage.getItem('eva.diff.wrap') === '1';
  } catch {
    return false;
  }
}

const KIND_LABEL: Record<GitEntryKind, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  '?': 'Untracked',
  U: 'Conflicted',
};

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function prefix(line: DiffLine | undefined): string {
  if (!line) return '';
  if (line.type === 'add') return '+';
  if (line.type === 'del') return '-';
  if (line.type === 'meta') return '\\';
  return ' ';
}

function tone(line: DiffLine | undefined): string {
  if (!line) return '';
  if (line.type === 'add') return 'add';
  if (line.type === 'del') return 'del';
  if (line.type === 'meta') return 'meta';
  return 'ctx';
}

export function DiffViewer({
  workspaceId,
  path,
  diffPath,
  staged,
  kind,
  diff,
  binary,
  loading,
  error,
  mode,
  onModeChange,
  lockMode = false,
  onOpenFile,
  onChanged,
  subtitle,
  emptyMessage,
  allowHunks = true,
  actions,
}: {
  workspaceId?: string;
  path: string;
  diffPath: string;
  staged: boolean;
  kind: GitEntryKind;
  diff: string;
  binary: boolean;
  loading: boolean;
  error: string;
  mode: DiffMode;
  onModeChange: (mode: DiffMode) => void;
  lockMode?: boolean;
  onOpenFile?: () => void;
  onChanged?: () => Promise<void>;
  subtitle?: string;
  emptyMessage?: string;
  allowHunks?: boolean;
  actions?: React.ReactNode;
}): JSX.Element {
  const hunks = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const stat = useMemo(() => diffStat(hunks), [hunks]);
  const hunkable = allowHunks && Boolean(workspaceId) && canStageHunks(kind) && !binary;
  const contextLabel =
    subtitle ?? `${staged ? 'Staged · index vs HEAD' : 'Unstaged · working tree vs index'} · ${KIND_LABEL[kind]}`;
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [busyHunk, setBusyHunk] = useState<number | null>(null);
  const [hunkError, setHunkError] = useState('');
  const [wrap, setWrap] = useState(readWrap);
  const language = useMemo(() => languageOf(path), [path]);

  useEffect(() => {
    try {
      window.localStorage.setItem('eva.diff.wrap', wrap ? '1' : '0');
    } catch {
      // Wrapping is a preference; the viewer works without persistence.
    }
  }, [wrap]);

  useEffect(() => {
    setCollapsed(new Set());
    setHunkError('');
  }, [diff, path, staged]);

  const toggleHunk = (index: number) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const applyHunk = async (index: number) => {
    const hunk = hunks[index];
    if (!hunk || busyHunk !== null || !workspaceId) return;
    setBusyHunk(index);
    setHunkError('');
    try {
      await rpc(staged ? 'git.unstageHunk' : 'git.stageHunk', {
        workspaceId,
        path: diffPath || path,
        patch: hunkPatch(diffPath || path, hunk),
      });
      await onChanged?.();
    } catch (reason) {
      setHunkError(errorMessage(reason));
    } finally {
      setBusyHunk(null);
    }
  };

  const renderInline = (index: number) => {
    const hunk = hunks[index];
    if (!hunk) return null;
    return (
      <div className="diff-lines">
        {hunk.lines.map((line, lineIndex) => (
          <div key={lineIndex} className={`diff-inline-row ${line.type}`}>
            <span className="diff-num">{line.oldNo ?? ''}</span>
            <span className="diff-num">{line.newNo ?? ''}</span>
            <span className={`diff-code ${tone(line)}`}>
              <span className="diff-prefix">{prefix(line)}</span>
              {line.text ? highlightCode(line.text, language) : ' '}
            </span>
          </div>
        ))}
      </div>
    );
  };

  const renderSplit = (index: number) => {
    const hunk = hunks[index];
    if (!hunk) return null;
    return (
      <div className="diff-split">
        {splitHunk(hunk).map((row, rowIndex) => (
          <div key={rowIndex} className={`diff-split-row ${row.modified ? 'modified' : ''}`}>
            <div className={`diff-half ${row.left ? '' : 'blank'}`}>
              <span className="diff-num">{row.left && row.left.type !== 'add' ? (row.left.oldNo ?? '') : ''}</span>
                              <span className={`diff-code ${tone(row.left)} ${
                  row.modified && row.left?.type === 'del' ? 'mod-del' : ''
                }`}>
                  <span className="diff-prefix">{prefix(row.left)}</span>
                  {row.left?.text ? highlightCode(row.left.text, language) : ' '}
                </span>
            </div>
            <div className={`diff-half ${row.right ? '' : 'blank'}`}>
              <span className="diff-num">{row.right && row.right.type !== 'del' ? (row.right.newNo ?? '') : ''}</span>
                              <span className={`diff-code ${tone(row.right)} ${
                  row.modified && row.right?.type === 'add' ? 'mod-add' : ''
                }`}>
                  <span className="diff-prefix">{prefix(row.right)}</span>
                  {row.right?.text ? highlightCode(row.right.text, language) : ' '}
                </span>
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="diff-viewer">
      <div className="wb-file-head">
        <FileIcon name={baseName(path)} type="file" />
        <div className="wb-file-title">
          <div className="wb-file-path" title={path}>
            {path}
          </div>
          <div className="wb-file-sub">
            {contextLabel}
            {hunks.length > 0 ? ` · +${stat.additions} −${stat.deletions}` : ''}
          </div>
        </div>
        <span className="spacer" />
        {allowHunks && !hunkable && hunks.length > 0 ? (
          <span className="hint diff-hint" title="Stage or unstage this file as a whole">
            whole-file staging only
          </span>
        ) : null}
        <button
          className={`ghost wrap-toggle ${wrap ? 'active' : ''}`}
          onClick={() => setWrap((value) => !value)}
          aria-pressed={wrap}
          title={wrap ? 'Disable word wrap' : 'Wrap long lines'}
        >
          Wrap
        </button>
        {!lockMode ? <div className="segmented" role="group" aria-label="Diff layout">
          <button
            className={mode === 'inline' ? 'active' : ''}
            onClick={() => onModeChange('inline')}
            aria-pressed={mode === 'inline'}
          >
            Inline
          </button>
          <button
            className={mode === 'split' ? 'active' : ''}
            onClick={() => onModeChange('split')}
            aria-pressed={mode === 'split'}
          >
            Split
          </button>
        </div> : null}
        {onOpenFile && kind !== 'D' ? (
          <button className="ghost" onClick={onOpenFile}>
            Open file
          </button>
        ) : null}
        {actions}
      </div>

      {error ? <div className="panel-error">{error}</div> : null}
      {hunkError ? <div className="panel-error">{hunkError}</div> : null}

      {loading ? (
        <div className="wb-message">
          <span className="spinner" />
          <span>Loading diff…</span>
        </div>
      ) : error ? null : binary ? (
        <div className="wb-message">Binary file — the textual diff is not available.</div>
      ) : hunks.length === 0 ? (
        <div className="wb-message">
          {emptyMessage ??
            (staged
              ? 'No staged changes for this file. It may only have unstaged edits.'
              : 'No unstaged changes for this file. It may only have staged edits.')}
        </div>
      ) : (
        <div className={`diff-scroll ${wrap ? 'wrap' : ''}`}>
          {hunks.map((hunk, index) => {
            const isCollapsed = collapsed.has(index);
            const additions = hunk.lines.filter((line) => line.type === 'add').length;
            const deletions = hunk.lines.filter((line) => line.type === 'del').length;
            return (
              <div className="diff-hunk" key={`${hunk.header}-${index}`}>
                <div className="diff-hunk-head">
                  <button className="hunk-toggle" onClick={() => toggleHunk(index)} title="Toggle hunk">
                    {isCollapsed ? '▸' : '▾'}
                  </button>
                  <span className="hunk-range">{hunk.header}</span>
                  <span className="hunk-stat">
                    <span className="add">+{additions}</span> <span className="del">−{deletions}</span>
                  </span>
                  <span className="spacer" />
                  {hunkable ? (
                    <button
                      className="hunk-action"
                      disabled={busyHunk !== null}
                      onClick={() => void applyHunk(index)}
                      title={
                        staged
                          ? 'Remove this hunk from the index'
                          : 'Add this hunk to the index without staging the rest of the file'
                      }
                    >
                      {busyHunk === index ? 'Applying…' : staged ? 'Unstage hunk' : 'Stage hunk'}
                    </button>
                  ) : null}
                </div>
                {isCollapsed ? null : mode === 'inline' ? renderInline(index) : renderSplit(index)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
