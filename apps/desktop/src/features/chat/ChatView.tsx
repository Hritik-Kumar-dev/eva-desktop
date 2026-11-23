import React, { useMemo, useState } from 'react';
import { useApp } from '../../store.js';
import { ActivityChips, ApprovalCard, Empty, RichText, relativeTime } from '../../components.js';

export function ChatView(): JSX.Element {
  const {
    state,
    send,
    cancel,
    respondApproval,
    clearMessages,
    openConversation,
    addWorkspace,
  } = useApp();
  const [draft, setDraft] = useState('');
  const [showHistory, setShowHistory] = useState(false);

  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  const running = state.busy;
  const approvals = state.approvals;

  const messages = useMemo(() => state.messages, [state.messages]);

  const submit = async () => {
    const content = draft.trim();
    if (!content || running) return;
    if (!workspace) {
      dispatchMissingWorkspace();
      return;
    }
    setDraft('');
    await send(content);
  };

  const dispatchMissingWorkspace = () => {
    void addWorkspace();
  };

  if (!workspace) {
    return (
      <div className="page narrow">
        <Empty
          title="Choose a project to start"
          body="Eva works inside one approved directory. Files and commands outside it are refused by the runtime."
        />
        <div className="row" style={{ justifyContent: 'center' }}>
          <button className="primary" onClick={() => void addWorkspace()}>
            Select project directory
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="chat">
      <div className="chat-scroll">
        <div className="chat-inner">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="stack">
              <div className="row">
                <span className="mono muted" style={{ fontSize: 11 }}>
                  {workspace.root}
                </span>
              </div>
              <div className="row wrap">
                <span className="pill">{workspace.name}</span>
                {workspace.git.isRepository ? (
                  <span className="pill">
                    {workspace.git.branch ?? 'detached'}
                    {workspace.git.hasUncommittedChanges ? ' · dirty' : ''}
                  </span>
                ) : (
                  <span className="pill warn">not a git repository</span>
                )}
                {state.model ? <span className="pill accent">{state.model.model}</span> : null}
              </div>
            </div>
            <div className="row">
              <button className="ghost" onClick={() => setShowHistory((value) => !value)}>
                History
              </button>
              <button className="ghost" onClick={clearMessages} disabled={running}>
                New
              </button>
            </div>
          </div>

          {showHistory ? (
            <div className="card">
              <div className="card-title">Conversations</div>
              {state.conversations.length === 0 ? (
                <div className="hint">No saved conversations yet.</div>
              ) : (
                <div className="list">
                  {state.conversations.slice(0, 12).map((conversation) => (
                    <button
                      key={conversation.id}
                      className={`list-item ${conversation.id === state.conversationId ? 'active' : ''}`}
                      onClick={() => {
                        void openConversation(conversation.id);
                        setShowHistory(false);
                      }}
                    >
                      <div className="grow">
                        <div className="name truncate">{conversation.title}</div>
                        <div className="meta">{relativeTime(conversation.updatedAt)}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {messages.length === 0 && !state.streaming ? (
            <Empty
              title="Ask Eva to work on this project"
              body="For example: “Find the failing auth test, fix it, run the suite, then show me the diff.” High-impact actions will ask for approval."
            />
          ) : null}

          {messages.map((message) => (
            <div key={message.id} className={`msg ${message.role}`}>
              <div className="msg-role">{message.role === 'user' ? 'You' : 'Eva'}</div>
              <div className="msg-body">
                <RichText text={message.content} />
              </div>
            </div>
          ))}

          {state.streaming ? (
            <div className="msg assistant">
              <div className="msg-role">Eva</div>
              <div className="msg-body">
                <RichText text={state.streaming} />
                <span className="cursor" />
              </div>
            </div>
          ) : null}

          <ActivityChips items={state.activity} />

          {approvals.map((approval) => (
            <ApprovalCard key={approval.id} approval={approval} onRespond={(id, granted) => void respondApproval(id, granted)} />
          ))}
        </div>
      </div>

      <div className="composer-wrap">
        <div className="composer">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={running ? 'Eva is working…' : 'Describe the change, bug or task…'}
            disabled={running}
          />
          <div className="composer-bar">
            <span className="composer-hint">
              Enter to send · Shift+Enter for a new line · {state.settings?.autonomy ?? 'balanced'} autonomy
            </span>
            <span className="spacer" />
            {running ? (
              <button onClick={() => void cancel()}>Cancel task</button>
            ) : (
              <button className="primary" onClick={() => void submit()} disabled={!draft.trim()}>
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
