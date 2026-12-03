import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../store.js';
import { Empty, PageHeader } from '../../components.js';
import { DiffViewer } from '../workbench/DiffViewer.js';
import { diffStat, parseUnifiedDiff } from '../workbench/diff.js';
import type { DiffMode, GitEntryKind } from '../workbench/types.js';

const KIND_BY_OPERATION: Record<'create' | 'update' | 'delete', GitEntryKind> = {
  create: 'A',
  update: 'M',
  delete: 'D',
};

const STATUS_LABEL: Record<'pending' | 'accepted' | 'rejected', string> = {
  pending: 'Pending review',
  accepted: 'Accepted',
  rejected: 'Rejected',
};

function readMode(): DiffMode {
  try {
    return window.localStorage.getItem('eva.workbench.diffMode') === 'inline' ? 'inline' : 'split';
  } catch {
    return 'split';
  }
}

function writeMode(mode: DiffMode): void {
  try {
    window.localStorage.setItem('eva.workbench.diffMode', mode);
  } catch {
    // Persistence is a convenience; the viewer still works without it.
  }
}

export function ChangesView(): JSX.Element {
  const { state, acceptFileChange, rejectFileChange } = useApp();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diffOpen, setDiffOpen] = useState(true);
  const [mode, setMode] = useState<DiffMode>(readMode);
  const changes = state.fileChanges;
  const current =
    changes.find((change) => change.id === selectedId) ?? changes[changes.length - 1] ?? null;
  const stats = useMemo(
    () => Object.fromEntries(changes.map((change) => [change.id, diffStat(parseUnifiedDiff(change.diff))])),
    [changes]
  );

  // A new task clears the list (or replaces it wholesale). Drop the old
  // selection and move to the newest change instead of keeping a stale index.
  useEffect(() => {
    if (changes.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (!selectedId || !changes.some((change) => change.id === selectedId)) {
      setSelectedId(changes[changes.length - 1]!.id);
    }
  }, [changes, selectedId]);

  useEffect(() => {
    writeMode(mode);
  }, [mode]);

  if (!current) {
    return (
      <div className="page narrow">
        <PageHeader
          eyebrow="Task review"
          title="Changes"
          description="Agent edits are already on disk. Review them here; rejecting an edit restores its previous content if the file has not changed again."
        />
        <Empty
          icon="diff"
          title="No file changes yet"
          body="Ask EVA to modify a file in Chat. Each edit will appear here with its exact diff, ready to keep or reject."
        />
      </div>
    );
  }

  const pending = current.status === 'pending';

  return (
    <div className="page">
      <PageHeader
        eyebrow="Task review"
        title="Changes"
        description="Review the exact edits EVA made in this task. Keep the ones you want, or reject a change to restore the previous content."
      />
      <div className="row changes-layout">
        <div className="card changes-list">
          <div className="card-title">Modified files</div>
          <div className="list">
            {changes.map((change) => (
              <button
                key={change.id}
                className={`list-item ${change.id === current.id ? 'active' : ''}`}
                onClick={() => {
                  if (change.id === current.id) setDiffOpen((open) => !open);
                  else { setSelectedId(change.id); setDiffOpen(true); }
                }}
              >
                <div className="grow">
                  <div className="name truncate">{change.path}</div>
                  <div className="meta">
                    {change.operation} · {change.status}
                  </div>
                </div>
                <span className="change-stat">
                  <span className="add">+{stats[change.id]?.additions ?? 0}</span>
                  <span className="del">−{stats[change.id]?.deletions ?? 0}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="card changes-diff">
          {!diffOpen ? (
            <div className="diff-collapsed">
              <span>Diff hidden for <span className="mono">{current.path}</span></span>
              <button onClick={() => setDiffOpen(true)}>Show diff</button>
            </div>
          ) : null}
          {diffOpen ? <DiffViewer
            path={current.path}
            diffPath={current.path}
            staged={false}
            kind={KIND_BY_OPERATION[current.operation]}
            diff={current.diff}
            binary={false}
            loading={false}
            error=""
            mode={mode}
            onModeChange={setMode}
            allowHunks={false}
            subtitle={`Eva change · ${STATUS_LABEL[current.status]}`}
            emptyMessage="No textual diff was recorded for this change."
            actions={
              <div className="row changes-actions">
                <button
                  onClick={() => void rejectFileChange(current.id)}
                  disabled={!pending || state.busy}
                >
                  Reject
                </button>
                <button
                  className="primary"
                  onClick={() => acceptFileChange(current.id)}
                  disabled={!pending || state.busy}
                >
                  Accept
                </button>
              </div>
            }
          /> : null}
        </div>
      </div>
    </div>
  );
}
