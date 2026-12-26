import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp, type Nav } from './store.js';
import { BrandMark, Icon, type IconName } from './components/Icon.js';
import { StatusDot } from './components.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { WorkspaceTools } from './features/tools/WorkspaceTools.js';
import { ChatView } from './features/chat/ChatView.js';
import { ThreadsView } from './features/threads/ThreadsView.js';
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
      { id: 'threads', label: 'Threads', icon: 'threads' },
      { id: 'tasks', label: 'History', icon: 'history' },
      { id: 'changes', label: 'Changes', icon: 'diff' },
    ],
  },
  {
    label: 'Code',
    items: [
      { id: 'browser', label: 'Browser', icon: 'search' },
      { id: 'terminal', label: 'Terminal', icon: 'terminal' },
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
  browser: 'Browser',
  terminal: 'Terminal',
  threads: 'Threads',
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
const PRIMARY_NAV = new Set<Nav>(['chat', 'threads', 'browser', 'terminal', 'tasks', 'projects']);
const PRIMARY_ITEMS = NAV_ITEMS.filter((item) => PRIMARY_NAV.has(item.id));
const MORE_ITEMS = NAV_ITEMS.filter((item) => !PRIMARY_NAV.has(item.id));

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

function readSidebarWidth(): number {
  try {
    const value = Number(window.localStorage.getItem('eva.shell.sidebarWidth'));
    return Number.isFinite(value) && value > 0 ? Math.min(360, Math.max(196, value)) : 232;
  } catch {
    return 232;
  }
}

function writeSidebarWidth(value: number): void {
  try {
    window.localStorage.setItem('eva.shell.sidebarWidth', String(value));
  } catch {
    // The shell still works when localStorage is unavailable.
  }
}

function readClosedGroups(): Set<string> {
  try {
    const value = JSON.parse(window.localStorage.getItem('eva.shell.closedGroups') ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeClosedGroups(value: Set<string>): void {
  try {
    window.localStorage.setItem('eva.shell.closedGroups', JSON.stringify([...value]));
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
            Launch the app with <code className="inline">bun run desktop:tauri:dev</code>.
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

  if (!state.settings?.onboardingComplete) {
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
  const { state, setNav, dismiss, selectWorkspace, clearMessages, startQuickChat,
    openConversation, openThread, deleteConversation } = useApp();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [closedGroups, setClosedGroups] = useState<Set<string>>(readClosedGroups);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => writeCollapsed(collapsed), [collapsed]);
  useEffect(() => writeSidebarWidth(sidebarWidth), [sidebarWidth]);
  useEffect(() => writeClosedGroups(closedGroups), [closedGroups]);

  const startSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    document.body.classList.add('panel-resizing');
    const move = (moveEvent: PointerEvent) => {
      setSidebarWidth(Math.min(360, Math.max(196, Math.round(startWidth + moveEvent.clientX - startX))));
    };
    const stop = () => {
      document.body.classList.remove('panel-resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      // Ctrl+K and friends belong to the shell while the terminal has focus.
      if (event.ctrlKey && (event.target as HTMLElement | null)?.closest?.('.xterm')) return;
      if (event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); }
      if (event.shiftKey && event.key.toLowerCase() === 'b') { event.preventDefault(); setCollapsed((value) => !value); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const workspace = [...state.workspaces, ...state.worktreeThreads, ...(state.quickWorkspace ? [state.quickWorkspace] : [])]
    .find((item) => item.id === state.activeWorkspaceId);
  const isCodeView = state.nav === 'files' || state.nav === 'source-control';
  const activeConversation = state.conversations.find((conversation) => conversation.id === state.conversationId);
  const headerTitle =
    state.nav === 'chat'
      ? activeConversation?.title ?? (workspace ? 'New conversation' : 'Chat')
      : TITLES[state.nav];
  const activeAgentId = state.agentId || state.settings?.agentId || 'native';
  const activeAgent = state.agents.find((agent) => agent.id === activeAgentId);
  const agentName = activeAgent?.name ?? (activeAgentId === 'native' ? 'EVA Native' : 'Agent');
  const headerStatus = state.busy ? 'Working' : state.status?.running ? 'Ready' : 'Offline';
  const projectGroups = useMemo(() => {
    const workspaces = [...state.workspaces, ...state.worktreeThreads, ...(state.quickWorkspace ? [state.quickWorkspace] : [])];
    const groups = new Map<string, { id: string; name: string; chats: typeof state.conversations }>();
    for (const chat of state.conversations) {
      const workspace = workspaces.find((item) => item.id === chat.workspaceId);
      const parent = workspace?.worktree ? workspaces.find((item) => item.id === workspace.worktree?.parentId) : workspace;
      const id = parent?.id ?? chat.workspaceId;
      if (!groups.has(id)) groups.set(id, { id, name: parent?.name ?? 'Archived project', chats: [] });
      groups.get(id)!.chats.push(chat);
    }
    return [...groups.values()];
  }, [state.workspaces, state.worktreeThreads, state.quickWorkspace, state.conversations]);
  const renderNavItem = (item: NavEntry) => (
    <button key={item.id} className={`nav-item ${state.nav === item.id ? 'active' : ''}`}
      onClick={() => setNav(item.id)} title={item.label} aria-label={item.label}
      aria-current={state.nav === item.id ? 'page' : undefined}>
      <Icon name={item.icon} size={16} />{!collapsed ? <span className="nav-label">{item.label}</span> : null}
      {item.id === 'threads' && Object.keys(state.runs).length > 0 ? <span className="nav-count">{Object.keys(state.runs).length}</span> : null}
      {item.id === 'changes' && state.fileChanges.length > 0 ? <span className="nav-count">{state.fileChanges.length}</span> : null}
    </button>
  );
  const showMore = collapsed || moreOpen || !PRIMARY_NAV.has(state.nav) && state.nav !== 'settings';
  const newTask = () => { if (!state.busy) { clearMessages(); setNav('chat'); } };

  return (
    <>
      <div
        className={`app ${collapsed ? 'sidebar-collapsed' : ''}`}
        style={collapsed ? undefined : { gridTemplateColumns: `${sidebarWidth}px minmax(0, 1fr)` }}
      >
        <aside className="sidebar" aria-label="Primary navigation">
          <div className="sidebar-brand">
            <button className="brand-button" onClick={() => setNav('chat')} aria-label="Eva home">
              <BrandMark />{!collapsed ? <span className="brand-name">Eva</span> : null}
            </button>
            <button className="icon-button sidebar-collapse" onClick={() => setCollapsed(!collapsed)}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
              <Icon name={collapsed ? 'chevron-right' : 'chevron-left'} size={15} />
            </button>
          </div>
          <div className="sidebar-actions">
            <button className="new-task-button" onClick={newTask} disabled={state.busy} title="New chat">
              <Icon name="plus" size={15} />{!collapsed ? 'New chat' : null}
            </button>
          </div>
          <nav className="sidebar-nav">
            <div className="nav-group">
              {PRIMARY_ITEMS.map(renderNavItem)}
              {!collapsed ? (
                <button className="nav-item nav-more" onClick={() => setMoreOpen(!showMore)} aria-expanded={showMore}>
                  <Icon name={showMore ? 'chevron-down' : 'chevron-right'} size={16} />
                  <span className="nav-label">More</span>
                  {!showMore && state.fileChanges.length > 0 ? <span className="nav-count">{state.fileChanges.length}</span> : null}
                </button>
              ) : null}
              {showMore ? MORE_ITEMS.map(renderNavItem) : null}
            </div>
          </nav>
          {!collapsed ? (
            <section className="sidebar-recent" aria-label="Recent conversations">
              <div className="sidebar-section-head"><span>Recent chats</span></div>
              {state.conversations.length === 0 ? <div className="sidebar-empty">Your conversations appear here.</div> : null}
              {projectGroups.map((group) => (
                <details
                  className="recent-project"
                  key={group.id}
                  open={!closedGroups.has(group.id)}
                  onToggle={(event) => {
                    const open = event.currentTarget.open;
                    setClosedGroups((prev) => {
                      if (open === !prev.has(group.id)) return prev;
                      const next = new Set(prev);
                      if (open) next.delete(group.id);
                      else next.add(group.id);
                      return next;
                    });
                  }}
                >
                  <summary><Icon name="folder" size={13} /><span className="truncate">{group.name}</span><span className="recent-count">{group.chats.length}</span></summary>
                  {group.chats.map((conversation) => {
                    const label = conversation.title || 'Untitled chat';
                    const busy = state.runs[conversation.workspaceId]?.conversationId === conversation.id;
                    return (
                      <div key={conversation.id} className="recent-row">
                        <button className={`recent-item ${conversation.id === state.conversationId ? 'active' : ''}`}
                          onClick={() => void openConversation(conversation.id)} title={conversation.title}>
                          <Icon name="agent" size={13} /><span className="recent-title">{label}</span>
                          {busy ? <StatusDot status="busy" /> : null}
                        </button>
                        <button className="recent-delete icon-button" disabled={busy}
                          title={busy ? 'Stop the running task before deleting this chat' : 'Delete chat'}
                          aria-label={`Delete ${label}`}
                          onClick={() => {
                            if (window.confirm(`Delete “${label}”? Its messages and task history are removed.`)) {
                              void deleteConversation(conversation.id);
                            }
                          }}>
                          <Icon name="trash" size={12} />
                        </button>
                      </div>
                    );
                  })}
                </details>
              ))}
            </section>
          ) : null}
          <div className="sidebar-foot">
            <button className="nav-item" onClick={() => setNav('settings')} title="Settings" aria-label="Settings">
              <Icon name="settings" size={16} />{!collapsed ? <span>Settings</span> : null}
            </button>
            <div className="status-line">
              <StatusDot status={state.status?.running ? 'ok' : 'bad'} />
              {!collapsed ? <span>{state.status?.running ? 'Local runtime connected' : 'Runtime disconnected'}</span> : null}
            </div>
          </div>
        </aside>
        {!collapsed ? (
          <div
            className="sidebar-resizer"
            style={{ left: sidebarWidth - 3 }}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            tabIndex={0}
            onPointerDown={startSidebarResize}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') setSidebarWidth((value) => Math.max(196, value - 16));
              if (event.key === 'ArrowRight') setSidebarWidth((value) => Math.min(360, value + 16));
            }}
          />
        ) : null}
        <main className="main">
          <header className="topbar">
            <div className="topbar-heading">
              <span className="breadcrumb-current">{headerTitle}</span>
              {workspace && state.nav !== 'projects' ? (
                <button
                  className="topbar-project"
                  onClick={() => setNav('projects')}
                  title="Switch project"
                >
                  <Icon name="folder" size={12} />
                  <span>{workspace.name}</span>
                  {workspace.git.isRepository && workspace.git.hasUncommittedChanges ? (
                    <span className="dirty-mark" aria-label="Uncommitted changes" />
                  ) : null}
                </button>
              ) : null}
            </div>
            <span className="spacer" />
            <span className="topbar-agent" title={`Active agent: ${agentName}`}>
              <Icon name="agent" size={13} />
              <span className="topbar-agent-name">{agentName}</span>
              <span className={`topbar-agent-kind ${activeAgent?.kind === 'external' ? 'is-external' : ''}`}>
                {activeAgent?.kind === 'external' ? 'external' : 'native'}
              </span>
            </span>
            <span className="topbar-status" title={`Runtime ${headerStatus.toLowerCase()}`}>
              <span className={`topbar-status-dot ${state.busy ? 'is-busy' : state.status?.running ? 'is-ready' : 'is-offline'}`} />
              {headerStatus}
            </span>
            {state.approvals.length > 0 ? <button className="approval-jump" onClick={() => {
              const approval = state.approvals[0];
              if (approval) void openThread(approval.workspaceId);
            }}>{state.approvals.length} awaiting approval</button> : null}
          </header>
          <div className={`content ${isCodeView ? 'workbench-content' : ''}`}>
            <ErrorBoundary key={state.nav}>
            {state.nav === 'chat' ? <ChatView /> : null}
            {state.nav === 'browser' || state.nav === 'terminal' ? workspace ? <WorkspaceTools key={`${state.nav}-${workspace.id}`} workspaceId={workspace.id} initial={state.nav} /> : <div className="tools-empty">Open a project or start an empty chat first.</div> : null}
            {state.nav === 'threads' ? <ThreadsView /> : null}
            {isCodeView ? <Workbench mode={state.nav === 'source-control' ? 'source-control' : 'explorer'} /> : null}
            {state.nav === 'pull-requests' ? <PullRequestsView /> : null}
            {state.nav === 'changes' ? <ChangesView /> : null}
            {state.nav === 'projects' ? <ProjectsView /> : null}
            {state.nav === 'tasks' ? <TasksView /> : null}
            {state.nav === 'github' ? <GitHubView /> : null}
            {state.nav === 'settings' ? <SettingsView /> : null}
            </ErrorBoundary>
          </div>
        </main>
      </div>
      {state.error ? <Toast message={state.error} onDismiss={dismiss} /> : null}
      {state.notice ? <Toast message={state.notice} onDismiss={dismiss} tone="notice" /> : null}
      {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)}
        onNavigate={(nav) => { setNav(nav); setPaletteOpen(false); }}
        onWorkspace={(id) => { void selectWorkspace(id); setPaletteOpen(false); }}
        onConversation={(id) => { void openConversation(id); setPaletteOpen(false); }}
        onThread={(id) => { void openThread(id); setPaletteOpen(false); }}
        onNewTask={() => { newTask(); setPaletteOpen(false); }}
        onQuickChat={() => { void startQuickChat(); setPaletteOpen(false); }} /> : null}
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
  onThread,
  onNewTask,
  onQuickChat,
}: {
  onClose: () => void;
  onNavigate: (nav: Nav) => void;
  onWorkspace: (id: string) => void;
  onConversation: (id: string) => void;
  onThread: (id: string) => void;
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
    const threads: PaletteItem[] = state.worktreeThreads.map((thread) => ({
      id: `thread-${thread.id}`,
      label: thread.name,
      hint: thread.worktree ? `${thread.worktree.branch} · ${thread.worktree.parentRoot}` : thread.root,
      icon: 'threads',
      group: 'Parallel threads',
      run: () => onThread(thread.id),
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
      ...threads,
      ...conversations,
    ];
  }, [
    state.conversations,
    state.workspaces,
    state.worktreeThreads,
    onNavigate,
    onWorkspace,
    onConversation,
    onThread,
    onNewTask,
    onQuickChat,
  ]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => `${item.label} ${item.hint ?? ''} ${item.group}`.toLowerCase().includes(needle));
  }, [items, query]);

  useEffect(() => setActive(0), [query]);
  // Arrow keys must not move the highlight out of sight.
  useEffect(() => {
    document.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const select = (item: PaletteItem | undefined) => {
    if (!item) return;
    item.run();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((value) => Math.max(0, Math.min(filtered.length - 1, value + 1)));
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
            placeholder="Search chats, projects, or commands…"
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
  // The callback changes on every state update; depending on it would restart the
  // timer with each event and leave the toast up for as long as a task runs.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    const timer = window.setTimeout(() => dismissRef.current(), 6500);
    return () => window.clearTimeout(timer);
  }, [message]);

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
