import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp, type Nav } from './store.js';
import { BrandMark, Icon, type IconName } from './components/Icon.js';
import { StatusDot } from './components.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { useVoice } from './features/voice/useVoice.js';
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
function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Panel preferences are a convenience; the shell works without them.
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

const FOOT_ITEMS = NAV_ITEMS.filter((item) => ['tasks', 'threads', 'source-control', 'github'].includes(item.id));

function DesktopShell(): JSX.Element {
  const { state, setNav, dismiss, selectWorkspace, clearMessages, startQuickChat, addWorkspace,
    openConversation, openThread, deleteConversation } = useApp();
  const voice = useVoice();
  const [sidebarOpen, setSidebarOpen] = useState(() => readFlag('eva.shell.sidebar', true));
  const [toolsOpen, setToolsOpen] = useState(() => readFlag('eva.shell.tools', false));
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => writeFlag('eva.shell.sidebar', sidebarOpen), [sidebarOpen]);
  useEffect(() => writeFlag('eva.shell.tools', toolsOpen), [toolsOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      // Ctrl+K and friends belong to the shell while the terminal has focus.
      if (event.ctrlKey && (event.target as HTMLElement | null)?.closest?.('.xterm')) return;
      if (event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); }
      if (event.key.toLowerCase() === 'b') { event.preventDefault(); setSidebarOpen((value) => !value); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const everyWorkspace = [...state.workspaces, ...state.worktreeThreads, ...(state.quickWorkspace ? [state.quickWorkspace] : [])];
  const workspace = everyWorkspace.find((item) => item.id === state.activeWorkspaceId);
  const isCodeView = state.nav === 'files' || state.nav === 'source-control';
  const activeConversation = state.conversations.find((conversation) => conversation.id === state.conversationId);
  const headerTitle = state.nav === 'chat' ? activeConversation?.title ?? 'New chat' : TITLES[state.nav];

  // Every project is listed, with its chats (and those of its worktrees) under it.
  const projects = useMemo(() => {
    const groups = new Map<string, { id: string; name: string; chats: typeof state.conversations }>();
    for (const project of state.workspaces) groups.set(project.id, { id: project.id, name: project.name, chats: [] });
    for (const chat of state.conversations) {
      const owner = everyWorkspace.find((item) => item.id === chat.workspaceId);
      const id = owner?.worktree?.parentId ?? chat.workspaceId;
      if (!groups.has(id)) {
        const name = id === state.quickWorkspace?.id ? 'Chats' : everyWorkspace.find((item) => item.id === id)?.name ?? 'Archived project';
        groups.set(id, { id, name, chats: [] });
      }
      groups.get(id)!.chats.push(chat);
    }
    return [...groups.values()];
  }, [state.workspaces, state.worktreeThreads, state.quickWorkspace, state.conversations]);

  const newChat = () => { if (!state.busy) { clearMessages(); setNav('chat'); } };
  const newChatIn = async (id: string) => {
    await selectWorkspace(id);
    clearMessages();
    setNav('chat');
  };

  return (
    <>
      <div className={`shell ${sidebarOpen ? '' : 'no-sidebar'}`}>
        {sidebarOpen ? (
          <aside className="rail" aria-label="Projects and chats">
            <div className="rail-head">
              <button className="rail-brand" onClick={() => setNav('chat')}><BrandMark size="small" /> Eva</button>
              <button className="icon-button" onClick={() => setPaletteOpen(true)} title="Search (Ctrl+K)" aria-label="Search">
                <Icon name="search" size={15} />
              </button>
            </div>
            <button className="rail-new" onClick={newChat} disabled={state.busy}><Icon name="edit" size={15} /> New chat</button>
            <div className="rail-scroll">
              <div className="rail-label">
                <span>Projects</span>
                <button className="icon-button" onClick={() => void addWorkspace()} title="Open a project" aria-label="Open a project">
                  <Icon name="plus" size={13} />
                </button>
              </div>
              {projects.length === 0 ? <button className="rail-empty" onClick={() => void addWorkspace()}>Open a folder to get started</button> : null}
              {projects.map((project) => (
                <div className="rail-project" key={project.id}>
                  <div className="rail-project-head">
                    <button className={project.id === state.activeWorkspaceId ? 'current' : ''} onClick={() => void selectWorkspace(project.id)}>
                      <Icon name="folder" size={14} /><span className="truncate">{project.name}</span>
                    </button>
                    <button className="icon-button rail-hover" onClick={() => void newChatIn(project.id)}
                      title={`New chat in ${project.name}`} aria-label={`New chat in ${project.name}`}>
                      <Icon name="plus" size={13} />
                    </button>
                  </div>
                  {project.chats.map((conversation) => {
                    const label = conversation.title || 'Untitled chat';
                    const busy = state.runs[conversation.workspaceId]?.conversationId === conversation.id;
                    return (
                      <div key={conversation.id} className={`rail-chat ${conversation.id === state.conversationId ? 'active' : ''}`}>
                        <button onClick={() => void openConversation(conversation.id)} title={conversation.title}>
                          {busy ? <StatusDot status="busy" /> : null}
                          <span className="truncate">{label}</span>
                        </button>
                        <button className="icon-button rail-hover" disabled={busy} aria-label={`Delete ${label}`}
                          title={busy ? 'Stop the running task first' : 'Delete chat'}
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
                </div>
              ))}
            </div>
            <div className="rail-foot">
              {FOOT_ITEMS.map((item) => (
                <button key={item.id} className={`icon-button ${state.nav === item.id ? 'active' : ''}`}
                  onClick={() => setNav(item.id)} title={item.label} aria-label={item.label}>
                  <Icon name={item.icon} size={15} />
                </button>
              ))}
              <span className="spacer" />
              <StatusDot status={state.status?.running ? 'ok' : 'bad'} />
              <button className={`icon-button ${state.nav === 'settings' ? 'active' : ''}`} onClick={() => setNav('settings')} title="Settings" aria-label="Settings">
                <Icon name="settings" size={15} />
              </button>
            </div>
          </aside>
        ) : null}
        <main className="main">
          <header className="head">
            <button className="icon-button" onClick={() => setSidebarOpen(!sidebarOpen)} title="Sidebar (Ctrl+B)" aria-label="Toggle sidebar">
              <Icon name="panel" size={15} />
            </button>
            {state.nav !== 'chat' ? (
              <button className="text-button" onClick={() => setNav('chat')}><Icon name="chevron-left" size={13} /> Chat</button>
            ) : null}
            <span className="head-title truncate">{headerTitle}</span>
            {workspace ? <span className="head-project truncate">{workspace.name}</span> : null}
            <span className="spacer" />
            {state.approvals.length > 0 ? <button className="approval-jump" onClick={() => {
              const approval = state.approvals[0];
              if (approval) void openThread(approval.workspaceId);
            }}>{state.approvals.length} awaiting approval</button> : null}
            <button className="icon-button" aria-pressed={voice.enabled} onClick={() => void voice.setEnabled(!voice.enabled)}
              title={voice.enabled ? 'Spoken replies are on' : 'Spoken replies are off'} aria-label="Spoken replies">
              <Icon name={voice.enabled ? 'volume' : 'volume-off'} size={16} />
            </button>
            {state.nav === 'chat' && workspace ? (
              <button className={`text-button ${toolsOpen ? 'on' : ''}`} aria-pressed={toolsOpen} onClick={() => setToolsOpen(!toolsOpen)}>
                <Icon name="diff" size={14} /> Changes{state.fileChanges.length > 0 ? <span className="count">{state.fileChanges.length}</span> : null}
              </button>
            ) : null}
          </header>
          <div className={`content ${isCodeView ? 'workbench-content' : ''}`}>
            <ErrorBoundary key={state.nav}>
            {state.nav === 'chat' ? <ChatView showTools={toolsOpen} onCloseTools={() => setToolsOpen(false)} /> : null}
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
        onNewTask={() => { newChat(); setPaletteOpen(false); }}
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
