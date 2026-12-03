// Runs one external agent prompt and normalizes its output. The runtime owns
// task/message persistence; this layer only launches the real CLI and reports
// what it actually emitted.

import type { AgentDefinition, AgentOutputEvent } from './adapters.js';
import { createLineBuffer } from './adapters.js';
import { AgentProcessManager, stripAnsi, type AgentProcessResult } from './process.js';

export interface ExternalAgentRunInput {
  definition: AgentDefinition;
  executable: string;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
  sessionId?: string;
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

    const result = await this.processes.run({
      executable: input.executable,
      args: definition.buildArgs({ prompt: input.prompt, ...(sessionId ? { sessionId } : {}) }),
      cwd: input.cwd,
      signal: input.signal,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      onStdout: (chunk) => {
        if (lineBuffer) {
          lineBuffer.push(chunk);
          return;
        }
        const text = stripAnsi(chunk);
        if (text) input.onEvent({ type: 'text', text });
      },
      onStderr: (chunk) => {
        stderr = (stderr + stripAnsi(chunk)).slice(-8_000);
        input.onStderr?.(chunk);
      },
    });

    lineBuffer?.flush();
    return {
      ...result,
      ...(sessionId ? { sessionId } : {}),
      stderr: stderr.trim(),
      ...(agentError ? { error: agentError } : {}),
    };
  }
}
