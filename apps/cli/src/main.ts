#!/usr/bin/env bun
// Headless Eva CLI. A thin client of Eva Core: it owns argument parsing and
// terminal rendering only. The same runtime drives the desktop application.

import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  EvaError,
  type AutonomyPreset,
  type EvaEvent,
  type ProviderKind,
} from '@eva/shared';
import { createEvaRuntime, type EvaRuntime } from '@eva/runtime';

const PROVIDER_KINDS: ProviderKind[] = [
  'ollama',
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'openai-compatible',
];

const CLOUD_KINDS = new Set<ProviderKind>(['openai', 'anthropic', 'gemini', 'openrouter']);

interface Args {
  command: 'chat' | 'inspect' | 'doctor' | 'help' | 'version';
  workspace?: string;
  message?: string;
  model?: string;
  provider?: ProviderKind;
  baseUrl?: string;
  autonomy?: AutonomyPreset;
  json: boolean;
  yes: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: 'chat', json: false, yes: process.env.EVA_AUTO_APPROVE === '1' };
  const [first, ...rest] = argv;
  if (first && ['chat', 'inspect', 'doctor', 'help', 'version'].includes(first)) {
    args.command = first as Args['command'];
  } else if (first && !first.startsWith('-')) {
    args.message = [first, ...rest].join(' ');
    return args;
  }

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    const next = () => rest[++i];
    switch (token) {
      case '--workspace':
      case '-w':
        args.workspace = next();
        break;
      case '--message':
      case '-m':
        args.message = next();
        break;
      case '--model':
        args.model = next();
        break;
      case '--provider':
        args.provider = next() as ProviderKind;
        break;
      case '--base-url':
        args.baseUrl = next();
        break;
      case '--autonomy':
        args.autonomy = next() as AutonomyPreset;
        break;
      case '--json':
        args.json = true;
        break;
      case '--yes':
      case '-y':
        args.yes = true;
        break;
      case '--help':
      case '-h':
        args.command = 'help';
        break;
      case '--version':
      case '-v':
        args.command = 'version';
        break;
      default:
        break;
    }
  }
  return args;
}

function help(): void {
  console.log(`Eva — local-first coding agent (headless CLI)

Usage:
  eva chat [options]                Interactive session (default)
  eva "<request>"                   One-shot request
  eva inspect [-w DIR]              Show workspace facts
  eva doctor                        Check local prerequisites

Options:
  -w, --workspace DIR    Project directory (default: cwd)
  -m, --message TEXT     One-shot request
      --model NAME       Model to use
      --provider KIND    ${PROVIDER_KINDS.join(' | ')}
      --base-url URL     Override the provider endpoint
      --autonomy PRESET  readonly | strict | balanced | trusted
      --json             Machine-readable output for inspect/doctor
  -y, --yes              Auto-approve high-impact actions (never force-push)
  -h, --help             Show this help
  -v, --version          Print the version

Provider credentials are read from the OS keyring. Set a new key with
EVA_API_KEY in the environment when adding a cloud provider — never on the
command line.`);
}

function dataDir(): string {
  const base = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return process.env.EVA_DATA_DIR ?? path.join(base, 'eva-desktop');
}

interface RuntimeHandle {
  runtime: EvaRuntime;
  setSink: (sink: (event: EvaEvent) => void) => void;
}

async function makeRuntime(): Promise<RuntimeHandle> {
  const dir = dataDir();
  await mkdir(dir, { recursive: true });
  let sink: (event: EvaEvent) => void = () => {};
  const runtime = await createEvaRuntime({
    dataDir: dir,
    ...(process.env.EVA_API_URL ? { apiBaseUrl: process.env.EVA_API_URL } : {}),
    emit: (event) => sink(event),
  });
  return { runtime, setSink: (fn) => { sink = fn; } };
}

async function configureProvider(
  runtime: EvaRuntime,
  args: Args
): Promise<{ providerId: string; model: string } | undefined> {
  const existing = (await runtime.handle('provider.list', {})) as {
    providers: Array<{ id: string; kind: ProviderKind; models: string[] }>;
  };

  // Respect providers already configured in the desktop app.
  if (!args.provider && !args.model && existing.providers.length > 0) return undefined;

  const kind = args.provider ?? 'ollama';
  const match = existing.providers.find((provider) => provider.kind === kind);
  const apiKey = process.env.EVA_API_KEY;

  const provider = (await runtime.handle('provider.upsert', {
    ...(match ? { id: match.id } : {}),
    kind,
    label: kind,
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(args.model ? { models: [args.model] } : {}),
  })) as { id: string; models: string[] };

  let model = args.model;
  if (!model) {
    const discovered = (await runtime.handle('provider.models', { providerId: provider.id })) as {
      models: string[];
    };
    model = discovered.models[0];
  }
  if (!model) {
    throw new EvaError(
      'provider_misconfigured',
      `No model available for ${kind}`,
      kind === 'ollama'
        ? { hint: 'Run `ollama pull <model>` (for example `ollama pull qwen2.5-coder:7b`), then retry.' }
        : { hint: 'Pass --model with a model your key can access.' }
    );
  }

  await runtime.handle('provider.setRoles', {
    roles: { main: { providerId: provider.id, model }, fast: { providerId: provider.id, model } },
  });
  return { providerId: provider.id, model };
}

async function inspect(runtime: EvaRuntime, args: Args): Promise<void> {
  const workspace = (await runtime.handle('workspace.add', {
    path: path.resolve(args.workspace ?? process.cwd()),
  })) as Record<string, any>;

  if (args.json) {
    console.log(JSON.stringify(workspace, null, 2));
    return;
  }

  console.log(`Workspace: ${workspace.name}`);
  console.log(`Root:      ${workspace.root}`);
  console.log(
    `Git:       ${
      workspace.git.isRepository
        ? `${workspace.git.branch}${workspace.git.hasUncommittedChanges ? ' (dirty)' : ''}`
        : 'not a repository'
    }`
  );
  if (workspace.git.remoteUrl) console.log(`Remote:    ${workspace.git.remoteUrl}`);
  console.log(`Languages: ${workspace.project.languages.join(', ') || 'unknown'}`);
  console.log(`Tests:     ${workspace.project.testCommands.join(' | ') || 'none detected'}`);
  console.log(`Builds:    ${workspace.project.buildCommands.join(' | ') || 'none detected'}`);
  console.log(`Instructions: ${workspace.project.instructionFiles.join(', ') || 'none'}`);
}

async function doctor(runtime: EvaRuntime, json: boolean): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [
    { name: 'Bun', ok: true, detail: Bun.version },
    { name: 'Git', ok: Boolean(Bun.which('git')), detail: Bun.which('git') ?? 'not found' },
    {
      name: 'Keyring (secret-tool)',
      ok: Boolean(Bun.which('secret-tool')),
      detail: Bun.which('secret-tool') ?? 'missing libsecret; provider keys cannot be stored',
    },
    { name: 'Data dir', ok: true, detail: dataDir() },
  ];

  const health = (await runtime.handle('runtime.health', {})) as { ok: boolean };
  checks.push({ name: 'Runtime', ok: health.ok, detail: 'healthy' });

  const providers = (await runtime.handle('provider.list', {})) as {
    providers: Array<{ label: string; kind: ProviderKind; models: string[]; hasCredential: boolean }>;
  };

  if (json) {
    console.log(JSON.stringify({ checks, providers: providers.providers }, null, 2));
    return;
  }

  for (const check of checks) console.log(`${check.ok ? 'ok  ' : 'FAIL'}  ${check.name}: ${check.detail}`);
  console.log('');
  if (providers.providers.length === 0) {
    console.log('No AI provider configured. Add one with --provider, or in Eva Desktop settings.');
  }
  for (const provider of providers.providers) {
    console.log(
      `provider  ${provider.label} (${provider.kind})  models: ${provider.models.join(', ') || 'none'}  credential: ${provider.hasCredential ? 'stored' : 'none'}`
    );
  }
}

async function chat(runtime: EvaRuntime, args: Args, setSink: RuntimeHandle['setSink']): Promise<void> {
  const workspace = (await runtime.handle('workspace.add', {
    path: path.resolve(args.workspace ?? process.cwd()),
  })) as { id: string; name: string };

  const configured = await configureProvider(runtime, args);
  if (args.autonomy) await runtime.handle('settings.set', { patch: { autonomy: args.autonomy } });

  const terminal = Boolean(process.stdout.isTTY);
  let conversationId: string | undefined;
  let activeTask: string | undefined;
  let resolveTask: ((status: string) => void) | undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const decideApproval = async (event: Extract<EvaEvent, { type: 'approval.required' }>) => {
    const approval = event.approval;
    process.stdout.write(
      `\n\nApproval required — ${approval.title} [${approval.category}]\n` +
        `  ${approval.preview}\n` +
        `  ${approval.reason}\n` +
        (approval.paths.length ? `  paths: ${approval.paths.join(', ')}\n` : '')
    );
    let granted = args.yes;
    if (!args.yes) {
      const answer = await rl.question('  Approve? [y/N] ');
      granted = /^y(es)?$/i.test(answer.trim());
    }
    await runtime.handle('approval.respond', { approvalId: approval.id, granted });
    process.stdout.write(granted ? '  approved\n\n' : '  rejected\n\n');
  };

  setSink((event) => {
    switch (event.type) {
      case 'assistant.delta':
        if (terminal) process.stdout.write(event.text);
        break;
      case 'tool.started':
        if (terminal) process.stdout.write(`\n[tool] ${event.name}\n`);
        break;
      case 'tool.output':
        if (terminal && event.stream === 'stdout') process.stdout.write(event.chunk);
        break;
      case 'tool.completed':
        if (terminal) process.stdout.write(`[tool] ${event.name} ${event.ok ? 'ok' : 'failed'}\n`);
        break;
      case 'task.progress':
        if (terminal) process.stdout.write(`\n[progress] ${event.message}\n`);
        break;
      case 'approval.required':
        void decideApproval(event);
        break;
      case 'task.completed':
      case 'task.failed':
      case 'task.cancelled':
        if (event.taskId === activeTask) {
          resolveTask?.(event.type);
          resolveTask = undefined;
        }
        break;
      case 'runtime.error':
        console.error(`\n[runtime] ${event.message}`);
        break;
      default:
        break;
    }
  });

  const label = configured
    ? `${configured.model}${CLOUD_KINDS.has(args.provider ?? 'ollama') ? ' (cloud)' : ' (local)'}`
    : 'configured model';
  console.log(`Eva · ${workspace.name} · ${label}`);
  console.log('Type a request, /help for commands, /exit to quit.\n');

  const runTurn = async (content: string) => {
    const result = (await runtime.handle('chat.send', {
      workspaceId: workspace.id,
      ...(conversationId ? { conversationId } : {}),
      content,
      ...(args.model ? { model: args.model } : {}),
    })) as { taskId: string; conversationId: string };
    conversationId = result.conversationId;
    activeTask = result.taskId;

    const timeout = setTimeout(() => resolveTask?.('timeout'), 10 * 60_000);
    const status = await new Promise<string>((resolve) => {
      resolveTask = resolve;
    });
    clearTimeout(timeout);
    if (terminal) process.stdout.write('\n');
    if (status === 'task.failed') process.exitCode = 1;
    return status;
  };

  if (args.message) {
    await runTurn(args.message);
    rl.close();
    return;
  }

  for (;;) {
    const input = (await rl.question('› ')).trim();
    if (!input) continue;
    if (input === '/exit' || input === '/quit') break;
    if (input === '/clear') {
      conversationId = undefined;
      console.log('New conversation.');
      continue;
    }
    if (input === '/help') {
      console.log('/exit  quit   /clear  new conversation');
      continue;
    }
    await runTurn(input);
  }

  rl.close();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') return help();
  if (args.command === 'version') {
    console.log('eva-desktop 0.1.0');
    return;
  }

  const handle = await makeRuntime();
  try {
    if (args.command === 'inspect') await inspect(handle.runtime, args);
    else if (args.command === 'doctor') await doctor(handle.runtime, args.json);
    else await chat(handle.runtime, args, handle.setSink);
  } finally {
    await handle.runtime.shutdown();
  }
}

main().catch((error) => {
  console.error(EvaError.from(error).message);
  process.exit(1);
});
