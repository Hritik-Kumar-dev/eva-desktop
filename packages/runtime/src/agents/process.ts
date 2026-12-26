// Process manager for real coding-agent CLIs.
//
// Every launch uses an argv array with Bun.spawn (never a shell string), runs
// in the workspace root, streams stdout/stderr incrementally, supports
// cancellation with SIGTERM followed by SIGKILL, and captures the real exit
// code. A separate PTY path is available for interactive agents; it is kept
// here so adapters can opt in without changing the chat layer.

import { randomUUID } from 'node:crypto';

export interface AgentProcessResult {
  code: number;
  aborted: boolean;
  timedOut: boolean;
}

export interface RunAgentProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  signal: AbortSignal;
  onStdout: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  timeoutMs?: number;
  cols?: number;
  rows?: number;
}

export interface AgentPtyOptions {
  executable: string;
  args: string[];
  cwd: string;
  cols?: number;
  rows?: number;
  onData: (chunk: string) => void;
  onExit?: (code: number) => void;
}

export interface AgentPty {
  id: string;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
  exited: Promise<number>;
}

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'SSH_AUTH_SOCK',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
];

// Credentials some CLIs read from the environment. Only names are inspected;
// values are passed to the child and are never returned, logged or persisted.
const ENV_PATTERN =
  /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|OPENROUTER|OPENCODE|KIRO|AWS|AZURE|CLAUDE|CODEX|AIDER|GIT)_/;

export function agentEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ENV_ALLOWLIST.includes(key) || ENV_PATTERN.test(key)) env[key] = value;
  }
  env.NO_COLOR = '1';
  env.CI = source.CI ?? '';
  return env;
}

/** Strip ANSI control sequences for chat rendering; PTY consumers keep raw data. */
export function stripAnsi(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g,
    ''
  );
}

/**
 * Removes ANSI control sequences from a stream, including sequences split
 * across chunks. CLIs routinely write the escape prefix and the rest of a
 * coloured error in separate writes, which a per-chunk strip cannot remove.
 */
export class AnsiStripper {
  private pending = '';

  push(chunk: string): string {
    const text = this.pending + chunk;
    this.pending = '';
    const start = incompleteEscapeStart(text);
    if (start === -1) return stripAnsi(text);
    this.pending = text.slice(start);
    return stripAnsi(text.slice(0, start));
  }

  flush(): string {
    const rest = stripAnsi(this.pending);
    this.pending = '';
    return rest;
  }
}

/** Index of a trailing escape sequence that has not received its final byte. */
function incompleteEscapeStart(text: string): number {
  const escape = Math.max(text.lastIndexOf('\u001b'), text.lastIndexOf('\u009b'));
  if (escape === -1) return -1;
  const rest = text.slice(escape);
  if (rest.startsWith('\u009b') || rest.startsWith('\u001b[')) {
    const body = rest.slice(rest[0] === '\u009b' ? 1 : 2);
    for (const character of body) {
      const code = character.charCodeAt(0);
      if (code >= 0x40 && code <= 0x7e) return -1;
    }
    return escape;
  }
  if (rest.startsWith('\u001b]')) {
    const body = rest.slice(2);
    return body.includes('\u0007') || body.includes('\u001b\\') ? -1 : escape;
  }
  return rest === '\u001b' ? escape : -1;
}

async function pump(
  stream: ReadableStream<Uint8Array> | undefined,
  onChunk: (chunk: string) => void
): Promise<void> {
  if (!stream) return;
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) onChunk(text);
  }
  const tail = decoder.decode();
  if (tail) onChunk(tail);
}

/** Signal the whole process tree so shell wrappers cannot orphan children. */
function signalTree(child: Bun.Subprocess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
    return;
  }
  try {
    if (typeof child.pid === 'number') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

export class AgentProcessManager {
  private children = new Set<Bun.Subprocess>();
  private ptys = new Map<string, { terminal: Bun.Terminal; process: Bun.Subprocess }>();

  async run(options: RunAgentProcessOptions): Promise<AgentProcessResult> {
    let aborted = false;
    let timedOut = false;
    let child: Bun.Subprocess;
    try {
      child = Bun.spawn([options.executable, ...options.args], {
        cwd: options.cwd,
        env: agentEnvironment(),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      throw new Error(
        `Could not start ${options.executable}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    this.children.add(child);

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      signalTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode !== null) return;
        signalTree(child, 'SIGKILL');
      }, 2_000);
      killTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeout.unref?.();

    try {
      await Promise.all([
        pump(child.stdout as ReadableStream<Uint8Array> | undefined, options.onStdout),
        pump(child.stderr as ReadableStream<Uint8Array> | undefined, (chunk) => options.onStderr?.(chunk)),
      ]);
      const code = await child.exited;
      return { code: code ?? -1, aborted, timedOut };
    } finally {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener('abort', onAbort);
      this.children.delete(child);
    }
  }

  openPty(options: AgentPtyOptions): AgentPty {
    const id = randomUUID();
    const decoder = new TextDecoder();
    const terminal = new Bun.Terminal({
      cols: options.cols ?? 100,
      rows: options.rows ?? 30,
      name: 'xterm-256color',
      data: (_terminal, bytes) => {
        const text = decoder.decode(bytes, { stream: true });
        if (text) options.onData(text);
      },
    });
    let child: Bun.Subprocess;
    try {
      child = Bun.spawn([options.executable, ...options.args], {
        cwd: options.cwd,
        terminal,
        env: { ...agentEnvironment(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      terminal.close();
      throw error;
    }
    this.ptys.set(id, { terminal, process: child });
    const exited = child.exited.then(async (code) => {
      this.ptys.delete(id);
      // The PTY can report the child exit before its final buffered output is
      // delivered. Give the read callback one turn, then flush a split UTF-8
      // tail before closing and announcing the exit.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      const tail = decoder.decode();
      if (tail) options.onData(tail);
      try {
        terminal.close();
      } catch {
        // The terminal may already have been closed explicitly.
      }
      options.onExit?.(code);
      return code;
    });
    return {
      id,
      write: (data) => {
        if (child.exitCode === null) terminal.write(data);
      },
      resize: (cols, rows) => terminal.resize(cols, rows),
      close: () => this.closePty(id),
      exited,
    };
  }

  closePty(id: string): void {
    const entry = this.ptys.get(id);
    if (!entry) return;
    this.ptys.delete(id);
    try {
      entry.terminal.close();
    } catch {
      // Ignore a terminal that already closed.
    }
    if (entry.process.exitCode === null) {
      signalTree(entry.process, 'SIGTERM');
      const timer = setTimeout(() => {
        if (entry.process.exitCode === null) signalTree(entry.process, 'SIGKILL');
      }, 2_000);
      timer.unref?.();
      void entry.process.exited.finally(() => clearTimeout(timer));
    }
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.ptys.keys()]) this.closePty(id);
    for (const child of this.children) signalTree(child, 'SIGTERM');
    await Promise.allSettled([...this.children].map((child) => child.exited));
    this.children.clear();
  }
}
