// Runs one external agent prompt and normalizes its output. The runtime owns
// task/message persistence; this layer only launches the real CLI and reports
// what it actually emitted.

import type { AgentDefinition, AgentMcpServer, AgentOutputEvent } from './adapters.js';
import { createLineBuffer } from './adapters.js';
import { AgentProcessManager, AnsiStripper, type AgentProcessResult } from './process.js';
import type { AutonomyPreset } from '@eva/shared';

export interface ExternalAgentRunInput {
  definition: AgentDefinition;
  executable: string;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
  sessionId?: string;
  /** The user's autonomy preset, mapped by each adapter to the CLI's own permissions. */
  autonomy?: AutonomyPreset;
  mcp?: AgentMcpServer;
  onEvent: (event: AgentOutputEvent) => void;
  onStderr?: (chunk: string) => void;
  timeoutMs?: number;
}

export interface ExternalAgentRunResult extends AgentProcessResult {
  sessionId?: string;
  stderr: string;
  /** An error explicitly reported by the agent's structured output. */
  error?: string;
}

export class ExternalAgentRunner {
  constructor(private readonly processes: AgentProcessManager) {}

  async run(input: ExternalAgentRunInput): Promise<ExternalAgentRunResult> {
    const { definition } = input;
    let sessionId = input.sessionId;
    let stderr = '';
    let agentError: string | undefined;

    const handleEvent = (event: AgentOutputEvent) => {
      if (event.type === 'session') {
        sessionId = event.id;
        return;
      }
      if (event.type === 'error') agentError = event.message;
      input.onEvent(event);
    };

    const lineBuffer = definition.parseLine
      ? createLineBuffer((line) => {
          for (const event of definition.parseLine!(line)) handleEvent(event);
        })
      : undefined;
    // Streams can split an escape sequence across writes, so both channels are
    // filtered statefully rather than chunk by chunk.
    const stdoutAnsi = new AnsiStripper();
    const stderrAnsi = new AnsiStripper();

    const result = await this.processes.run({
      executable: input.executable,
      args: definition.buildArgs({
        prompt: input.prompt,
        ...(sessionId ? { sessionId } : {}),
        ...(input.autonomy ? { autonomy: input.autonomy } : {}),
        ...(input.mcp ? { mcp: input.mcp } : {}),
      }),
      cwd: input.cwd,
      signal: input.signal,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      onStdout: (chunk) => {
        if (lineBuffer) {
          lineBuffer.push(chunk);
          return;
        }
        const text = stdoutAnsi.push(chunk);
        if (text) input.onEvent({ type: 'text', text });
      },
      onStderr: (chunk) => {
        const text = stderrAnsi.push(chunk);
        if (!text) return;
        stderr = (stderr + text).slice(-8_000);
        input.onStderr?.(text);
      },
    });

    lineBuffer?.flush();
    const stdoutTail = stdoutAnsi.flush();
    if (stdoutTail) input.onEvent({ type: 'text', text: stdoutTail });
    const stderrTail = stderrAnsi.flush();
    if (stderrTail) {
      stderr = (stderr + stderrTail).slice(-8_000);
      input.onStderr?.(stderrTail);
    }
    return {
      ...result,
      ...(sessionId ? { sessionId } : {}),
      stderr: stderr.trim(),
      ...(agentError ? { error: agentError } : {}),
    };
  }
}
