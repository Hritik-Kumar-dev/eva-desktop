// Agent adapters describe how EVA invokes an installed coding-agent CLI.
//
// EVA never re-implements an external agent. It builds an argv array from the
// CLI's documented non-interactive interface, streams the real process output,
// and leaves authentication, models and permission policy to that agent.
// Capabilities are declared per adapter; callers must degrade gracefully when a
// capability is absent rather than pretending it exists.

import type { AgentCapability, AgentKind, AutonomyPreset } from '@eva/shared';

export type AgentOutputEvent =
  | { type: 'text'; text: string }
  | { type: 'session'; id: string }
  | { type: 'tool_start'; id: string; name: string; args?: unknown }
  | { type: 'tool_end'; id: string; ok: boolean; preview: string }
  | { type: 'notice'; message: string }
  | { type: 'error'; message: string };

/** An MCP server Eva offers to an agent for one run. */
export interface AgentMcpServer {
  configFile: string;
  /** Tool prefix the agent may call without its own prompt; Eva asks instead. */
  allow: string;
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  kind: AgentKind;
  /** Executable names, most preferred first. */
  binaries: string[];
  capabilities: AgentCapability[];
  versionArgs: string[];
  /** Config/auth locations relative to the user's home, for status display. */
  configPaths: string[];
  authEnv: string[];
  configHint: string;
  /** Build the argv (after the executable) for one prompt. */
  buildArgs(input: { prompt: string; sessionId?: string; autonomy?: AutonomyPreset; mcp?: AgentMcpServer }): string[];
  /** Build the argv for the CLI's native interactive terminal UI. */
  buildInteractiveArgs(input: { sessionId?: string }): string[];
  /** Parse one complete stdout line into normalized activity events. */
  parseLine?(line: string): AgentOutputEvent[];
}

const rawText = (line: string): AgentOutputEvent[] => {
  if (!line.trim()) return [];
  return [{ type: 'text', text: `${line}\n` }];
};

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
        return (block as { text: string }).text;
      }
      return '';
    })
    .join('');
}

/** Claude Code `--print --output-format stream-json` emits one JSON object per line. */
function parseClaudeLine(line: string): AgentOutputEvent[] {
  const json = parseJsonLine(line);
  if (!json) return rawText(line);
  const events: AgentOutputEvent[] = [];
  const sessionId = asString(json.session_id) ?? asString(json.sessionId);
  if (sessionId) events.push({ type: 'session', id: sessionId });

  if (json.type === 'assistant') {
    const message = json.message as { content?: unknown } | undefined;
    if (Array.isArray(message?.content)) {
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (block.type === 'text') {
          const text = asString(block.text);
          if (text) events.push({ type: 'text', text });
        } else if (block.type === 'tool_use') {
          const id = asString(block.id);
          if (id) {
            events.push({
              type: 'tool_start',
              id,
              name: asString(block.name) ?? 'tool',
              args: block.input,
            });
          }
        }
      }
    }
  }

  if (json.type === 'user') {
    const message = json.message as { content?: unknown } | undefined;
    if (Array.isArray(message?.content)) {
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (block.type !== 'tool_result') continue;
        const id = asString(block.tool_use_id);
        if (!id) continue;
        events.push({
          type: 'tool_end',
          id,
          ok: block.is_error !== true,
          preview: contentText(block.content).slice(0, 2000),
        });
      }
    }
  }

  if (json.type === 'system' && json.subtype === 'permission_denied') {
    events.push({
      type: 'notice',
      message: `Claude Code was not allowed to use ${asString(json.tool_name) ?? 'a tool'}. Raise the autonomy level in Settings, or use the interactive terminal to approve it.`,
    });
  }

  if (json.type === 'result' && json.is_error === true) {
    events.push({
      type: 'error',
      message: asString(json.result) ?? asString(json.error) ?? 'Claude Code reported an error.',
    });
  }

  if (json.type === 'system' && json.subtype === 'init') {
    events.push({ type: 'notice', message: `Claude Code session started (${asString(json.model) ?? 'configured model'}).` });
  }

  return events;
}

/** Codex `exec --json` emits JSONL thread/item events. */
function parseCodexLine(line: string): AgentOutputEvent[] {
  const json = parseJsonLine(line);
  if (!json) return rawText(line);
  const events: AgentOutputEvent[] = [];

  const sessionId = asString(json.thread_id) ?? asString(json.session_id);
  if (json.type === 'thread.started' && sessionId) {
    events.push({ type: 'session', id: sessionId });
  }

  if (json.type === 'error' || json.type === 'turn.failed') {
    const message =
      asString(json.message) ??
      asString((json.error as Record<string, unknown> | undefined)?.message) ??
      'Codex reported an error.';
    events.push({ type: 'error', message });
  }

  if (json.type === 'item.completed' || json.type === 'item.started') {
    const item = json.item as Record<string, unknown> | undefined;
    const itemType = asString(item?.type);
    if (itemType === 'agent_message') {
      const text = asString(item?.text);
      if (text) events.push({ type: 'text', text: `${text}\n` });
    } else if (itemType === 'command_execution' || itemType === 'command') {
      const id = asString(item?.id) ?? `cmd-${Date.now()}`;
      if (json.type === 'item.started') {
        events.push({
          type: 'tool_start',
          id,
          name: 'shell',
          args: { command: asString(item?.command) ?? '' },
        });
      } else {
        events.push({
          type: 'tool_end',
          id,
          ok: item?.exit_code === 0 || item?.status === 'completed',
          preview: asString(item?.aggregated_output)?.slice(0, 2000) ?? '',
        });
      }
    } else if (itemType === 'file_change') {
      const id = asString(item?.id) ?? `edit-${Date.now()}`;
      const paths = Array.isArray(item?.changes)
        ? (item.changes as Array<Record<string, unknown>>).map((change) => asString(change.path)).filter(Boolean)
        : [];
      if (json.type === 'item.started') {
        events.push({ type: 'tool_start', id, name: 'apply_patch', args: { paths } });
      } else {
        events.push({
          type: 'tool_end',
          id,
          ok: item?.status === 'completed' || item?.exit_code === 0,
          preview: paths.join(', '),
        });
      }
    } else if (itemType === 'mcp_tool_call') {
      const id = asString(item?.id) ?? `mcp-${Date.now()}`;
      if (json.type === 'item.started') {
        events.push({
          type: 'tool_start',
          id,
          name: asString(item?.tool) ?? 'mcp',
          args: item?.arguments,
        });
      } else {
        events.push({
          type: 'tool_end',
          id,
          ok: item?.status === 'completed',
          preview: asString(item?.result)?.slice(0, 2000) ?? '',
        });
      }
    }
  }

  return events;
}

/**
 * A headless Claude Code run cannot show permission prompts, so anything that
 * would prompt is refused. The mode therefore has to follow the EVA preset:
 * file edits under balanced/trusted, everything only under full access.
 * Strict keeps the CLI's own default, since there is nobody to ask.
 */
function claudePermissionMode(autonomy: AutonomyPreset): string | undefined {
  if (autonomy === 'readonly') return 'plan';
  if (autonomy === 'full-access') return 'bypassPermissions';
  if (autonomy === 'strict') return undefined;
  return 'acceptEdits';
}

function claudeArgs({ prompt, sessionId, autonomy = 'balanced', mcp }: { prompt: string; sessionId?: string; autonomy?: AutonomyPreset; mcp?: AgentMcpServer }): string[] {
  const mode = claudePermissionMode(autonomy);
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...(mode ? ['--permission-mode', mode] : []),
    ...(sessionId ? ['--resume', sessionId] : []),
    ...(mcp ? ['--mcp-config', mcp.configFile, '--allowedTools', mcp.allow] : []),
    // Keeps a prompt that starts with "-" from being read as an option.
    '--',
    prompt,
  ];
}

function codexArgs({ prompt, sessionId }: { prompt: string; sessionId?: string }): string[] {
  // EVA can open non-git folders (quick chat); Codex otherwise refuses them.
  // This flag only skips its repository precondition, not its sandbox policy.
  return sessionId
    ? ['exec', '--json', '--skip-git-repo-check', 'resume', sessionId, prompt]
    : ['exec', '--json', '--skip-git-repo-check', prompt];
}

export const NATIVE_AGENT: AgentDefinition = {
  id: 'native',
  name: 'EVA Native',
  description: "EVA's built-in agent, tools, approvals and model routing.",
  kind: 'native',
  binaries: [],
  capabilities: [
    'streaming',
    'interactive',
    'structured_events',
    'permissions',
    'file_operations',
    'cancellation',
  ],
  versionArgs: [],
  configPaths: [],
  authEnv: [],
  configHint: 'Configured with EVA providers and model roles.',
  buildArgs: () => [],
  buildInteractiveArgs: () => [],
};

export const EXTERNAL_AGENTS: AgentDefinition[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic Claude Code, using its own login, settings and model.',
    kind: 'external',
    binaries: ['claude'],
    capabilities: [
      'streaming',
      'interactive',
      'session_resume',
      'structured_events',
      'permissions',
      'file_operations',
      'cancellation',
    ],
    versionArgs: ['--version'],
    configPaths: ['.claude.json', '.claude/settings.json'],
    authEnv: ['ANTHROPIC_API_KEY'],
    configHint: 'Uses your Claude Code login (~/.claude.json) or ANTHROPIC_API_KEY.',
    buildArgs: claudeArgs,
    buildInteractiveArgs: ({ sessionId }) => (sessionId ? ['--resume', sessionId] : []),
    parseLine: parseClaudeLine,
  },
  {
    id: 'codex-cli',
    name: 'Codex CLI',
    description: 'OpenAI Codex CLI, using its own authentication and configuration.',
    kind: 'external',
    binaries: ['codex'],
    capabilities: [
      'streaming',
      'interactive',
      'session_resume',
      'structured_events',
      'permissions',
      'file_operations',
      'cancellation',
    ],
    versionArgs: ['--version'],
    configPaths: ['.codex/auth.json', '.codex/config.toml'],
    authEnv: ['OPENAI_API_KEY'],
    configHint: 'Uses your Codex login (~/.codex/auth.json) or OPENAI_API_KEY.',
    buildArgs: codexArgs,
    buildInteractiveArgs: ({ sessionId }) => (sessionId ? ['resume', sessionId] : []),
    parseLine: parseCodexLine,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    description: 'OpenCode CLI with its own provider credentials and agents.',
    kind: 'external',
    binaries: ['opencode'],
    capabilities: ['streaming', 'interactive', 'permissions', 'file_operations', 'cancellation'],
    versionArgs: ['--version'],
    configPaths: ['.local/share/opencode/auth.json', '.config/opencode/opencode.json'],
    authEnv: ['OPENCODE_API_KEY'],
    configHint: 'Uses your OpenCode auth (~/.local/share/opencode/auth.json).',
    buildArgs: ({ prompt }) => ['run', prompt],
    buildInteractiveArgs: ({ sessionId }) => (sessionId ? ['--session', sessionId] : []),
  },
  {
    id: 'kiro-cli',
    name: 'Kiro CLI',
    description: 'Kiro CLI chat, using its existing agent profiles and model settings.',
    kind: 'external',
    binaries: ['kiro-cli'],
    capabilities: ['streaming', 'interactive', 'permissions', 'file_operations', 'cancellation'],
    versionArgs: ['--version'],
    configPaths: ['.kiro', '.aws/sso/cache'],
    authEnv: ['KIRO_API_KEY'],
    configHint: 'Uses your Kiro CLI configuration (~/.kiro).',
    // Kiro refuses file writes and shell commands in non-interactive mode unless
    // those tools are trusted. Reads are always trusted, writes unless the user
    // chose read-only or strict, and shell commands only under full access.
    buildArgs: ({ prompt, autonomy = 'balanced' }) => {
      const tools = ['fs_read'];
      if (autonomy !== 'readonly' && autonomy !== 'strict') tools.push('fs_write');
      if (autonomy === 'full-access') tools.push('execute_bash');
      return ['chat', '--no-interactive', `--trust-tools=${tools.join(',')}`, prompt];
    },
    buildInteractiveArgs: ({ sessionId }) => (sessionId ? ['chat', '--resume-id', sessionId] : ['chat']),
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI with its own OAuth login or API key.',
    kind: 'external',
    binaries: ['gemini'],
    capabilities: ['streaming', 'interactive', 'permissions', 'file_operations', 'cancellation'],
    versionArgs: ['--version'],
    configPaths: ['.gemini/oauth_creds.json', '.gemini/settings.json'],
    authEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    configHint: 'Uses your Gemini CLI login (~/.gemini) or GEMINI_API_KEY.',
    buildArgs: ({ prompt }) => ['-p', prompt],
    buildInteractiveArgs: () => [],
  },
  {
    id: 'aider',
    name: 'Aider',
    description: 'Aider pair programmer, using your Aider configuration and model.',
    kind: 'external',
    binaries: ['aider'],
    capabilities: ['streaming', 'interactive', 'permissions', 'file_operations', 'cancellation'],
    versionArgs: ['--version'],
    configPaths: ['.aider.conf.yml', '.aider.model.settings.yml'],
    authEnv: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    configHint: 'Uses your Aider config (~/.aider.conf.yml) and provider API keys.',
    buildArgs: ({ prompt }) => ['--message', prompt],
    buildInteractiveArgs: () => [],
  },
];

export function agentDefinition(id: string): AgentDefinition | undefined {
  if (id === NATIVE_AGENT.id) return NATIVE_AGENT;
  return EXTERNAL_AGENTS.find((agent) => agent.id === id);
}

export function isKnownAgent(id: string): boolean {
  return Boolean(agentDefinition(id));
}

/**
 * Split streamed stdout into complete lines while preserving the final partial
 * line. Used for JSONL protocols; raw-text agents can ignore this and stream
 * chunks directly.
 */
export function createLineBuffer(onLine: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let pending = '';
  return {
    push(chunk: string) {
      pending += chunk;
      let index = pending.indexOf('\n');
      while (index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, '');
        pending = pending.slice(index + 1);
        if (line) onLine(line);
        index = pending.indexOf('\n');
      }
    },
    flush() {
      if (pending.trim()) onLine(pending);
      pending = '';
    },
  };
}
