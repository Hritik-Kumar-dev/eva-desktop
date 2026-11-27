import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { onEvaEvent, rpc } from '../../services/ipc.js';
import type { EvaEvent } from '@eva/shared';

export function TerminalView({ workspaceId }: { workspaceId: string }): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [generation, setGeneration] = useState(0);
  const session = useRef<string>();
  useEffect(() => {
    if (!host.current) return;
    setError(''); session.current = undefined;
    const term = new Terminal({ cursorBlink: true, fontSize: 12, fontFamily: 'monospace', scrollback: 5000,
      theme: { background: '#101314', foreground: '#e3e8e5', cursor: '#9ce8bd' } });
    const fit = new FitAddon(); term.loadAddon(fit); term.open(host.current);
    let cancelled = false; let unlisten: (() => void) | undefined; let sequence = 0;
    const pending: EvaEvent[] = [];
    const show = (event: EvaEvent) => {
      if (event.type === 'terminal.output' && event.sessionId === session.current && event.sequence > sequence) {
        sequence = event.sequence; term.write(event.data);
      } else if (event.type === 'terminal.exit' && event.sessionId === session.current) {
        term.write(`\r\n[Shell exited with code ${event.code}]\r\n`); setError('Session ended. Start a new shell.');
      }
    };
    const resize = () => {
      if (!host.current || host.current.clientWidth < 20 || host.current.clientHeight < 20) return;
      fit.fit();
      if (session.current) void rpc('terminal.resize', { sessionId: session.current, cols: term.cols, rows: term.rows }).catch(() => {});
    };
    const observer = new ResizeObserver(resize); observer.observe(host.current); resize();
    const input = term.onData((data) => { if (session.current) void rpc('terminal.write', { sessionId: session.current, data }).catch((e) => setError(String(e))); });
    void (async () => {
      unlisten = await onEvaEvent((event) => { if (!session.current) pending.push(event); else show(event); });
      if (cancelled) { unlisten(); return; }
      const result = await rpc('terminal.open', { workspaceId, cols: term.cols, rows: term.rows });
      if (cancelled) return;
      session.current = result.id; sequence = result.sequence;
      term.write(result.output);
      for (const event of pending) show(event);
      pending.length = 0; resize(); term.focus();
    })().catch((e) => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; session.current = undefined; unlisten?.(); observer.disconnect(); input.dispose(); term.dispose(); };
  }, [workspaceId, generation]);
  return <div className="terminal-view">
    <div className="tools-toolbar"><span className="muted">Project terminal</span><span className="spacer" />
      <button onClick={() => { const id = session.current; void (id ? rpc('terminal.close', { sessionId: id }) : Promise.resolve()).then(() => setGeneration((n) => n + 1)).catch((e) => setError(String(e))); }}>New shell</button>
    </div>
    {error ? <div className="tools-error" role="alert">{error}</div> : null}
    <div className="terminal-host" ref={host} />
  </div>;
}
