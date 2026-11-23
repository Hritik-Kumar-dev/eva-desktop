import React from 'react';
import { useApp, type Nav } from './store.js';
import { StatusDot } from './components.js';
import { ChatView } from './features/chat/ChatView.js';
import { ProjectsView } from './features/projects/ProjectsView.js';
import { TasksView } from './features/tasks/TasksView.js';
import { GitHubView } from './features/github/GitHubView.js';
import { SettingsView } from './features/settings/SettingsView.js';
import { OnboardingView } from './features/onboarding/OnboardingView.js';

const NAV: Array<{ id: Nav; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'projects', label: 'Projects' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'github', label: 'GitHub' },
  { id: 'settings', label: 'Settings' },
];

const TITLES: Record<Nav, string> = {
  chat: 'Chat',
  projects: 'Projects',
  tasks: 'Tasks',
  github: 'GitHub',
  settings: 'Settings',
};

export function App(): JSX.Element {
  const { state, setNav, dismiss } = useApp();

  if (!state.shellPresent) {
    return (
      <div className="onboarding">
        <div className="card onboarding-card">
          <h2 className="page-title">Desktop shell required</h2>
          <p className="muted">
            This is the Vite development server without Tauri, so the local runtime and keyring are unavailable.
            Launch the app with <code className="inline">bun run desktop:tauri dev</code>.
          </p>
          {state.error ? <div className="hint" style={{ color: 'var(--danger)' }}>{state.error}</div> : null}
        </div>
      </div>
    );
  }

  if (state.booting) {
    return (
      <div className="onboarding">
        <div className="row">
          <span className="spinner" />
          <span className="muted">Starting the local runtime…</span>
        </div>
      </div>
    );
  }

  if (!state.auth.authenticated || !state.settings?.onboardingComplete) {
    return (
      <>
        <OnboardingView />
        {state.error ? <ErrorToast message={state.error} onDismiss={dismiss} /> : null}
      </>
    );
  }

  const runningTasks = state.tasks.filter(
    (task) => task.status === 'running' || task.status === 'waiting_approval'
  ).length;
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">E</div>
          <div>
            <div className="brand-name">EVA</div>
            <div className="brand-sub">local agent</div>
          </div>
        </div>

        {NAV.map((item) => (
          <button
            key={item.id}
            className={`nav-item ${state.nav === item.id ? 'active' : ''}`}
            onClick={() => setNav(item.id)}
          >
            <span>{item.label}</span>
            {item.id === 'tasks' && runningTasks > 0 ? <span className="nav-count">{runningTasks}</span> : null}
            {item.id === 'chat' && state.approvals.length > 0 ? (
              <span className="nav-count">{state.approvals.length}</span>
            ) : null}
          </button>
        ))}

        <div className="sidebar-foot">
          <div className="status-line">
            <StatusDot status={state.busy ? 'busy' : state.status?.running ? 'ok' : 'bad'} />
            <span>{state.busy ? 'Eva is working' : state.status?.running ? 'Runtime ready' : 'Runtime stopped'}</span>
          </div>
          {state.status && state.status.restarts > 0 ? (
            <div className="status-line faint">restarted {state.status.restarts}×</div>
          ) : null}
          <div className="status-line">
            <span className="truncate" title={state.auth.user?.login}>
              {state.auth.user?.login ? `@${state.auth.user.login}` : 'signed out'}
            </span>
          </div>
          {state.runtime ? <div className="status-line faint">v{state.runtime.version}</div> : null}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <h1>{TITLES[state.nav]}</h1>
          {workspace ? (
            <button className="ghost mono" style={{ fontSize: 11 }} onClick={() => setNav('projects')}>
              {workspace.name}
            </button>
          ) : (
            <button className="ghost" onClick={() => setNav('projects')}>
              Choose project
            </button>
          )}
          <span className="spacer" />
          {state.model ? <span className="pill accent">{state.model.model}</span> : null}
          <span className="pill">{state.settings?.autonomy ?? 'balanced'}</span>
          {state.approvals.length > 0 ? <span className="pill warn">{state.approvals.length} approval(s)</span> : null}
        </header>

        <div className="content">
          {state.nav === 'chat' ? <ChatView /> : null}
          {state.nav === 'projects' ? <ProjectsView /> : null}
          {state.nav === 'tasks' ? <TasksView /> : null}
          {state.nav === 'github' ? <GitHubView /> : null}
          {state.nav === 'settings' ? <SettingsView /> : null}
        </div>
      </main>

      {state.error ? <ErrorToast message={state.error} onDismiss={dismiss} /> : null}
      {state.notice ? <ErrorToast message={state.notice} onDismiss={dismiss} tone="notice" /> : null}
    </div>
  );
}

function ErrorToast({
  message,
  onDismiss,
  tone = 'error',
}: {
  message: string;
  onDismiss: () => void;
  tone?: 'error' | 'notice';
}): JSX.Element {
  return (
    <div className="toast" style={tone === 'notice' ? { background: '#101a12', borderColor: '#254a30', color: '#c8f3d5' } : undefined}>
      <div className="grow">{message}</div>
      <button onClick={onDismiss} aria-label="Dismiss">
        ×
      </button>
    </div>
  );
}
