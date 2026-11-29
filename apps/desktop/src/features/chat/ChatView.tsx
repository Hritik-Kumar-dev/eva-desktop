import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../store.js';
import { AgentActivity, ApprovalCard, Empty, PageHeader, RichText } from '../../components.js';
import { BrandMark, Icon } from '../../components/Icon.js';
import { selectableChatModels } from '../../models.js';
import { VoiceControls } from '../voice/VoiceControls.js';
import { WorkspaceTools } from '../tools/WorkspaceTools.js';
import { isQuickChatWorkspace } from '../../workspaces.js';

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
  const [showTools, setShowTools] = useState(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => setModelDraft(activeModel), [activeModel]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(220, Math.max(72, textarea.scrollHeight))}px`;
  }, [draft]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickToBottom.current) return;
    element.scrollTo({ top: element.scrollHeight, behavior: state.streaming ? 'auto' : 'smooth' });
  }, [messages.length, state.streaming, state.activity.length, approvals.length, state.runStatus]);


  const submit = async () => {
    const content = draft.trim();
    if (!content || running || anotherRun || savingModel || !mainRole) return;
    if (!workspace) {
      void addWorkspace();
      return;
    }
    stickToBottom.current = true;
    if (await send(content)) setDraft('');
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

  return (
    <div className={`chat-workspace ${showTools ? 'with-tools' : ''}`}>
    <div className="chat">
      {!showTools ? <button className="show-tools" onClick={() => setShowTools(true)}>Open browser, terminal & changes</button> : null}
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
        {!mainRole ? <div className="composer-notice">Choose a coding model to send messages. <button onClick={() => setNav('settings')}>Configure provider</button></div> : null}
        {anotherRun ? <div className="composer-notice">A task is running in this project. <button onClick={() => void openThread(workspace.id)}>View running task</button></div> : null}
        {state.fileChanges.length > 0 ? <div className="composer-notice"><button onClick={() => setNav('changes')}><Icon name="diff" size={14} /> Review {state.fileChanges.length} file changes</button></div> : null}
        <div className={`composer ${running ? 'is-running' : ''}`}>
          <div className="composer-context">
            <label className="composer-context-select" title="Active coding model">
              <Icon name="spark" size={13} />
              <select
                value={modelOptions.some((option) => option.value === modelDraft) ? modelDraft : ''}
                onChange={(event) => void chooseModel(event.target.value)}
                disabled={running || savingModel || modelOptions.length === 0}
                aria-label="Active coding model"
              >
                <option value="" disabled>{modelOptions.length === 0 ? 'No model configured' : 'Choose model'}</option>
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
                onChange={(event) => void updateSettings({ autonomy: event.target.value as 'readonly' | 'strict' | 'balanced' | 'trusted' | 'full-access' }).catch((reason) => setError(String(reason)))}
                disabled={running}
                aria-label="Permission preset"
              >
                <option value="balanced">Balanced</option>
                <option value="strict">Strict</option>
                <option value="trusted">Trusted</option>
                <option value="full-access">Full access</option>
                <option value="readonly">Read-only</option>
              </select>
            </label>
            <span className="spacer" />

          </div>

          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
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
            <VoiceControls />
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
              <button className="composer-send" onClick={() => void submit()} disabled={!draft.trim() || !mainRole || savingModel || Boolean(anotherRun)} title="Send message">
                <Icon name="send" size={14} />
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
    {showTools ? <WorkspaceTools key={workspace.id} workspaceId={workspace.id} onClose={() => setShowTools(false)} /> : null}
    </div>
  );
}
