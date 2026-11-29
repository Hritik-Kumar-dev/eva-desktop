// Command execution. Shell interpretation is opt-in and always high impact;
// the default path spawns a binary with an argv array (no metacharacter risk).

import { z } from 'zod';
import path from 'node:path';
import { assessCommand } from '@eva/permissions';
import { fail, ok, type ToolDefinition } from './types.js';

const PREVIEW_LIMIT = 8_000;

function preview(stdout: string, stderr: string): string {
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  return combined.length > PREVIEW_LIMIT ? `${combined.slice(0, PREVIEW_LIMIT)}\n…[truncated]` : combined;
}

/** Shell mode uses the platform's command interpreter (inputs are injectable for tests). */
export function shellArgv(
  command: string,
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env.COMSPEC
): string[] {
  if (platform === 'win32') {
    return [comspec || 'cmd.exe', '/d', '/s', '/c', command];
  }
  return ['/bin/sh', '-c', command];
}

export const runCommandTool: ToolDefinition<{
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  shell: boolean;
  env?: Record<string, string>;
}> = {
  name: 'run_command',
  description:
    'Run a program inside the workspace. Pass the binary in "command" and its arguments in "args"; no shell is used. Set shell=true only when shell syntax is genuinely required (always requires approval).',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Executable name or path' },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Arguments, passed without shell interpretation',
      },
      cwd: { type: 'string', description: 'Relative working directory (default ".")' },
      timeoutMs: { type: 'number', description: 'Timeout in ms (default 120000)' },
      shell: {
        type: 'boolean',
        description: 'Run "command" through the system shell (dangerous, requires approval)',
      },
      env: {
        type: 'object',
        description: 'Additional environment variables for this call',
      },
    },
    required: ['command'],
  },
  schema: z.object({
    command: z.string().min(1).max(500),
    args: z.array(z.string().max(20_000)).max(200).default([]),
    cwd: z.string().default('.'),
    timeoutMs: z.number().int().min(1_000).max(30 * 60_000).default(120_000),
    shell: z.boolean().default(false),
    env: z.record(z.string(), z.string()).optional(),
  }),
  assess: (args) => {
    const argv = args.shell ? shellArgv(args.command) : [args.command, ...args.args];
    const escalation = assessCommand(argv);
    return {
      title: args.shell ? 'Run shell command' : 'Run command',
      preview: argv.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' '),
      reason:
        escalation?.reason ??
        (args.shell
          ? 'Shell mode interprets metacharacters and requires explicit approval'
          : 'Runs a program in the workspace'),
      ...(args.shell ? { category: 'high_impact' as const, destructive: true } : {}),
      ...(escalation ? { category: escalation.category, destructive: escalation.destructive } : {}),
    };
  },
  execute: async (args, context) => {
    const resolvedCwd = await context.executor.resolve(args.cwd);
    if (!resolvedCwd.ok) return fail(resolvedCwd.code, resolvedCwd.reason);
    if (!args.shell && /[/\\]/.test(args.command)) {
      // Absolute binaries outside the workspace (e.g. /bin/bash) are fine, but
      // a relative path must stay inside the workspace.
      if (!path.isAbsolute(args.command)) {
        const checked = await context.executor.resolve(args.command);
        if (!checked.ok) return fail(checked.code, checked.reason);
      }
    }

    const argv = args.shell ? shellArgv(args.command) : [args.command, ...args.args];

    const result = await context.executor.exec(argv, {
      cwd: resolvedCwd.relativePath,
      timeoutMs: args.timeoutMs,
      signal: context.signal,
      env: args.env,
      onStdout: (chunk) => context.onOutput?.('stdout', chunk),
      onStderr: (chunk) => context.onOutput?.('stderr', chunk),
    });

    const data = {
      command: argv[0],
      args: argv.slice(1),
      code: result.code,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      aborted: result.aborted,
      truncated: result.truncated,
    };

    if (result.aborted) {
      return {
        ...fail('cancelled', `Command cancelled: ${argv.join(' ')}`),
        data,
        preview: preview(result.stdout, result.stderr),
      };
    }

    if (result.timedOut) {
      return {
        ...fail(
          'tool_timeout',
          `Command timed out after ${args.timeoutMs}ms: ${argv.join(' ')}`,
          'Increase timeoutMs for a known-slow command, or narrow the work.'
        ),
        data,
        preview: preview(result.stdout, result.stderr),
      };
    }

    if (result.code !== 0) {
      return {
        ...fail(
          'tool_failed',
          `Command exited with code ${result.code ?? 'none'}: ${argv.join(' ')}`,
          result.stderr.split('\n').slice(0, 5).join('\n') || undefined
        ),
        data,
        preview: preview(result.stdout, result.stderr),
      };
    }

    return {
      ...ok(`Ran ${argv[0]} (exit 0, ${result.durationMs}ms)`, data, preview(result.stdout, result.stderr)),
    };
  },
};

export function shellTools(): ToolDefinition[] {
  return [runCommandTool] as ToolDefinition[];
}
