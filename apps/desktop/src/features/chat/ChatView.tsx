import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { AgentActivity, ApprovalCard, Empty, PageHeader, Pill, RichText } from '../../components.js';
import { BrandMark, Icon } from '../../components/Icon.js';
import { selectableChatModels } from '../../models.js';
import { isQuickChatWorkspace } from '../../workspaces.js';
import { ChatChangesPanel, ChatProjectPanel } from './ChatPanels.js';

const SUGGESTIONS = [
  {
    title: 'Find and fix a bug',
    body: 'Trace a failing behavior, make the smallest fix, and run the relevant checks.',
    prompt: 'Find the failing behavior in this project, explain the cause, fix it, and run the relevant tests.',
    icon: 'terminal' as const,
  },
  {
    title: 'Explain this repository',
    body: 'Map the architecture, entry points, and the most important files.',
    prompt: 'Inspect this repository and give me a concise architecture tour: entry points, main packages, and how they connect.',
    icon: 'file-text' as const,
  },
  {
    title: 'Add a feature',
    body: 'Implement a change end to end with tests and verification.',
    prompt: 'Implement the next sensible improvement in this project. Inspect first, make a focused change, and run the relevant checks.',
    icon: 'spark' as const,
  },
  {
    title: 'Review my changes',
    body: 'Read the diff, find risks, and suggest improvements before shipping.',
    prompt: 'Review my current uncommitted changes. Point out bugs, regressions, and anything missing from the tests.',
    icon: 'diff' as const,
  },
];

export function ChatView(): JSX.Element {
  const {
    state,
    send,
    cancel,
    respondApproval,
    clearMessages,
    addWorkspace,
    selectWorkspace,
    updateSettings,
    setRoles,
    startQuickChat,
  } = useApp();
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showProjectPanel, setShowProjectPanel] = useState(() => window.innerWidth >= 1180);
  const [showChangesPanel, setShowChangesPanel] = useState(() => window.innerWidth >= 1080);

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 1180) setShowProjectPanel(false);
      if (window.innerWidth < 1080) setShowChangesPanel(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (state.busy || state.fileChanges.length > 0) setShowChangesPanel(true);
  }, [state.busy, state.fileChanges.length]);

  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId) ??
    (state.quickWorkspace?.id === state.activeWorkspaceId ? state.quickWorkspace : undefined);
  const isQuick = isQuickChatWorkspace(workspace, state.runtime?.dataDir);
  const running = state.busy;
  const approvals = state.approvals;
  const messages = useMemo(() => state.messages, [state.messages]);

  const modelOptions = useMemo(
    () =>
      state.providers.flatMap((provider) =>
        selectableChatModels(provider.models).map((model) => ({
          value: `${provider.id}::${model}`,
          label: `${provider.label} · ${model}`,
        }))
      ),
    [state.providers]
  );
  const mainRole = state.settings?.roles.main;
  const activeModel = mainRole ? `${mainRole.providerId}::${mainRole.model}` : '';
  const [modelDraft, setModelDraft] = useState(activeModel);

  useEffect(() => setModelDraft(activeModel), [activeModel]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(220, Math.max(72, textarea.scrollHeight))}px`;
  }, [draft]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: state.streaming ? 'auto' : 'smooth' });
  }, [messages.length, state.streaming, state.activity.length, approvals.length, state.runStatus]);

  const focusComposer = () => textareaRef.current?.focus();

  const submit = async () => {
    const content = draft.trim();
    if (!content || running) return;
    if (!workspace) {
      void addWorkspace();
      return;
    }
    setDraft('');
    await send(content);
  };

  const chooseModel = async (value: string) => {
    setModelDraft(value);
    const [providerId, model] = value.split('::');
    if (!providerId || !model) return;
    const roles = state.settings?.roles ?? {};
    await setRoles({
      ...roles,
      main: { providerId, model },
      fast: roles.fast ?? { providerId, model },
    });
  };

  if (!workspace) {
    return (
      <div className="page narrow">
        <PageHeader
          eyebrow="Agent workspace"
          title="Start with an empty chat, or open a project"
          description="Talk through a problem without attaching a folder, or open a repository to give EVA file, terminal, and Git tools."
        />
        <Empty
          icon="spark"
          title="No project selected"
          body="An empty chat is perfect for planning, questions, and quick tasks. You can open a project at any time without losing this conversation."
          action={
            <div className="row" style={{ justifyContent: 'center' }}>
              <button className="primary" onClick={() => void startQuickChat()}>
                <Icon name="spark" size={14} /> Start empty chat
              </button>
              <button onClick={() => void addWorkspace()}>
                <Icon name="folder" size={14} /> Open project
              </button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className={`chat-layout ${showProjectPanel && !isQuick ? 'with-project-panel' : ''} ${showChangesPanel && !isQuick ? 'with-changes-panel' : ''}`}>
      {!isQuick && showProjectPanel ? (
        <ChatProjectPanel
          workspace={workspace}
          refreshToken={state.fileChanges.length}
          onClose={() => setShowProjectPanel(false)}
        />
      ) : null}

      <div className="chat">
      <div className="chat-context">
        <div className="chat-context-project">
          <span className="context-project-icon">
            <Icon name={isQuick ? 'spark' : 'folder-open'} size={14} />
          </span>
          <span className="context-project-name">{isQuick ? 'No project' : workspace.name}</span>
          <span className="context-project-path truncate" title={workspace.root}>
            {isQuick ? 'General chat · private scratch space' : workspace.root}
          </span>
        </div>
        {isQuick ? (
          <span className="context-branch"><Icon name="spark" size={12} /> General chat</span>
        ) : workspace.git.isRepository ? (
          <span className="context-branch">
            <Icon name="git-branch" size={12} />
            {workspace.git.branch ?? 'detached'}
            {workspace.git.hasUncommittedChanges ? <span className="dirty-mark" title="Uncommitted changes" /> : null}
          </span>
        ) : (
          <Pill tone="warn">no git</Pill>
        )}
        {!isQuick && !showProjectPanel ? (
          <button className="panel-toggle" onClick={() => setShowProjectPanel(true)} title="Show project files">
            <Icon name="files" size={12} /> Files
          </button>
        ) : null}
        {!isQuick && !showChangesPanel ? (
          <button className="panel-toggle" onClick={() => setShowChangesPanel(true)} title="Show live changes">
            <Icon name="diff" size={12} /> Changes
            {state.fileChanges.length > 0 ? <span className="nav-count">{state.fileChanges.length}</span> : null}
          </button>
        ) : null}
        <span className="spacer" />
        <span className="context-status">
          <span className={`dot ${running ? 'busy' : 'ok'}`} />
          {running ? 'Eva is working' : 'Ready'}
        </span>
        <button className="ghost chat-new-task" onClick={clearMessages} disabled={running} title="Start a new task">
          <Icon name="plus" size={14} />
          New task
        </button>
      </div>

      <div className="chat-scroll" ref={scrollRef}>
        <div className={`chat-inner ${messages.length === 0 && !state.streaming ? 'chat-inner-empty' : ''}`}>
          {messages.length === 0 && !state.streaming ? (
            <div className="chat-empty">
              <div className="chat-empty-mark"><BrandMark size="large" /></div>
              <div className="eyebrow">Local-first development agent</div>
              <h1>What should we build?</h1>
              <p>
                Ask Eva to inspect, change, test, or explain this project. She works in <strong>{workspace.name}</strong>{' '}
                with your local toolchain and asks before high-impact actions.
              </p>
              <div className="suggestion-grid">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion.title}
                    className="suggestion"
                    onClick={() => {
                      setDraft(suggestion.prompt);
                      window.setTimeout(focusComposer, 0);
                    }}
                  >
                    <span className="suggestion-icon"><Icon name={suggestion.icon} size={16} /></span>
                    <span className="suggestion-copy">
                      <span className="suggestion-title">{suggestion.title}</span>
                      <span className="suggestion-body">{suggestion.body}</span>
                    </span>
                    <Icon name="chevron-right" size={13} className="suggestion-arrow" />
                  </button>
                ))}
              </div>
              <div className="chat-empty-foot">
                <span><kbd>Enter</kbd> send</span>
                <span><kbd>Shift</kbd> + <kbd>Enter</kbd> new line</span>
                <span>{state.settings?.autonomy ?? 'balanced'} permissions</span>
              </div>
            </div>
          ) : null}

          {messages.map((message) => (
            <article key={message.id} className={`message ${message.role}`}>
              <div className="message-avatar">
                {message.role === 'user' ? (
                  <span className="user-avatar">{state.auth.user?.login?.slice(0, 1).toUpperCase() ?? 'Y'}</span>
                ) : (
                  <BrandMark size="small" />
                )}
              </div>
              <div className="message-content">
                <div className="message-meta">
                  <span className="message-author">{message.role === 'user' ? 'You' : 'Eva'}</span>
                  {message.role === 'assistant' ? <span className="message-tag">agent</span> : null}
                </div>
                <div className="message-body">
                  <RichText text={message.content} />
                </div>
              </div>
            </article>
          ))}

          {state.streaming ? (
            <article className="message assistant streaming">
              <div className="message-avatar"><BrandMark size="small" /></div>
              <div className="message-content">
                <div className="message-meta">
                  <span className="message-author">Eva</span>
                  <span className="streaming-label"><span className="spinner small" /> working</span>
                </div>
                <div className="message-body">
                  <RichText text={state.streaming} />
                  <span className="cursor" />
                </div>
              </div>
            </article>
          ) : null}

          {running && !state.streaming ? (
            <article className="message assistant thinking">
              <div className="message-avatar"><BrandMark size="small" /></div>
              <div className="message-content">
                <div className="message-meta">
                  <span className="message-author">Eva</span>
                  <span className="streaming-label"><span className="spinner small" /> {state.progress ?? 'working'}</span>
                </div>
                <div className="thinking-lines" aria-hidden="true">
                  <span /><span /><span />
                </div>
              </div>
            </article>
          ) : null}

          <AgentActivity
            items={state.activity}
            status={state.runStatus}
            progress={state.progress}
            summary={state.runSummary}
          />

          {approvals.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              onRespond={(id, granted) => void respondApproval(id, granted)}
            />
          ))}
        </div>
      </div>

      <div className="composer-wrap">
        <div className={`composer ${running ? 'is-running' : ''}`}>
          <div className="composer-context">
            <label className="composer-context-select" title="Active project">
              <Icon name="folder" size={13} />
              <select
                value={workspace.id}
                onChange={(event) => void selectWorkspace(event.target.value)}
                disabled={running}
                aria-label="Active project"
              >
                {isQuick ? <option value={workspace.id}>No project</option> : null}
                {state.workspaces.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <span className="composer-divider" />
            <label className="composer-context-select" title="Active coding model">
              <Icon name="spark" size={13} />
              <select
                value={modelOptions.some((option) => option.value === modelDraft) ? modelDraft : ''}
                onChange={(event) => void chooseModel(event.target.value)}
                disabled={running || modelOptions.length === 0}
                aria-label="Active coding model"
              >
                {modelOptions.length === 0 ? <option value="">No model configured</option> : null}
                {modelOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <span className="composer-divider" />
            <label className="composer-context-select" title="Permission preset">
              <Icon name="shield" size={13} />
              <select
                value={state.settings?.autonomy ?? 'balanced'}
                onChange={(event) => void updateSettings({ autonomy: event.target.value as 'readonly' | 'strict' | 'balanced' | 'trusted' })}
                disabled={running}
                aria-label="Permission preset"
              >
                <option value="balanced">Balanced</option>
                <option value="strict">Strict</option>
                <option value="trusted">Trusted</option>
                <option value="readonly">Read-only</option>
              </select>
            </label>
            <span className="spacer" />
            <span className="composer-local"><Icon name="shield" size={12} /> local runtime</span>
          </div>

          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={running ? 'Eva is working. You can stop the task below…' : 'Describe a change, bug, or task…'}
            disabled={running}
            rows={1}
            aria-label="Message Eva"
          />

          <div className="composer-bar">
            <span className="composer-hint">
              <kbd>Enter</kbd> send <span className="hint-separator">·</span> <kbd>Shift</kbd>+<kbd>Enter</kbd> new line
            </span>
            <span className="spacer" />
            {running ? (
              <button className="composer-stop" onClick={() => void cancel()}>
                <Icon name="stop" size={13} />
                Stop
              </button>
            ) : (
              <button className="composer-send" onClick={() => void submit()} disabled={!draft.trim()} title="Send message">
                <Icon name="send" size={14} />
                Send
              </button>
            )}
          </div>
        </div>
      </div>
      </div>

      {!isQuick && showChangesPanel ? (
        <ChatChangesPanel
          workspaceId={workspace.id}
          onClose={() => setShowChangesPanel(false)}
        />
      ) : null}
    </div>
  );
}
