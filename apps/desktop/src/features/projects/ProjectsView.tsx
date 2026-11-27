import React from 'react';
import { useApp } from '../../store.js';
import { Empty, PageHeader, Pill, relativeTime } from '../../components.js';

export function ProjectsView(): JSX.Element {
  const { state, addWorkspace, selectWorkspace, inspectWorkspace, setNav } = useApp();

  const tasksFor = (workspaceId: string) => state.tasks.filter((task) => task.workspaceId === workspaceId);

  return (
    <div className="page">
      <PageHeader
        eyebrow="Local workspaces"
        title="Projects"
        description="Eva only reads and writes inside these approved directories. Add a repository or working folder to grant access; nothing is uploaded."
        actions={<button className="primary" onClick={() => void addWorkspace()}>Add project</button>}
      />

      {state.workspaces.length === 0 ? (
        <Empty
          icon="folder"
          title="No projects yet"
          body="Select a local repository or working directory to get started. The runtime will detect languages, test commands, and Git state."
          action={<button className="primary" onClick={() => void addWorkspace()}>Select project</button>}
        />
      ) : (
        <div className="col">
          {state.workspaces.map((workspace) => {
            const tasks = tasksFor(workspace.id);
            const running = tasks.filter((task) => task.status === 'running' || task.status === 'waiting_approval');
            return (
              <div key={workspace.id} className={`card project-card ${workspace.id === state.activeWorkspaceId ? 'active' : ''}`}>
                <div className="row" style={{ alignItems: 'flex-start' }}>
                  <div className="grow stack">
                    <div className="row">
                      <strong>{workspace.name}</strong>
                      {workspace.id === state.activeWorkspaceId ? <Pill tone="accent">active</Pill> : null}
                      {running.length > 0 ? <Pill tone="warn">{running.length} running</Pill> : null}
                    </div>
                    <div className="mono faint" style={{ fontSize: 11 }}>{workspace.root}</div>
                    <div className="row wrap" style={{ marginTop: 4 }}>
                      {workspace.git.isRepository ? (
                        <Pill>{workspace.git.branch ?? 'detached'}{workspace.git.hasUncommittedChanges ? ' · dirty' : ''}</Pill>
                      ) : (
                        <Pill tone="warn">not a git repo</Pill>
                      )}
                      {workspace.project.languages.map((language) => (
                        <Pill key={language}>{language}</Pill>
                      ))}
                      <Pill>{workspace.project.testCommands.length} test command(s)</Pill>
                    </div>
                    <div className="hint" style={{ marginTop: 6 }}>
                      Tests: {workspace.project.testCommands.join(' | ') || 'not detected'} · Instructions:{' '}
                      {workspace.project.instructionFiles.join(', ') || 'none'}
                    </div>
                  </div>
                  <div className="col" style={{ justifyContent: 'flex-start' }}>
                    <button
                      className="primary"
                      onClick={() => {
                        void selectWorkspace(workspace.id);
                        setNav('chat');
                      }}
                    >
                      Open
                    </button>
                    <button onClick={() => void inspectWorkspace(workspace.id)}>Refresh git</button>
                  </div>
                </div>

                {tasks.length > 0 ? (
                  <>
                    <div className="divider" />
                    <div className="label" style={{ marginBottom: 6 }}>Recent tasks</div>
                    <div className="stack">
                      {tasks.slice(0, 4).map((task) => (
                        <div key={task.id} className="row">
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
                          <span className="grow truncate muted">{task.goal}</span>
                          <span className="faint mono" style={{ fontSize: 10.5 }}>{relativeTime(task.createdAt)}</span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
