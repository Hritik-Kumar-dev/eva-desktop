import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { EvaEvent } from '@eva/shared';
import { onEvaEvent, rpc } from '../../services/ipc.js';
import { Icon } from '../../components/Icon.js';

type AgentPtyEvent = Extract<EvaEvent, { type: 'agent.pty.output' | 'agent.pty.exit' }>;

function isAgentPtyEvent(event: EvaEvent): event is AgentPtyEvent {
  return event.type === 'agent.pty.output' || event.type === 'agent.pty.exit';
}

/**
 * Drives an external agent's own interactive TUI in a real PTY. The terminal
 * owns keyboard input while it is open, so the chat composer stays out of the
 * way; closing this view terminates the child process tree.
 */
export function AgentTerminalView({
  workspaceId,
  agentId,
  agentName,
  conversationId,
  workspaceName,
  onClose,
}: {
  workspaceId: string;
  agentId: string;
  agentName: string;
  conversationId?: string;
  workspaceName?: string;
  onClose: () => void;
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(true);

  useEffect(() => {
    if (!host.current) return;
    setError('');
    setRunning(true);
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let session: string | undefined;
    let sequence = 0;
    const pending: AgentPtyEvent[] = [];

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: "'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace",
      scrollback: 8_000,
      convertEol: false,
      theme: {
        background: '#0b0f0e',
        foreground: '#e3e8e5',
        cursor: '#9ce8bd',
        selectionBackground: 'rgba(143, 224, 193, 0.2)',
        black: '#0b0f0e',
        green: '#9ce8bd',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);

    const matches = (event: AgentPtyEvent) =>
      event.workspaceId === workspaceId && event.agentId === agentId;

    const show = (event: AgentPtyEvent) => {
      if (!session || event.sessionId !== session) return;
      if (event.type === 'agent.pty.output') {
        if (event.sequence <= sequence) return;
        sequence = event.sequence;
        term.write(event.data);
        return;
      }
      setRunning(false);
      term.write(`\r\n\x1b[2m[${agentName} exited with code ${event.code}]\x1b[0m\r\n`);
    };

    const resize = () => {
      if (!host.current || host.current.clientWidth < 20 || host.current.clientHeight < 20) return;
      fit.fit();
      if (session) {
        void rpc('agent.pty.resize', { sessionId: session, cols: term.cols, rows: term.rows }).catch(() => undefined);
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host.current);
    resize();

    const input = term.onData((data) => {
      if (session) void rpc('agent.pty.write', { sessionId: session, data }).catch((reason) => setError(String(reason)));
    });

    void (async () => {
      unlisten = await onEvaEvent((event) => {
        if (!isAgentPtyEvent(event) || !matches(event)) return;
        if (!session) pending.push(event);
        else show(event);
      });
      if (cancelled) {
        unlisten();
        return;
      }
      const result = await rpc('agent.pty.open', {
        workspaceId,
        agentId,
        ...(conversationId ? { conversationId } : {}),
        cols: term.cols,
        rows: term.rows,
      });
      if (cancelled) {
        void rpc('agent.pty.close', { sessionId: result.id }).catch(() => undefined);
        return;
      }
      session = result.id;
      sequence = result.sequence;
      if (result.output) term.write(result.output);
      for (const event of pending) show(event);
      pending.length = 0;
      resize();
      term.focus();
    })().catch((reason) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
    });

    return () => {
      cancelled = true;
      const id = session;
      session = undefined;
      unlisten?.();
      observer.disconnect();
      input.dispose();
      term.dispose();
      if (id) void rpc('agent.pty.close', { sessionId: id }).catch(() => undefined);
    };
    // A new generation restarts the CLI; changing agent/conversation remounts.
  }, [workspaceId, agentId, agentName, conversationId, generation]);

  return (
    <div className="agent-terminal-overlay" aria-label={`${agentName} interactive terminal`}>
      <div className="agent-terminal-bar">
        <span className="agent-terminal-title">
          <Icon name="terminal" size={13} />
          <span>{agentName}</span>
          <span className="agent-terminal-badge">PTY</span>
        </span>
        {workspaceName ? <span className="agent-terminal-context">{workspaceName}</span> : null}
        <span className={`agent-terminal-state ${running ? 'is-running' : 'is-ended'}`}>
          <span className="agent-terminal-dot" />
          {running ? 'interactive session' : 'session ended'}
        </span>
        <span className="spacer" />
        <button
          className="agent-terminal-action"
          onClick={() => { setGeneration((value) => value + 1); }}
          title="Stop this session and start a new one"
        >
          <Icon name="refresh" size={13} />
          Restart
        </button>
        <button className="agent-terminal-action" onClick={onClose} title="Return to the chat composer">
          <Icon name="agent" size={13} />
          Back to chat
        </button>
      </div>
      <div className="agent-terminal-note">
        The agent runs in this project with its own authentication, model and permission prompts. Keys go directly to
        the CLI.
      </div>
      {error ? <div className="agent-terminal-error" role="alert">{error}</div> : null}
      <div className="agent-terminal-host" ref={host} />
    </div>
  );
}
