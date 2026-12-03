import { useState } from 'react';
import { Icon } from '../../components/Icon.js';
import {
  fileStatFor,
  statusColor,
  type GitEntry,
  type GitFileStat,
  type GitStatus,
  type SelectedChange,
} from './types.js';

function FileCounts({ stat }: { stat?: GitFileStat }): JSX.Element | null {
  if (!stat || (stat.additions === 0 && stat.deletions === 0)) return null;
  return (
    <span className="sc-stat" title={`${stat.additions} added, ${stat.deletions} removed`}>
      <span className="add">+{stat.additions}</span>
      <span className="del">−{stat.deletions}</span>
    </span>
  );
}

function isSelected(selected: SelectedChange | null, entry: GitEntry, staged: boolean): boolean {
  return Boolean(selected && selected.path === entry.path && selected.staged === staged);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function SourceControlPanel({
  status,
  loading,
  error,
  selected,
  onSelect,
  onStage,
  onUnstage,
  onStageAll,
  onUnstageAll,
  onCommit,
  onRefresh,
}: {
  status: GitStatus | null;
  loading: boolean;
  error: string;
  selected: SelectedChange | null;
  onSelect: (change: SelectedChange) => void;
  onStage: (paths: string[]) => Promise<void>;
  onUnstage: (paths: string[]) => Promise<void>;
  onStageAll: () => Promise<void>;
  onUnstageAll: () => Promise<void>;
  onCommit: (message: string) => Promise<void>;
  onRefresh: () => void;
}): JSX.Element {
  const [message, setMessage] = useState('');
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState('');

  const entries = status?.entries ?? [];
  const staged = entries.filter((entry) => entry.staged);
  const unstaged = entries.filter((entry) => entry.unstaged);
  const noRepository = /not a git repository/i.test(error);

  const commit = async () => {
    if (!message.trim() || commitBusy) return;
    setCommitBusy(true);
    setCommitError('');
    try {
      await onCommit(message.trim());
      setMessage('');
    } catch (reason) {
      setCommitError(errorMessage(reason));
    } finally {
      setCommitBusy(false);
    }
  };

  return (
    <div className="source-control">
      <div className="panel-title">
        <span className="branch-icon"><Icon name="git-branch" size={13} /></span>
        <span className="truncate" title={status?.upstream ?? status?.branch}>
          {status?.branch || (noRepository ? 'No repository' : '—')}
        </span>
        <span className="spacer" />
        {status && (status.ahead > 0 || status.behind > 0) ? (
          <span className="branch-sync">
            {status.ahead > 0 ? `↑${status.ahead}` : ''}
            {status.behind > 0 ? ` ↓${status.behind}` : ''}
          </span>
        ) : null}
        {loading ? <span className="spinner small" /> : null}
        <button className="icon-button" title="Refresh changes" onClick={onRefresh}>
          <Icon name="refresh" size={12} />
        </button>
      </div>

      {error && !noRepository ? <div className="panel-error">{error}</div> : null}

      {noRepository ? (
        <div className="sc-empty">
          <div className="sc-empty-title">Not a Git repository</div>
          <p className="hint">
            This project is not tracked by Git. Run <span className="mono">git init</span> in the project
            root, then refresh.
          </p>
          <button onClick={onRefresh}>Refresh</button>
        </div>
      ) : (
        <>
          <div className="sc-scroll">
            <div className="sc-section">
              <div className="sc-section-head">
                <span className="sc-section-title">Changes</span>
                <span className="sc-count">{entries.length}</span>
              </div>
              {entries.length === 0 ? (
                <div className="tree-note">
                  {loading && !status ? 'Loading changes…' : error ? 'Changes unavailable' : 'Working tree clean'}
                </div>
              ) : null}
              {entries.map((entry) => (
                <div
                  key={`change-${entry.path}`}
                  className={`sc-row ${selected?.path === entry.path ? 'selected' : ''}`}
                  title={entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path}
                  onClick={() =>
                    onSelect({
                      path: entry.path,
                      staged: entry.unstaged ? false : true,
                      kind: entry.kind,
                    })
                  }
                >
                  <span className="sc-status" style={{ color: statusColor(entry.kind) }}>
                    {entry.kind}
                  </span>
                  <span className="sc-path">{entry.path}</span>
                  <FileCounts stat={fileStatFor(status, entry.path, entry.staged && !entry.unstaged)} />
                  {entry.origPath ? <span className="sc-origin">← {entry.origPath}</span> : null}
                </div>
              ))}
            </div>

            <div className="sc-section">
              <div className="sc-section-head">
                <span className="sc-section-title">Staged Changes</span>
                <span className="sc-count">{staged.length}</span>
                <span className="spacer" />
                <button
                  className="link-button"
                  disabled={staged.length === 0}
                  onClick={() => void onUnstageAll()}
                >
                  Unstage all
                </button>
              </div>
              {staged.length === 0 ? <div className="tree-note">Nothing staged</div> : null}
              {staged.map((entry) => (
                <div
                  key={`staged-${entry.path}`}
                  className={`sc-row ${isSelected(selected, entry, true) ? 'selected' : ''}`}
                  title={entry.path}
                  onClick={() => onSelect({ path: entry.path, staged: true, kind: entry.kind })}
                >
                  <span className="sc-status" style={{ color: statusColor(entry.kind) }}>
                    {entry.kind}
                  </span>
                  <span className="sc-path">{entry.path}</span>
                  <FileCounts stat={fileStatFor(status, entry.path, true)} />
                  <button
                    className="sc-action"
                    title="Unstage file"
                    onClick={(event) => {
                      event.stopPropagation();
                      void onUnstage([entry.path]);
                    }}
                  >
                    −
                  </button>
                </div>
              ))}
            </div>

            <div className="sc-section">
              <div className="sc-section-head">
                <span className="sc-section-title">Unstaged Changes</span>
                <span className="sc-count">{unstaged.length}</span>
                <span className="spacer" />
                <button
                  className="link-button"
                  disabled={unstaged.length === 0}
                  onClick={() => void onStageAll()}
                >
                  Stage all
                </button>
              </div>
              {unstaged.length === 0 ? <div className="tree-note">Nothing unstaged</div> : null}
              {unstaged.map((entry) => (
                <div
                  key={`unstaged-${entry.path}`}
                  className={`sc-row ${isSelected(selected, entry, false) ? 'selected' : ''}`}
                  title={entry.path}
                  onClick={() => onSelect({ path: entry.path, staged: false, kind: entry.kind })}
                >
                  <span className="sc-status" style={{ color: statusColor(entry.kind) }}>
                    {entry.kind}
                  </span>
                  <span className="sc-path">{entry.path}</span>
                  <FileCounts stat={fileStatFor(status, entry.path, false)} />
                  <button
                    className="sc-action"
                    title="Stage file"
                    onClick={(event) => {
                      event.stopPropagation();
                      void onStage([entry.path]);
                    }}
                  >
                    +
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="sc-commit">
            <textarea
              rows={2}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="Commit message"
              spellCheck={false}
            />
            {commitError ? <div className="panel-error">{commitError}</div> : null}
            <button
              className="primary commit-button"
              disabled={!message.trim() || staged.length === 0 || commitBusy}
              onClick={() => void commit()}
            >
              {commitBusy ? 'Committing…' : `Commit ${staged.length || ''} staged`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
