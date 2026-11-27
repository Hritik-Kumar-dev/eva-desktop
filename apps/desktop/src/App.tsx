import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp, type Nav } from './store.js';
import { BrandMark, Icon, type IconName } from './components/Icon.js';
import { StatusDot } from './components.js';
import { ChatView } from './features/chat/ChatView.js';
import { ProjectsView } from './features/projects/ProjectsView.js';
import { TasksView } from './features/tasks/TasksView.js';
import { GitHubView } from './features/github/GitHubView.js';
import { ChangesView } from './features/changes/ChangesView.js';
import { PullRequestsView } from './features/pull-requests/PullRequestsView.js';
import { Workbench } from './features/workbench/Workbench.js';
import { SettingsView } from './features/settings/SettingsView.js';
import { OnboardingView } from './features/onboarding/OnboardingView.js';

interface NavEntry {
  id: Nav;
  label: string;
  icon: IconName;
}

const NAV_GROUPS: Array<{ label: string; items: NavEntry[] }> = [
  {
    label: 'Agent',
    items: [
      { id: 'chat', label: 'Chat', icon: 'agent' },
      { id: 'tasks', label: 'History', icon: 'history' },
      { id: 'changes', label: 'Changes', icon: 'diff' },
    ],
  },
  {
    label: 'Code',
    items: [
      { id: 'files', label: 'Explorer', icon: 'files' },
      { id: 'source-control', label: 'Source control', icon: 'git-branch' },
      { id: 'pull-requests', label: 'Pull requests', icon: 'git-pull-request' },
    ],
  },
  {
    label: 'Workspace',
    items: [
      { id: 'projects', label: 'Projects', icon: 'folder' },
      { id: 'github', label: 'GitHub', icon: 'github' },
    ],
  },
];

const TITLES: Record<Nav, string> = {
  chat: 'Chat',
  files: 'Explorer',
  'source-control': 'Source control',
  'pull-requests': 'Pull requests',
  changes: 'Changes',
  projects: 'Projects',
  tasks: 'Task history',
  github: 'GitHub',
  settings: 'Settings',
};

const NAV_ITEMS = NAV_GROUPS.flatMap((group) => group.items);

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem('eva.shell.collapsed') === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    window.localStorage.setItem('eva.shell.collapsed', value ? '1' : '0');
  } catch {
    // The shell still works when localStorage is unavailable.
  }
}

export function App(): JSX.Element {
  const { state, dismiss } = useApp();

  if (!state.shellPresent) {
    return (
      <div className="onboarding">
        <div className="card onboarding-card">
          <div className="brand brand-centered">
            <BrandMark size="large" />
            <div className="brand-name">EVA</div>
          </div>
          <h2 className="page-title">Desktop shell required</h2>
          <p className="muted">
            This is the Vite development server without Tauri, so the local runtime and keyring are unavailable.
            Launch the app with <code className="inline">bun run desktop:tauri dev</code>.
          </p>
          {state.error ? <div className="hint danger-text">{state.error}</div> : null}
        </div>
      </div>
    );
  }

  if (state.booting) {
    return (
      <div className="boot-screen">
        <div className="boot-brand">
          <BrandMark size="large" />
          <div>
            <div className="brand-name">EVA</div>
            <div className="brand-sub">local development agent</div>
          </div>
        </div>
        <div className="boot-progress"><span /></div>
        <div className="muted boot-label"><span className="spinner small" /> Starting the local runtime…</div>
      </div>
    );
  }

  if (!state.auth.authenticated || !state.settings?.onboardingComplete) {
    return (
      <>
        <OnboardingView />
        {state.error ? <Toast message={state.error} onDismiss={dismiss} /> : null}
      </>
    );
  }

  return <DesktopShell />;
}

function DesktopShell(): JSX.Element {
  const {
    state,
    setNav,
    dismiss,
    selectWorkspace,
    clearMessages,
    startQuickChat,
    openConversation,
    addWorkspace,
  } = useApp();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => writeCollapsed(collapsed), [collapsed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
      }
      if (event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setCollapsed((value) => !value);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const runningTasks = state.tasks.filter(
    (task) => task.status === 'running' || task.status === 'waiting_approval'
  ).length;
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  const conversations = useMemo(
    () =>
      state.conversations
        .filter((conversation) => !workspace || !conversation.workspaceId || conversation.workspaceId === workspace.id)
        .slice(0, 6),
    [state.conversations, workspace]
  );
  const model = state.model?.model ?? state.settings?.roles.main?.model;
  const quickActive = Boolean(state.quickWorkspace && state.activeWorkspaceId === state.quickWorkspace.id);
  const isCodeView = state.nav === 'files' || state.nav === 'source-control';

  const newTask = () => {
    if (state.busy) return;
    clearMessages();
    setNav('chat');
  };

  return (
    <>
      <div className={`app ${collapsed ? 'sidebar-collapsed' : ''}`}>
        <aside className="sidebar" aria-label="Primary navigation">
          <div className="sidebar-brand">
            <button className="brand-button" onClick={() => setNav('chat')} title="EVA home">
              <BrandMark />
              {!collapsed ? (
                <span className="brand-copy">
                  <span className="brand-name">EVA</span>
                  <span className="brand-sub">developer agent</span>
                </span>
              ) : null}
            </button>
            <button
              className="icon-button sidebar-collapse"
              onClick={() => setCollapsed((value) => !value)}
              title={collapsed ? 'Expand sidebar (Ctrl/Cmd+Shift+B)' : 'Collapse sidebar (Ctrl/Cmd+Shift+B)'}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <Icon name={collapsed ? 'chevron-right' : 'chevron-left'} size={15} />
            </button>
          </div>

          <div className="sidebar-actions">
            <button
              className="new-task-button"
              onClick={newTask}
              disabled={state.busy}
              title={state.busy ? 'Wait for the current task to finish' : 'New task'}
            >
              <Icon name="plus" size={15} />
              {!collapsed ? <span>New task</span> : null}
            </button>
            <button
              className="sidebar-quick"
              onClick={() => void startQuickChat()}
              disabled={state.busy}
              title="Open a chat without a project"
            >
              <Icon name="spark" size={14} />
              {!collapsed ? <span>Empty chat</span> : null}
            </button>
            <button
              className="sidebar-search"
              onClick={() => setPaletteOpen(true)}
              title="Search and jump (Ctrl/Cmd+K)"
            >
              <Icon name="search" size={14} />
              {!collapsed ? (
                <>
                  <span>Search or jump to…</span>
                  <kbd>⌘K</kbd>
                </>
              ) : null}
            </button>
          </div>

          {!collapsed && workspace ? (
            <button className="sidebar-workspace" onClick={() => setNav('projects')} title={workspace.root}>
              <span className="sidebar-workspace-icon"><Icon name="folder-open" size={15} /></span>
              <span className="sidebar-workspace-copy">
                <span className="sidebar-workspace-label">Current project</span>
                <span className="sidebar-workspace-name truncate">{workspace.name}</span>
              </span>
              <Icon name="chevron-down" size={12} className="sidebar-workspace-caret" />
            </button>
          ) : null}

          <nav className="sidebar-nav">
            {NAV_GROUPS.map((group) => (
              <div className="nav-group" key={group.label}>
                {!collapsed ? <div className="nav-group-label">{group.label}</div> : null}
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    className={`nav-item ${state.nav === item.id ? 'active' : ''}`}
                    onClick={() => setNav(item.id)}
                    title={collapsed ? item.label : undefined}
                    aria-current={state.nav === item.id ? 'page' : undefined}
                  >
                    <Icon name={item.icon} size={16} />
                    {!collapsed ? <span className="nav-label">{item.label}</span> : null}
                    {item.id === 'tasks' && runningTasks > 0 ? (
                      <span className="nav-count">{runningTasks}</span>
                    ) : null}
                    {item.id === 'chat' && state.approvals.length > 0 ? (
                      <span className="nav-count warn">{state.approvals.length}</span>
                    ) : null}
                    {!collapsed && item.id === 'changes' && state.fileChanges.length > 0 ? (
                      <span className="nav-count">{state.fileChanges.length}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            ))}
          </nav>

          {!collapsed ? (
            <section className="sidebar-recent" aria-label="Recent conversations">
              <div className="sidebar-section-head">
                <span>Recent</span>
                <button className="icon-button" onClick={newTask} disabled={state.busy} title="New task" aria-label="New task">
                  <Icon name="plus" size={13} />
                </button>
              </div>
              {conversations.length === 0 ? (
                <div className="sidebar-empty">No conversations yet</div>
              ) : (
                conversations.map((conversation) => (
                  <button
                    key={conversation.id}
                    className={`recent-item ${conversation.id === state.conversationId ? 'active' : ''}`}
                    onClick={() => void openConversation(conversation.id)}
                    title={conversation.title}
                  >
                    <Icon name="agent" size={13} />
                    <span className="truncate">{conversation.title || 'Untitled task'}</span>
                  </button>
                ))
              )}
            </section>
          ) : null}

          <div className="sidebar-foot">
            <button className="account-button" onClick={() => setNav('settings')} title="Account and settings">
              <span className="account-avatar">
                {state.auth.user?.login?.slice(0, 1).toUpperCase() ?? '?'}
              </span>
              {!collapsed ? (
                <span className="account-copy">
                  <span className="account-name truncate">{state.auth.user?.login ?? 'signed out'}</span>
                  <span className="account-sub">Account & settings</span>
                </span>
              ) : null}
              <Icon name="settings" size={15} className="account-settings" />
            </button>
            <div className="status-line" title={state.status?.running ? 'Local runtime ready' : 'Runtime stopped'}>
              <StatusDot status={state.busy ? 'busy' : state.status?.running ? 'ok' : 'bad'} />
              {!collapsed ? (
                <span className="truncate">
                  {state.busy ? 'Eva is working' : state.status?.running ? 'Runtime ready' : 'Runtime stopped'}
                </span>
              ) : null}
              {!collapsed && state.status && state.status.restarts > 0 ? (
                <span className="faint">· {state.status.restarts}×</span>
              ) : null}
            </div>
          </div>
        </aside>

        <main className="main">
          <header className="topbar">
            {collapsed ? (
              <button
                className="icon-button topbar-sidebar-toggle"
                onClick={() => setCollapsed(false)}
                title="Expand sidebar"
                aria-label="Expand sidebar"
              >
                <Icon name="panel" size={16} />
              </button>
            ) : null}
            <div className="topbar-breadcrumb">
              <span className="breadcrumb-root">EVA</span>
              <Icon name="chevron-right" size={12} />
              <span className="breadcrumb-current">{TITLES[state.nav]}</span>
            </div>
            {quickActive ? (
              <span className="workspace-switcher empty">
                <Icon name="spark" size={14} /> No project
              </span>
            ) : workspace ? (
              <div className="workspace-switcher">
                <Icon name="folder" size={14} />
                <select
                  value={state.activeWorkspaceId ?? ''}
                  onChange={(event) => {
                    if (event.target.value) void selectWorkspace(event.target.value);
                  }}
                  aria-label="Active project"
                >
                  {state.workspaces.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
                {workspace.git.isRepository ? (
                  <span className="branch-label">
                    <Icon name="git-branch" size={12} />
                    {workspace.git.branch ?? 'detached'}
                    {workspace.git.hasUncommittedChanges ? <span className="dirty-mark" title="Uncommitted changes" /> : null}
                  </span>
                ) : null}
              </div>
            ) : (
              <button className="workspace-switcher empty" onClick={() => void addWorkspace()}>
                <Icon name="folder" size={14} /> Choose project
              </button>
            )}
            <span className="spacer" />
            {model ? <span className="topbar-model" title="Active coding model">{model}</span> : null}
            <span className="topbar-status">
              <StatusDot status={state.busy ? 'busy' : 'ok'} />
              {state.busy ? 'Working' : 'Ready'}
            </span>
            {state.approvals.length > 0 ? (
              <span className="pill warn">{state.approvals.length} approval{state.approvals.length === 1 ? '' : 's'}</span>
            ) : null}
            <button
              className="icon-button"
              onClick={() => setNav(isCodeView ? 'chat' : 'files')}
              title={isCodeView ? 'Back to chat' : 'Open code workspace'}
              aria-label={isCodeView ? 'Back to chat' : 'Open code workspace'}
            >
              <Icon name={isCodeView ? 'agent' : 'code'} size={16} />
            </button>
            <button
              className="icon-button"
              onClick={() => setPaletteOpen(true)}
              title="Search and jump (Ctrl/Cmd+K)"
              aria-label="Search and jump"
            >
              <Icon name="command" size={16} />
            </button>
          </header>

          <div className={`content ${isCodeView ? 'workbench-content' : ''}`}>
            {state.nav === 'chat' ? <ChatView /> : null}
            {isCodeView ? (
              <Workbench mode={state.nav === 'source-control' ? 'source-control' : 'explorer'} />
            ) : null}
            {state.nav === 'pull-requests' ? <PullRequestsView /> : null}
            {state.nav === 'changes' ? <ChangesView /> : null}
            {state.nav === 'projects' ? <ProjectsView /> : null}
            {state.nav === 'tasks' ? <TasksView /> : null}
            {state.nav === 'github' ? <GitHubView /> : null}
            {state.nav === 'settings' ? <SettingsView /> : null}
          </div>
        </main>
      </div>

      {state.error ? <Toast message={state.error} onDismiss={dismiss} /> : null}
      {state.notice ? <Toast message={state.notice} onDismiss={dismiss} tone="notice" /> : null}
      {paletteOpen ? (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onNavigate={(nav) => {
            setNav(nav);
            setPaletteOpen(false);
          }}
          onWorkspace={(id) => {
            void selectWorkspace(id);
            setPaletteOpen(false);
          }}
          onConversation={(id) => {
            void openConversation(id);
            setPaletteOpen(false);
          }}
          onNewTask={() => {
            newTask();
            setPaletteOpen(false);
          }}
          onQuickChat={() => {
            void startQuickChat();
            setPaletteOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  icon: IconName;
  group: string;
  run: () => void;
}

function CommandPalette({
  onClose,
  onNavigate,
  onWorkspace,
  onConversation,
  onNewTask,
  onQuickChat,
}: {
  onClose: () => void;
  onNavigate: (nav: Nav) => void;
  onWorkspace: (id: string) => void;
  onConversation: (id: string) => void;
  onNewTask: () => void;
  onQuickChat: () => void;
}): JSX.Element {
  const { state } = useApp();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const items = useMemo<PaletteItem[]>(() => {
    const navItems: PaletteItem[] = NAV_ITEMS.map((item) => ({
      id: `nav-${item.id}`,
      label: item.label,
      hint: 'Navigate',
      icon: item.icon,
      group: 'Navigation',
      run: () => onNavigate(item.id),
    }));
    const conversations: PaletteItem[] = state.conversations.slice(0, 20).map((conversation) => ({
      id: `conversation-${conversation.id}`,
      label: conversation.title || 'Untitled task',
      hint: 'Conversation',
      icon: 'agent',
      group: 'Conversations',
      run: () => onConversation(conversation.id),
    }));
    const workspaces: PaletteItem[] = state.workspaces.map((workspace) => ({
      id: `workspace-${workspace.id}`,
      label: workspace.name,
      hint: workspace.root,
      icon: 'folder',
      group: 'Projects',
      run: () => onWorkspace(workspace.id),
    }));
    return [
      {
        id: 'new-task',
        label: 'New task',
        hint: 'Start a new conversation in the active project',
        icon: 'plus',
        group: 'Actions',
        run: onNewTask,
      },
      {
        id: 'quick-chat',
        label: 'Empty chat',
        hint: 'Chat without opening a project',
        icon: 'spark',
        group: 'Actions',
        run: onQuickChat,
      },
      ...navItems,
      ...workspaces,
      ...conversations,
    ];
  }, [state.conversations, state.workspaces, onNavigate, onWorkspace, onConversation, onNewTask, onQuickChat]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => `${item.label} ${item.hint ?? ''} ${item.group}`.toLowerCase().includes(needle));
  }, [items, query]);

  useEffect(() => setActive(0), [query]);

  const select = (item: PaletteItem | undefined) => {
    if (!item) return;
    item.run();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((value) => Math.min(filtered.length - 1, value + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((value) => Math.max(0, value - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      select(filtered[active]);
    }
  };

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search and jump" onMouseDown={(event) => event.stopPropagation()}>
        <div className="palette-input-wrap">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search files, tasks, projects, or commands…"
            spellCheck={false}
            aria-label="Search and jump"
          />
          <kbd>esc</kbd>
        </div>
        <div className="palette-results">
          {filtered.length === 0 ? (
            <div className="palette-empty">No matching commands or projects.</div>
          ) : (
            filtered.map((item, index) => {
              const showGroup = index === 0 || filtered[index - 1]!.group !== item.group;
              return (
                <React.Fragment key={item.id}>
                  {showGroup ? <div className="palette-group">{item.group}</div> : null}
                  <button
                    className={`palette-item ${index === active ? 'active' : ''}`}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => select(item)}
                  >
                    <span className="palette-icon"><Icon name={item.icon} size={15} /></span>
                    <span className="palette-copy">
                      <span className="palette-label">{item.label}</span>
                      {item.hint ? <span className="palette-hint truncate">{item.hint}</span> : null}
                    </span>
                    {index === active ? <Icon name="chevron-right" size={13} /> : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
        <div className="palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
          <span><kbd>↵</kbd> open</span>
          <span><kbd>esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}

function Toast({
  message,
  onDismiss,
  tone = 'error',
}: {
  message: string;
  onDismiss: () => void;
  tone?: 'error' | 'notice';
}): JSX.Element {
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, 6500);
    return () => window.clearTimeout(timer);
  }, [message, onDismiss]);

  return (
    <div className={`toast ${tone}`} role="status" aria-live="polite">
      <span className="toast-icon">
        <Icon name={tone === 'notice' ? 'check' : 'alert'} size={16} />
      </span>
      <div className="toast-message">{message}</div>
      <button className="icon-button" onClick={onDismiss} aria-label="Dismiss notification">
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
