import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TaskRecord, Workspace } from '@eva/shared';
import { useApp } from '../../store.js';
import { Empty, PageHeader, Pill, relativeTime } from '../../components.js';
import { Icon } from '../../components/Icon.js';
import { rpc } from '../../services/ipc.js';

const REFRESH_MS = 4_000;

function statusTone(status: string): 'default' | 'ok' | 'warn' | 'bad' | 'accent' {
  if (status === 'completed') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'unverified' || status === 'running' || status === 'waiting_approval') return 'warn';
  if (status === 'cancelled') return 'default';
  return 'accent';
}

export function ThreadsView(): JSX.Element {
  const {
    state,
    startThread,
    openThread,
    removeThread,
    refreshThreads,
    selectWorkspace,
    respondApproval,
    setNav,
    addWorkspace,
  } = useApp();

  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [tasks, setTasks] = useState<TaskRecord[]>(state.tasks);

  const gitProjects = useMemo(
    () => state.workspaces.filter((workspace) => workspace.git.isRepository),
    [state.workspaces]
  );
  const threadsByProject = useMemo(() => {
    const grouped = new Map<string, Workspace[]>();
    for (const thread of state.worktreeThreads) {
      const parentId = thread.worktree?.parentId;
      if (!parentId) continue;
      grouped.set(parentId, [...(grouped.get(parentId) ?? []), thread]);
    }
    return grouped;
  }, [state.worktreeThreads]);

  const runningThreads = state.worktreeThreads.filter((thread) => {
    const run = state.runs[thread.id];
    if (run) return true;
    return tasks.some(
      (task) =>
        task.workspaceId === thread.id &&
        (task.status === 'running' || task.status === 'waiting_approval')
    );
  }).length;

  // The store object is recreated on every state change; keep a stable handle
  // so the initial sync does not turn into a refresh loop.
  const refreshThreadsRef = useRef(refreshThreads);
  refreshThreadsRef.current = refreshThreads;

  useEffect(() => {
    void refreshThreadsRef.current();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const result = await rpc('task.list', {});
        if (!cancelled) setTasks(result.tasks as TaskRecord[]);
      } catch {
        // The thread cards stay useful with the last known task state.
      }
      if (!cancelled) void refreshThreadsRef.current();
    };
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!creatingFor) return;
    const project = gitProjects.find((workspace) => workspace.id === creatingFor);
    setBaseRef(project?.git.branch ?? '');
    let cancelled = false;
    void rpc('git.branches', { workspaceId: creatingFor })
      .then((result) => {
        if (!cancelled) {
          setBranches((result.branches as string[]) ?? []);
          if (!project?.git.branch && result.current) setBaseRef(String(result.current));
        }
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [creatingFor, gitProjects]);

  const beginCreate = (workspaceId: string) => {
    setCreatingFor(workspaceId);
    setName('');
    setBaseRef('');
    setBranches([]);
    setFormError('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!creatingFor || submitting) return;
    setSubmitting(true);
    setFormError('');
    try {
      const workspace = await startThread(creatingFor, {
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
      });
      if (workspace) {
        setCreatingFor(null);
        setName('');
        setBaseRef('');
        void refreshThreadsRef.current();
      } else {
        setFormError('The runtime could not create that worktree. Check the project is a clean git repository.');
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const openInWorkbench = async (workspaceId: string) => {
    await selectWorkspace(workspaceId);
    setNav('files');
  };

  if (gitProjects.length === 0) {
    return (
      <div className="page">
        <PageHeader
          eyebrow="Parallel execution"
          title="Threads"
          description="Each thread is an isolated git worktree on its own branch, so several agents can work at once without touching your checkout or each other."
        />
        <Empty
          icon="threads"
          title="No git project to branch from"
          body="Parallel threads need a repository. Add a project with git history, then start as many isolated threads as you need."
          action={
            <button className="primary" onClick={() => void addWorkspace()}>
              <Icon name="folder" size={14} /> Add project
            </button>
          }
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="Parallel execution"
        title="Threads"
        description="Run several agents at once. Every thread gets its own worktree and branch, so changes stay isolated until you merge them. Removing a thread keeps its branch, so committed work is never lost."
        actions={
          <button className="primary" onClick={() => beginCreate(gitProjects[0]!.id)}>
            <Icon name="plus" size={14} /> New thread
          </button>
        }
      />

      <div className="thread-summary">
        <span className="thread-summary-item">
          <Icon name="threads" size={14} />
          <strong>{state.worktreeThreads.length}</strong> thread{state.worktreeThreads.length === 1 ? '' : 's'}
        </span>
        <span className="thread-summary-item">
          <span className={`dot ${runningThreads > 0 ? 'busy' : 'ok'}`} />
          {runningThreads > 0 ? `${runningThreads} running` : 'All idle'}
        </span>
        <span className="thread-summary-item">
          <Icon name="shield" size={14} /> isolated worktrees
        </span>
        <span className="spacer" />
        <button className="ghost" onClick={() => void refreshThreadsRef.current()}>
          <Icon name="refresh" size={13} /> Refresh
        </button>
      </div>

      <div className="col">
        {gitProjects.map((project) => {
          const threads = threadsByProject.get(project.id) ?? [];
          const isCreating = creatingFor === project.id;
          return (
            <section key={project.id} className="thread-project">
              <div className="thread-project-head">
                <span className="thread-project-icon"><Icon name="folder" size={14} /></span>
                <div className="grow stack">
                  <div className="row wrap">
                    <strong>{project.name}</strong>
                    {project.git.branch ? <Pill>{project.git.branch}</Pill> : null}
                    {project.git.hasUncommittedChanges ? <Pill tone="warn">dirty checkout</Pill> : null}
                    <Pill tone={threads.length > 0 ? 'accent' : 'default'}>
                      {threads.length} thread{threads.length === 1 ? '' : 's'}
                    </Pill>
                  </div>
                  <div className="mono faint thread-project-path truncate" title={project.root}>
                    {project.root}
                  </div>
                </div>
                <button onClick={() => beginCreate(project.id)}>
                  <Icon name="plus" size={13} /> New thread
                </button>
              </div>

              {isCreating ? (
                <form className="card thread-create" onSubmit={submit}>
                  <div className="thread-create-head">
                    <div>
                      <div className="card-title">Create a parallel thread</div>
                      <div className="hint">
                        A new branch and worktree are created from the base ref. Your checkout never moves.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => setCreatingFor(null)}
                      aria-label="Cancel"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                  <div className="thread-create-grid">
                    <label className="field">
                      <span className="label">Thread name</span>
                      <input
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="Fix parser edge cases"
                        maxLength={60}
                        autoFocus
                      />
                    </label>
                    <label className="field">
                      <span className="label">Base ref</span>
                      <input
                        value={baseRef}
                        onChange={(event) => setBaseRef(event.target.value)}
                        placeholder={project.git.branch ?? 'main'}
                        list={`branches-${project.id}`}
                        spellCheck={false}
                      />
                      <datalist id={`branches-${project.id}`}>
                        {branches.map((branch) => (
                          <option key={branch} value={branch} />
                        ))}
                      </datalist>
                    </label>
                  </div>
                  {formError ? <div className="hint danger-text">{formError}</div> : null}
                  <div className="row thread-create-actions">
                    <span className="hint">
                      Branch prefix <code className="inline">eva/</code> · changes stay on the new branch
                    </span>
                    <span className="spacer" />
                    <button type="button" className="ghost" onClick={() => setCreatingFor(null)}>
                      Cancel
                    </button>
                    <button type="submit" className="primary" disabled={submitting}>
                      {submitting ? <span className="spinner small" /> : <Icon name="threads" size={13} />}
                      {submitting ? 'Creating worktree…' : 'Create thread'}
                    </button>
                  </div>
                </form>
              ) : null}

              {threads.length === 0 && !isCreating ? (
                <div className="thread-empty">
                  <Icon name="threads" size={16} />
                  <span>No parallel threads yet. Start one to work on this project without blocking the checkout.</span>
                  <button className="ghost" onClick={() => beginCreate(project.id)}>Start a thread</button>
                </div>
              ) : (
                <div className="thread-grid">
                  {threads.map((thread) => {
                    const run = state.runs[thread.id];
                    const threadTasks = tasks
                      .filter((task) => task.workspaceId === thread.id)
                      .sort((a, b) => b.createdAt - a.createdAt);
                    const activeTask = threadTasks.find(
                      (task) => task.status === 'running' || task.status === 'waiting_approval'
                    );
                    const latestTask = activeTask ?? threadTasks[0];
                    const threadApprovals = state.approvals.filter(
                      (approval) => approval.workspaceId === thread.id
                    );
                    const isRunning = Boolean(run) || Boolean(activeTask);
                    const isWaiting = run?.status === 'waiting' || activeTask?.status === 'waiting_approval';
                    const changed = latestTask?.changedFiles.length ?? 0;
                    const active = thread.id === state.activeWorkspaceId;
                    return (
                      <article key={thread.id} className={`card thread-card ${active ? 'active' : ''}`}>
                        <div className="thread-card-head">
                          <span className="thread-card-icon">
                            <Icon name="threads" size={15} />
                          </span>
                          <div className="grow stack">
                            <div className="row wrap">
                              <strong className="thread-card-name">{thread.name}</strong>
                              {active ? <Pill tone="accent">active</Pill> : null}
                              {isWaiting ? (
                                <Pill tone="warn">
                                  {threadApprovals.length > 0
                                    ? `${threadApprovals.length} approval${threadApprovals.length === 1 ? '' : 's'}`
                                    : 'waiting'}
                                </Pill>
                              ) : isRunning ? (
                                <Pill tone="warn">
                                  <span className="spinner small" /> running
                                </Pill>
                              ) : latestTask ? (
                                <Pill tone={statusTone(latestTask.status)}>{latestTask.status}</Pill>
                              ) : (
                                <Pill>idle</Pill>
                              )}
                            </div>
                            <div className="thread-branch mono truncate" title={thread.worktree?.branch}>
                              <Icon name="git-branch" size={11} />
                              {thread.worktree?.branch ?? thread.git.branch ?? 'detached'}
                            </div>
                          </div>
                        </div>

                        <div className="row wrap thread-meta">
                          <Pill>base {thread.worktree?.baseRef ?? 'HEAD'}</Pill>
                          {thread.git.hasUncommittedChanges ? (
                            <Pill tone="warn">
                              <span className="dirty-mark" /> changed
                            </Pill>
                          ) : (
                            <Pill tone="ok">clean</Pill>
                          )}
                          {changed > 0 ? <Pill>{changed} file{changed === 1 ? '' : 's'}</Pill> : null}
                          {latestTask ? <span className="faint">{relativeTime(latestTask.createdAt)}</span> : null}
                        </div>

                        <p className={`thread-goal ${latestTask ? '' : 'faint'}`}>
                          {latestTask?.goal ?? 'No task yet. Open the thread and describe the work.'}
                        </p>

                        {threadApprovals.map((approval) => (
                          <div key={approval.id} className="thread-approval">
                            <span className="truncate" title={approval.title}>
                              <Icon name="shield" size={12} /> {approval.title}
                            </span>
                            <button onClick={() => void respondApproval(approval.id, true)}>Approve</button>
                            <button className="ghost" onClick={() => void respondApproval(approval.id, false)}>
                              Deny
                            </button>
                          </div>
                        ))}

                        <div className="thread-card-actions">
                          <button className="primary" onClick={() => void openThread(thread.id)}>
                            <Icon name="agent" size={13} /> Open chat
                          </button>
                          <button onClick={() => void openInWorkbench(thread.id)}>
                            <Icon name="code" size={13} /> Code
                          </button>
                          <span className="spacer" />
                          <button
                            className="danger"
                            disabled={isRunning}
                            title={isRunning ? 'Stop the agent before removing this thread' : 'Remove the worktree'}
                            onClick={() => {
                              const branch = thread.worktree?.branch ?? 'its branch';
                              if (
                                window.confirm(
                                  `Remove this worktree? The branch ${branch} is kept, but uncommitted changes in the worktree will be discarded.`
                                )
                              ) {
                                void removeThread(thread.id, false);
                              }
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
