import { randomUUID } from 'node:crypto';
import type { EvaEvent, Workspace } from '@eva/shared';

interface Session {
  id: string; workspaceId: string; process: Bun.Subprocess; terminal: Bun.Terminal;
  output: string; sequence: number; exited: boolean;
}

/** The user's login shell, or the platform default when SHELL is unset. */
function defaultShell(): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return { command: process.env.COMSPEC || 'cmd.exe', args: [] };
  }
  return { command: process.env.SHELL || '/bin/bash', args: ['-l'] };
}

/** Real PTYs survive navigation and are isolated by project. */
export class TerminalManager {
  private sessions = new Map<string, Session>();
  constructor(private emit: (event: EvaEvent) => void) {}

  open(workspace: Workspace, cols = 100, rows = 30) {
    const existing = [...this.sessions.values()].find((s) => s.workspaceId === workspace.id && !s.exited);
    if (existing) return this.snapshot(existing);
    const id = randomUUID();
    const decoder = new TextDecoder();
    let session: Session;
    const terminal = new Bun.Terminal({ cols, rows, name: 'xterm-256color',
      data: (_terminal, bytes) => {
        if (!session) return;
        const data = decoder.decode(bytes, { stream: true });
        session.output = (session.output + data).slice(-200_000);
        this.emit({ type: 'terminal.output', sessionId: id, workspaceId: workspace.id, data, sequence: ++session.sequence });
      },
    });
    try {
      const shell = defaultShell();
      const child = Bun.spawn([shell.command, ...shell.args], {
        cwd: workspace.root, terminal, env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      });
      session = { id, workspaceId: workspace.id, process: child, terminal, output: '', sequence: 0, exited: false };
      this.sessions.set(id, session);
      void child.exited.then((code) => {
        session.exited = true;
        terminal.close();
        this.emit({ type: 'terminal.exit', sessionId: id, code });
      });
      return this.snapshot(session);
    } catch (error) { terminal.close(); throw error; }
  }
  private snapshot(s: Session) { return { id: s.id, workspaceId: s.workspaceId, output: s.output, sequence: s.sequence, exited: s.exited }; }
  private require(id: string) {
    const session = this.sessions.get(id);
    if (!session || session.exited) throw new Error('Terminal session ended. Open a new terminal.');
    return session;
  }
  write(id: string, data: string) { this.require(id).terminal.write(data); }
  resize(id: string, cols: number, rows: number) { this.require(id).terminal.resize(cols, rows); }
  close(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.terminal.close(); // SIGHUP to the controlling shell and its foreground job.
    session.process.kill();
    const timer = setTimeout(() => {
      if (session.process.exitCode !== null) return;
      try { session.process.kill('SIGKILL'); } catch { session.process.kill(); }
    }, 2000);
    timer.unref();
    void session.process.exited.finally(() => clearTimeout(timer));
    this.sessions.delete(id);
  }
  async shutdown() {
    const sessions = [...this.sessions.values()];
    for (const s of sessions) this.close(s.id);
    await Promise.allSettled(sessions.map((s) => s.process.exited));
  }
}
