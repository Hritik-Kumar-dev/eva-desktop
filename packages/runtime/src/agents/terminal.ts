// Interactive terminal sessions for external coding agents.
//
// This sits beside the non-interactive runner: the same discovered executable
// is launched in a real PTY in the project root, but the user drives the CLI's
// own TUI. Sessions are scoped by workspace, agent and conversation so one
// agent's terminal is never reused for another.

import type { EvaEvent } from '@eva/shared';
import type { AgentDefinition } from './adapters.js';
import { AgentProcessManager, type AgentPty } from './process.js';

export interface AgentTerminalSnapshot {
  id: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
  output: string;
  sequence: number;
  exited: boolean;
}

interface OpenInput {
  /** Agent session record id, so persistence and the PTY share one identity. */
  id: string;
  workspaceId: string;
  cwd: string;
  agentId: string;
  conversationId: string;
  definition: AgentDefinition;
  executable: string;
  resumeId?: string;
  cols?: number;
  rows?: number;
}

interface Session {
  id: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
  key: string;
  pty: AgentPty;
  output: string;
  sequence: number;
  exited: boolean;
  closing: boolean;
}

export class AgentTerminalManager {
  private sessions = new Map<string, Session>();

  constructor(
    private readonly processes: AgentProcessManager,
    private readonly emit: (event: EvaEvent) => void,
    private readonly onExit: (sessionId: string, code: number, intentional: boolean) => void
  ) {}

  existing(workspaceId: string, agentId: string, conversationId: string): AgentTerminalSnapshot | undefined {
    const session = this.sessions.get(this.key(workspaceId, agentId, conversationId));
    return session && !session.exited ? this.snapshot(session) : undefined;
  }

  open(input: OpenInput): AgentTerminalSnapshot {
    const key = this.key(input.workspaceId, input.agentId, input.conversationId);
    const existing = this.sessions.get(key);
    if (existing && !existing.exited) return this.snapshot(existing);

    let session: Session | undefined;
    const pty = this.processes.openPty({
      executable: input.executable,
      args: input.definition.buildInteractiveArgs({
        ...(input.resumeId ? { sessionId: input.resumeId } : {}),
      }),
      cwd: input.cwd,
      ...(input.cols ? { cols: input.cols } : {}),
      ...(input.rows ? { rows: input.rows } : {}),
      onData: (data) => {
        if (!session) return;
        session.output = (session.output + data).slice(-400_000);
        this.emit({
          type: 'agent.pty.output',
          sessionId: session.id,
          workspaceId: session.workspaceId,
          agentId: session.agentId,
          data,
          sequence: ++session.sequence,
        });
      },
      onExit: (code) => {
        if (!session) return;
        session.exited = true;
        this.emit({
          type: 'agent.pty.exit',
          sessionId: session.id,
          workspaceId: session.workspaceId,
          agentId: session.agentId,
          code,
        });
        this.onExit(session.id, code, session.closing);
        if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
      },
    });

    session = {
      id: input.id,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      agentId: input.agentId,
      key,
      pty,
      output: '',
      sequence: 0,
      exited: false,
      closing: false,
    };
    this.sessions.set(key, session);
    return this.snapshot(session);
  }

  write(sessionId: string, data: string): boolean {
    const session = this.find(sessionId);
    if (!session || session.exited) return false;
    session.pty.write(data);
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    const session = this.find(sessionId);
    if (!session || session.exited) return false;
    session.pty.resize(cols, rows);
    return true;
  }

  close(sessionId: string): void {
    const session = this.find(sessionId);
    if (!session) return;
    session.closing = true;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    session.pty.close();
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      session.closing = true;
      session.pty.close();
    }
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.pty.exited));
  }

  private find(sessionId: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.id === sessionId) return session;
    }
    return undefined;
  }

  private snapshot(session: Session): AgentTerminalSnapshot {
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      conversationId: session.conversationId,
      agentId: session.agentId,
      output: session.output,
      sequence: session.sequence,
      exited: session.exited,
    };
  }

  private key(workspaceId: string, agentId: string, conversationId: string): string {
    return `${workspaceId}\u0000${agentId}\u0000${conversationId}`;
  }
}
