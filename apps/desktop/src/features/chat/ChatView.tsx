import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { AgentActivity, ApprovalCard, Empty, PageHeader, RichText, copyText, relativeTime } from '../../components.js';
import { BrandMark, Icon } from '../../components/Icon.js';
import { selectableChatModels } from '../../models.js';
import { VoiceControls } from '../voice/VoiceControls.js';
import { WorkspaceTools } from '../tools/WorkspaceTools.js';
import { isQuickChatWorkspace } from '../../workspaces.js';
import { SelectMenu } from './SelectMenu.js';
import { ConversationInspector } from './ConversationInspector.js';

const AgentTerminalView = lazy(() =>
  import('./AgentTerminalView.js').then((module) => ({ default: module.AgentTerminalView }))
);

function readStoredNumber(key: string, fallback: number): number {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

function clampToolsWidth(value: number): number {
  const ceiling = Math.max(320, Math.min(640, window.innerWidth * 0.6));
  return Math.round(Math.min(ceiling, Math.max(320, value)));
}

const QUICK_SUGGESTIONS = ['Explain this codebase', 'Draft a plan for a new feature', 'Help me write a tricky regex'];
const PROJECT_SUGGESTIONS = ['Find and fix a bug', 'Add tests for this project', 'Explain the architecture'];

const AUTONOMY_OPTIONS = [
  { value: 'balanced', label: 'Balanced', hint: 'Approve high-impact actions' },
  { value: 'strict', label: 'Strict', hint: 'Approve every change' },
  { value: 'trusted', label: 'Trusted', hint: 'Fewer prompts; force-push still asks' },
  { value: 'full-access', label: 'Full access', hint: 'All tools, no approval prompts' },
  { value: 'readonly', label: 'Read-only', hint: 'No changes allowed' },
] as const;

export function ChatView(): JSX.Element {
  const {
    state,
    send,
    cancel,
    respondApproval,
    addWorkspace,
    setNav,
    openThread,
    updateSettings,
    selectAgent,
    setRoles,
    startQuickChat,
  } = useApp();
  const draftKey = `eva.chat.draft.${state.activeWorkspaceId ?? 'none'}.${state.conversationId ?? 'new'}`;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[draftKey] ?? (() => { try { return window.localStorage.getItem(draftKey) ?? ''; } catch { return ''; } })();
  const setDraft = (value: string) => {
    setDrafts((all) => ({ ...all, [draftKey]: value }));
    try { window.localStorage.setItem(draftKey, value); } catch {}
  };
  useEffect(() => {
    const receive = (event: Event) => { const detail = (event as CustomEvent<{ key: string; text: string }>).detail; setDrafts((all) => ({ ...all, [detail.key]: detail.text })); };
    window.addEventListener('eva-voice-draft', receive); return () => window.removeEventListener('eva-voice-draft', receive);
  }, []);
  const [showTools, setShowTools] = useState(() => readStoredBool('eva.chat.toolsOpen', true));
  const [toolsWidth, setToolsWidth] = useState(() => clampToolsWidth(readStoredNumber('eva.chat.toolsWidth', 420)));
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem('eva.chat.toolsOpen', showTools ? '1' : '0');
      window.localStorage.setItem('eva.chat.toolsWidth', String(toolsWidth));
    } catch {
      // Panel preferences are a convenience; the chat works without them.
    }
  }, [showTools, toolsWidth]);

  useEffect(() => {
    const onResize = () => setToolsWidth((value) => clampToolsWidth(value));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const startToolsResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = toolsWidth;
    document.body.classList.add('panel-resizing');
    const move = (moveEvent: PointerEvent) => {
      setToolsWidth(clampToolsWidth(startWidth - (moveEvent.clientX - startX)));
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
  const workspace =
    state.workspaces.find((item) => item.id === state.activeWorkspaceId) ??
    state.worktreeThreads.find((item) => item.id === state.activeWorkspaceId) ??
    (state.quickWorkspace?.id === state.activeWorkspaceId ? state.quickWorkspace : undefined);
  const isQuick = isQuickChatWorkspace(workspace, state.runtime?.dataDir);
  const running = state.busy;
  const approvals = state.approvals.filter((approval) => approval.workspaceId === workspace?.id);
  const messages = state.messages;
  const [error, setError] = useState('');
  const [savingModel, setSavingModel] = useState(false);
  const [savingAgent, setSavingAgent] = useState(false);
  const workspaceRun = workspace ? state.runs[workspace.id] : undefined;
  const anotherRun = workspaceRun && workspaceRun.conversationId !== state.conversationId;
  const stickToBottom = useRef(true);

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
  const selectedAgentId = state.agentId || state.settings?.agentId || 'native';
  const externalMode = selectedAgentId !== 'native';
  const selectedAgent = state.agents.find((agent) => agent.id === selectedAgentId);
  const agentName = selectedAgent?.name ?? (externalMode ? 'External agent' : 'EVA Native');
  const agentInstalled = !externalMode || Boolean(selectedAgent?.installed);
  const agentInteractive = Boolean(selectedAgent?.capabilities.includes('interactive'));
  const agentOptions = useMemo(
    () =>
      (state.agents.length
        ? state.agents
        : [
            {
              id: 'native',
              name: 'EVA Native',
              description: "EVA's built-in agent.",
              kind: 'native' as const,
              installed: true,
              status: 'ready' as const,
              capabilities: [],
            },
          ]
      ).map((agent) => {
        const external = agent.kind === 'external';
        const stateLabel = !agent.installed
          ? 'Not installed'
          : agent.authenticated === true
            ? 'configured'
            : agent.authenticated === false
              ? 'sign-in required'
              : 'uses its own login';
        return {
          value: agent.id,
          label: agent.name,
          hint: external
            ? [agent.version, stateLabel].filter(Boolean).join(' · ')
            : 'Built into EVA · uses your model roles',
          badge: external ? (agent.installed ? 'CLI' : 'Unavailable') : 'Native',
          disabled: external && !agent.installed,
          icon: 'agent' as const,
        };
      }),
    [state.agents]
  );

  useEffect(() => setModelDraft(activeModel), [activeModel]);

  // A terminal belongs to one agent and conversation. Never let it silently
  // continue against a different project or agent after switching.
  useEffect(() => {
    setTerminalOpen(false);
    setInspectorOpen(false);
  }, [workspace?.id, selectedAgentId, state.conversationId]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(248, Math.max(58, textarea.scrollHeight))}px`;
  }, [draft]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickToBottom.current) return;
    element.scrollTo({ top: element.scrollHeight, behavior: state.streaming ? 'auto' : 'smooth' });
  }, [messages.length, state.streaming, state.activity.length, approvals.length, state.runStatus]);


  const submit = async () => {
    const content = draft.trim();
    if (!content || running || anotherRun || savingModel || savingAgent) return;
    if (!agentInstalled || (!externalMode && !mainRole)) return;
    if (!workspace) {
      void addWorkspace();
      return;
    }
    stickToBottom.current = true;
    if (await send(content)) setDraft('');
  };

  const chooseAgent = async (value: string) => {
    setSavingAgent(true);
    setError('');
    try {
      await selectAgent(value);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSavingAgent(false);
    }
  };

  const chooseModel = async (value: string) => {
    const option = modelOptions.find((item) => item.value === value);
    if (!option) return;
    const separator = value.indexOf('::');
    const providerId = value.slice(0, separator);
    const model = value.slice(separator + 2);
    setSavingModel(true);
    setError('');
    try {
      await setRoles({ ...state.settings?.roles, main: { providerId, model } });
      setModelDraft(value);
    } catch (reason) { setError(String(reason)); }
    finally { setSavingModel(false); }
  };

  if (!workspace) {
    return (
      <div className="page narrow">
        <PageHeader
          eyebrow="Agent workspace"
          title="Start with an empty chat, or open a project"
          description="Open a folder to let Eva read, edit, and run your project."
        />
        <Empty
          icon="spark"
          title="No project selected"
          body="Choose a folder to start coding, or start a chat in a separate scratch space."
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

  const activeModelOption = modelOptions.find((option) => option.value === modelDraft);
  const modelLabel = activeModelOption?.label ?? (modelOptions.length ? 'Choose model' : 'No model configured');
  const autonomy = state.settings?.autonomy ?? 'balanced';
  const autonomyOption = AUTONOMY_OPTIONS.find((option) => option.value === autonomy) ?? AUTONOMY_OPTIONS[0];

  return (
    <div className={`chat-workspace ${showTools ? 'with-tools' : ''}`}>
    <div className="chat">
      {!showTools ? (
        <button className="open-tools" onClick={() => setShowTools(true)} title="Open changes, browser and terminal">
          <Icon name="panel" size={14} />
          <span>Tools</span>
        </button>
      ) : null}
      <div className="chat-scroll" ref={scrollRef} onScroll={() => {
        const el = scrollRef.current;
        if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
      }}>
        <div className={`chat-inner ${messages.length === 0 && !state.streaming ? 'chat-inner-empty' : ''}`}>
          {messages.length === 0 && !state.streaming ? (
            <div className="chat-empty">
              <BrandMark size="large" />
              <h1>{isQuick ? 'How can I help?' : 'What are we working on?'}</h1>
              <p>{isQuick ? 'Ask a question or work through an idea.' : <>Describe a task. Eva can read, edit, and run checks in <strong>{workspace.name}</strong>.</>}</p>
              <div className="chat-suggestions">
                {(isQuick ? QUICK_SUGGESTIONS : PROJECT_SUGGESTIONS).map((suggestion) => (
                  <button
                    key={suggestion}
                    className="chat-suggestion"
                    onClick={() => {
                      setDraft(suggestion);
                      window.requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                  >
                    {suggestion}
                  </button>
                ))}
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
                  <span className="message-author">{message.role === 'user' ? 'You' : agentName}</span>
                  {message.role === 'assistant' ? <span className="message-tag">{externalMode ? 'external agent' : 'agent'}</span> : null}
                </div>
                <div className="message-body">
                  <RichText text={message.content} />
                </div>
                <div className="message-actions">
                  <button
                    className="message-action"
                    title="Copy message"
                    onClick={() => {
                      void copyText(message.content).then(() => {
                        setCopiedId(message.id);
                        window.setTimeout(() => setCopiedId((id) => (id === message.id ? null : id)), 1600);
                      }).catch(() => undefined);
                    }}
                  >
                    <Icon name={copiedId === message.id ? 'check' : 'copy'} size={12} />
                    {copiedId === message.id ? 'Copied' : 'Copy'}
                  </button>
                  <span className="message-time">{relativeTime(message.createdAt)}</span>
                </div>
              </div>
            </article>
          ))}

          {state.streaming ? (
            <article className="message assistant streaming">
              <div className="message-avatar"><BrandMark size="small" /></div>
              <div className="message-content">
                <div className="message-meta">
                  <span className="message-author">{agentName}</span>
                  <span className="streaming-label"><span className="spinner small" /> working</span>
                </div>
                <div className="message-body">
                  <RichText text={state.streaming} />
                  <span className="cursor" />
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
        {error ? <div className="composer-notice danger-text" role="alert">{error}</div> : null}
        {!externalMode && !mainRole ? <div className="composer-notice">Choose a coding model to send messages. <button onClick={() => setNav('settings')}>Configure provider</button></div> : null}
        {!agentInstalled ? <div className="composer-notice">
          <strong>{agentName}</strong> is not installed. <button onClick={() => setNav('settings')}>Configure the agent executable</button>
        </div> : null}
        {anotherRun ? <div className="composer-notice">A task is running in this project. <button onClick={() => void openThread(workspace.id)}>View running task</button></div> : null}
        {state.fileChanges.length > 0 ? <div className="composer-notice"><button onClick={() => setNav('changes')}><Icon name="diff" size={14} /> Review {state.fileChanges.length} file changes</button></div> : null}
        <div className={`composer ${running ? 'is-running' : ''} ${draft.trim() ? 'has-content' : ''}`}>
          <div className="composer-toolbar">
            <SelectMenu
              className="composer-chip-agent"
              label="Active agent"
              icon="agent"
              value={selectedAgentId}
              options={agentOptions}
              onChange={(value) => void chooseAgent(value)}
              disabled={running || savingAgent}
              placeholder={savingAgent ? 'Switching agent…' : agentName}
              width={360}
              title={selectedAgent?.description ?? 'Choose the coding agent for this chat'}
            />
            <span className="composer-sep" aria-hidden="true" />
            {externalMode ? (
              <span
                className="composer-chip is-static"
                title={selectedAgent?.configHint ?? `${agentName} manages its own model and authentication.`}
              >
                <Icon name="spark" size={13} />
                <span className="composer-chip-text">Agent-managed model</span>
              </span>
            ) : (
              <SelectMenu
                label="Active coding model"
                icon="spark"
                value={modelDraft}
                options={modelOptions.map((option) => ({ ...option }))}
                onChange={(value) => void chooseModel(value)}
                disabled={running || savingModel || modelOptions.length === 0}
                placeholder={modelOptions.length === 0 ? 'No model configured' : 'Choose model'}
                width={340}
                title={activeModelOption ? `Model: ${activeModelOption.label}` : 'Choose a coding model'}
              />
            )}
            <span className="composer-sep" aria-hidden="true" />
            {externalMode ? (
              <span
                className="composer-chip is-static"
                title={`${agentName} applies its own permission and approval policy. EVA does not grant it extra access.`}
              >
                <Icon name="shield" size={13} />
                <span className="composer-chip-text">Agent-managed</span>
              </span>
            ) : (
              <SelectMenu
                label="Permission preset"
                icon="shield"
                value={autonomy}
                options={AUTONOMY_OPTIONS.map((option) => ({ ...option }))}
                onChange={(value) => void updateSettings({ autonomy: value as 'readonly' | 'strict' | 'balanced' | 'trusted' | 'full-access' }).catch((reason) => setError(String(reason)))}
                disabled={running}
                width={300}
                title={`Permissions: ${autonomyOption.label} — ${autonomyOption.hint}`}
              />
            )}
            <span className="spacer" />
            <span className="composer-runtime" title="Commands and files stay on this machine">
              <span className="composer-runtime-dot" aria-hidden="true" />
              Local
            </span>
          </div>

          <textarea
            ref={textareaRef}
            className="composer-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={running ? `${agentName} is working. You can stop the task below…` : externalMode ? `Message ${agentName}…` : 'Describe a change, bug, or task…'}
            disabled={running}
            rows={1}
            aria-label={`Message ${agentName}`}
            aria-keyshortcuts="Enter"
          />

          <div className="composer-bar">
            <div className="composer-bar-left">
              {state.conversationId ? (
                <button
                  className="composer-interactive"
                  onClick={() => {
                    setTerminalOpen(false);
                    setInspectorOpen(true);
                  }}
                  title="Inspect persisted agent sessions and resume IDs"
                >
                  <Icon name="history" size={13} />
                  Sessions
                </button>
              ) : null}
              {externalMode && agentInstalled && agentInteractive ? (
                <button
                  className="composer-interactive"
                  onClick={() => {
                    setInspectorOpen(false);
                    setTerminalOpen(true);
                  }}
                  disabled={running || Boolean(anotherRun)}
                  title={`Open ${agentName} in a real terminal (its own TUI and shortcuts)`}
                >
                  <Icon name="terminal" size={13} />
                  Terminal
                </button>
              ) : null}
              <VoiceControls />
              <span className="composer-shortcuts" aria-hidden="true">
                <span className="composer-shortcut"><kbd>Enter</kbd> send</span>
                <span className="composer-shortcut"><kbd>Shift</kbd><kbd>Enter</kbd> newline</span>
              </span>
            </div>
            <span className="spacer" />
            {running ? (
              <button className="composer-stop" onClick={() => void cancel()} title="Stop the running task">
                <Icon name="stop" size={13} />
                Stop
              </button>
            ) : (
              <button
                className="composer-send"
                onClick={() => void submit()}
                disabled={!draft.trim() || savingModel || savingAgent || Boolean(anotherRun) || !agentInstalled || (!externalMode && !mainRole)}
                title={!draft.trim() ? 'Type a message to send' : `Send to ${agentName} (Enter)`}
              >
                <Icon name="send" size={14} />
                Send
              </button>
            )}
          </div>
        </div>
        {inspectorOpen && state.conversationId ? (
          <ConversationInspector
            workspaceId={workspace.id}
            conversationId={state.conversationId}
            onClose={() => setInspectorOpen(false)}
          />
        ) : null}
        {terminalOpen && externalMode && agentInstalled && agentInteractive ? (
          <Suspense fallback={<div className="agent-terminal-loading"><span className="spinner small" /> Opening {agentName}…</div>}>
            <AgentTerminalView
              key={`${workspace.id}:${selectedAgentId}:${state.conversationId ?? 'new'}`}
              workspaceId={workspace.id}
              workspaceName={workspace.name}
              agentId={selectedAgentId}
              agentName={agentName}
              {...(state.conversationId ? { conversationId: state.conversationId } : {})}
              onClose={() => setTerminalOpen(false)}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
    {showTools ? (
      <div
        className="chat-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize tools panel"
        tabIndex={0}
        onPointerDown={startToolsResize}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') setToolsWidth((value) => clampToolsWidth(value + 24));
          if (event.key === 'ArrowRight') setToolsWidth((value) => clampToolsWidth(value - 24));
        }}
      />
    ) : null}
    {showTools ? <WorkspaceTools key={workspace.id} workspaceId={workspace.id} width={toolsWidth} onClose={() => setShowTools(false)} /> : null}
    </div>
  );
}
