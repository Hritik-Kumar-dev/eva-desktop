import React, { useEffect, useState } from 'react';
import type { TaskEventRecord } from '@eva/shared';
import { useApp } from '../../store.js';
import { Empty, PageHeader, Pill, relativeTime } from '../../components.js';
import { rpc } from '../../services/ipc.js';

export function TasksView(): JSX.Element {
  const { state, refreshTasks } = useApp();
  const [selected, setSelected] = useState<string | undefined>(state.activeTaskId);
  const [events, setEvents] = useState<TaskEventRecord[]>([]);
  const [error, setError] = useState<string>('');

  const task = state.tasks.find((item) => item.id === selected);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    void rpc('task.get', { taskId: selected })
      .then((result) => {
        if (!cancelled) {
          setEvents(result.events);
          setError('');
        }
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [selected, state.tasks]);

  return (
    <div className="page">
      <PageHeader
        eyebrow="Execution journal"
        title="Task history"
        description="Every request is journaled with tool calls, approvals, changed files, and verification evidence."
        actions={<button onClick={() => void refreshTasks()}>Refresh</button>}
      />

      {state.tasks.length === 0 ? (
        <Empty
          icon="history"
          title="No tasks yet"
          body="Send a request from Chat and its execution history will appear here. Tasks retain their goal, status, and verification result."
        />
      ) : (
        <div className="tasks-layout">
          <div className="list tasks-list">
            {state.tasks.map((item) => (
              <button
                key={item.id}
                className={`list-item ${item.id === selected ? 'active' : ''}`}
                onClick={() => setSelected(item.id)}
              >
                <Pill
                  tone={
                    item.status === 'completed'
                      ? 'ok'
                      : item.status === 'failed'
                        ? 'bad'
                        : item.status === 'unverified'
                          ? 'warn'
                          : 'default'
                  }
                >
                  {item.status}
                </Pill>
                <div className="grow">
                  <div className="name truncate">{item.goal}</div>
                  <div className="meta">
                    {relativeTime(item.createdAt)} · {item.changedFiles.length} file(s) changed
                    {item.verification ? ` · ${item.verification.verified ? 'verified' : 'unverified'}` : ''}
                  </div>
                </div>
              </button>
            ))}
          </div>

          {task ? (
            <div className="card task-detail">
              <div className="task-detail-head">
                <div>
                  <div className="eyebrow">Task detail</div>
                  <div className="task-detail-goal">{task.goal}</div>
                </div>
                <Pill
                  tone={
                    task.status === 'completed'
                      ? 'ok'
                      : task.status === 'failed'
                        ? 'bad'
                        : task.status === 'unverified'
                          ? 'warn'
                          : 'default'
                  }
                >
                  {task.status}
                </Pill>
              </div>
              <div className="stack">
                <div className="mono faint" style={{ fontSize: 11 }}>{task.id}</div>
                {task.summary ? <div className="muted">{task.summary}</div> : null}
                {task.error ? <div style={{ color: 'var(--danger)' }}>{task.error}</div> : null}
                {task.verification ? (
                  <div className="row">
                    <Pill tone={task.verification.verified ? 'ok' : 'warn'}>
                      {task.verification.verified ? 'verified' : 'unverified'}
                    </Pill>
                    <span className="hint">{task.verification.reason}</span>
                  </div>
                ) : null}
                {task.changedFiles.length > 0 ? (
                  <div className="hint mono">changed: {task.changedFiles.join(', ')}</div>
                ) : null}
              </div>

              <div className="divider" />
              <div className="task-events-head">
                <div className="label">Events</div>
                <span className="pill">{events.length}</span>
              </div>
              {error ? <div style={{ color: 'var(--danger)' }}>{error}</div> : null}
              {events.length === 0 ? (
                <div className="hint">No events recorded.</div>
              ) : (
                <table className="plain task-events">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Event</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((event) => (
                      <tr key={event.id}>
                        <td className="faint mono" style={{ whiteSpace: 'nowrap' }}>{relativeTime(event.at)}</td>
                        <td className="mono">{event.kind}</td>
                        <td className="muted" style={{ wordBreak: 'break-word' }}>
                          {summarise(event.payload)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function summarise(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return String(payload ?? '');
  const value = payload as Record<string, unknown>;
  if (typeof value.name === 'string') {
    const ok = value.ok === true ? 'ok' : value.ok === false ? 'failed' : '';
    const summary = typeof value.summary === 'string' ? value.summary : '';
    return [value.name, ok, summary].filter(Boolean).join(' · ');
  }
  if (typeof value.message === 'string') return value.message;
  if (typeof value.reason === 'string') return value.reason;
  return JSON.stringify(payload).slice(0, 240);
}
