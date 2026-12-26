// Eva runtime: the single owner of workspaces, the local executor, providers,
// tasks, approvals and persistence. It has no network listener; the Tauri shell
// (or the CLI) talks to it over stdin/stdout NDJSON.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_BASE_URLS,
  ModelRouter,
  createAdapter,
  isCloudKind,
  type LlmMessage,
  type ProviderAdapter,
} from '@eva/providers';
import { EvaDatabase, type ProviderRecord } from '@eva/database';
import {
  EvaApiClient,
  type ConnectedRepository,
} from '@eva/github';
import { ApprovalStore, decide } from '@eva/permissions';
import { rm, writeFile } from 'node:fs/promises';
import { SCREEN_SERVER, serveScreenTools } from './screen-mcp.js';
import {
  EvaError,
  PROTOCOL_VERSION,
  parseParams,
  redactString,
  type AgentInfo,
  type AutonomyPreset,
  type ClientMethod,
  type EvaEvent,
  type ModelRef,
  type ModelRoles,
  type ProviderSummary,
  type SessionUser,
  type TaskRecord,
  type Workspace,
} from '@eva/shared';
import { LocalExecutor } from './executor.js';
import { WorkspaceManager, parseGitHubRemote } from './workspace.js';
import { createSecretStore, type SecretStore } from './secrets.js';
import { createGitHubBridge } from './githubBridge.js';
import { createCodingRegistry, ComputerSession, computerControlSupported, computerTools } from '@eva/tools';
import { buildSystemPrompt, runAgentTurn } from '@eva/agent';
import { log } from './log.js';
import { prepareHistory } from './context.js';
import { TerminalManager } from './terminal.js';
import { BrowserManager } from './browser.js';
import { McpManager } from './mcp.js';
import { VoiceManager, voiceConfigSchema, type VoiceTarget } from './voice.js';
import { RECAP_INSTRUCTION, plainSpeech, spokenRecap } from './recap.js';
import {
  AgentProcessManager,
  AgentTerminalManager,
  ExternalAgentRunner,
  agentDefinition,
  discoverAgents,
  isKnownAgent,
  validateManualExecutable,
  type AgentDefinition,
  type AgentMcpServer,
  type AgentOutputEvent,
} from './agents/index.js';

function computeUnifiedDiff(filePath: string, before: string | null, after: string | null): string {
  const tmp = os.tmpdir();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const oldPath = path.join(tmp, `eva-diff-old-${stamp}`);
  const newPath = path.join(tmp, `eva-diff-new-${stamp}`);
  try {
    fs.writeFileSync(oldPath, before ?? '', 'utf8');
    fs.writeFileSync(newPath, after ?? '', 'utf8');
    try {
      return execFileSync('git', ['diff', '--no-index', '--unified=3', '--no-ext-diff', '--', oldPath, newPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      const output = (error as { stdout?: string }).stdout;
      if (typeof output === 'string' && output.trim()) {
        return output.replace(oldPath, `a/${filePath}`).replace(newPath, `b/${filePath}`);
      }
      return '';
    }
  } finally {
    try { fs.unlinkSync(oldPath); } catch {}
    try { fs.unlinkSync(newPath); } catch {}
  }
}

const VERSION = '0.1.0';
const PROVIDER_SECRET_PREFIX = 'provider.';

/**
 * The first model of a provider is its default. A refreshed list must not hand
 * that position to whatever sorts first.
 */
export function preferredFirst(
  models: string[],
  record: { kind: string; models: string[] },
  requested?: string
): string[] {
  const preferred = [requested, record.models[0], record.kind === 'anthropic' ? 'claude-opus-5-6' : undefined]
    .find((model): model is string => Boolean(model) && models.includes(model!));
  return preferred ? [preferred, ...models.filter((model) => model !== preferred)] : models;
}
const AUTH_REFRESH_SECRET = 'auth.refresh';
const IGNORED_TREE_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.turbo', 'coverage', '.next']);
const MAX_READ_BYTES = 1024 * 1024;
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MEDIA_TYPES: Record<string, { kind: 'image' | 'video' | 'audio'; mime: string }> = {
  png: { kind: 'image', mime: 'image/png' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  gif: { kind: 'image', mime: 'image/gif' },
  webp: { kind: 'image', mime: 'image/webp' },
  avif: { kind: 'image', mime: 'image/avif' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  ico: { kind: 'image', mime: 'image/x-icon' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  webm: { kind: 'video', mime: 'video/webm' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  aac: { kind: 'audio', mime: 'audio/aac' },
};

function mediaTypeOf(filePath: string): { kind: 'image' | 'video' | 'audio'; mime: string } | undefined {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MEDIA_TYPES[ext];
}

type GitEntryKind = 'M' | 'A' | 'D' | 'R' | 'C' | '?' | 'U';

interface GitStatusEntry {
  path: string;
  origPath?: string;
  index: string;
  worktree: string;
  staged: boolean;
  unstaged: boolean;
  kind: GitEntryKind;
}

function parseGitStatus(stdout: string): {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  entries: GitStatusEntry[];
} {
  const tokens = stdout.split('\0');
  const header = (tokens.shift() ?? '').replace(/^## /, '');
  let branch = '';
  let upstream: string | undefined;

  if (header.startsWith('No commits yet on ')) {
    branch = header.slice('No commits yet on '.length);
  } else if (header.startsWith('HEAD (no branch)')) {
    branch = 'HEAD';
  } else {
    const plain = header.split(' [')[0] ?? '';
    const separator = plain.indexOf('...');
    branch = separator === -1 ? plain : plain.slice(0, separator);
    upstream = separator === -1 ? undefined : plain.slice(separator + 3);
  }

  const ahead = Number(/ahead (\d+)/.exec(header)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(header)?.[1] ?? 0);
  const entries: GitStatusEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 3) continue;
    const index = token[0] ?? ' ';
    const worktree = token[1] ?? ' ';
    const code = `${index}${worktree}`;
    const filePath = token.slice(3);
    if (!filePath) continue;

    let origPath: string | undefined;
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      origPath = tokens[i + 1];
      if (origPath !== undefined) i += 1;
    }

    const conflicted = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(code);
    const untracked = code === '??';
    let kind: GitEntryKind = 'M';
    if (untracked) kind = '?';
    else if (conflicted) kind = 'U';
    else if (index === 'R' || worktree === 'R') kind = 'R';
    else if (index === 'A' || worktree === 'A') kind = 'A';
    else if (index === 'D' || worktree === 'D') kind = 'D';
    else if (index === 'C' || worktree === 'C') kind = 'C';

    entries.push({
      path: filePath,
      ...(origPath ? { origPath } : {}),
      index,
      worktree,
      staged: !untracked && index !== ' ',
      unstaged: untracked || worktree !== ' ',
      kind,
    });
  }

  return { branch, ...(upstream ? { upstream } : {}), ahead, behind, entries };
}

/**
 * Porcelain status paths are repository-root relative. The UI and every other
 * runtime call work in workspace-relative paths, so strip the workspace prefix
 * and drop changes that live outside the opened project.
 */
function normalizeStatusPaths(
  parsed: ReturnType<typeof parseGitStatus>,
  prefix: string
): ReturnType<typeof parseGitStatus> {
  if (!prefix) return parsed;
  const inside = `${prefix}/`;
  const entries = parsed.entries.flatMap((entry) => {
    if (!entry.path.startsWith(inside)) return [];
    const original = entry.origPath;
    return [
      {
        ...entry,
        path: entry.path.slice(inside.length),
        ...(original && original.startsWith(inside)
          ? { origPath: original.slice(inside.length) }
          : { origPath: undefined }),
      },
    ];
  });
  return { ...parsed, entries };
}

async function fileExists(executor: LocalExecutor, relativePath: string): Promise<boolean> {
  try {
    await executor.stat(relativePath);
    return true;
  } catch {
    return false;
  }
}

async function searchWorkspaceFiles(
  executor: LocalExecutor,
  query: string,
  limit: number
): Promise<Array<{ path: string; type: 'file' }>> {
  const listed = await executor.exec(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: '.',
    timeoutMs: 20_000,
  });

  let paths: string[] = [];
  if (listed.code === 0) {
    paths = listed.stdout.split('\0').filter(Boolean);
  } else {
    const walk = async (relative: string): Promise<void> => {
      if (paths.length >= 4000) return;
      const children = await executor.readdir(relative);
      for (const child of children) {
        if (paths.length >= 4000) return;
        if (child.isDirectory && IGNORED_TREE_DIRS.has(child.name)) continue;
        const childPath = relative === '.' ? child.name : `${relative}/${child.name}`;
        if (child.isDirectory) await walk(childPath);
        else paths.push(childPath);
      }
    };
    await walk('.');
  }

  const needle = query.toLowerCase();
  return paths
    .filter((filePath) => filePath.toLowerCase().includes(needle))
    .sort((a, b) => {
      const aName = a.slice(a.lastIndexOf('/') + 1).toLowerCase();
      const bName = b.slice(b.lastIndexOf('/') + 1).toLowerCase();
      const aStarts = aName.startsWith(needle) ? 0 : 1;
      const bStarts = bName.startsWith(needle) ? 0 : 1;
      return aStarts - bStarts || a.length - b.length || a.localeCompare(b);
    })
    .slice(0, limit)
    .map((filePath) => ({ path: filePath, type: 'file' as const }));
}

function validateHunkPatch(patch: string, relativePath: string): void {
  const diffHeaders = patch.match(/^diff --git /gm) ?? [];
  if (diffHeaders.length !== 1) {
    throw new EvaError('validation', 'A hunk patch must describe exactly one file');
  }
  const plusLine = patch.split('\n').find((line) => line.startsWith('+++ '));
  const minusLine = patch.split('\n').find((line) => line.startsWith('--- '));
  if (!plusLine || !minusLine || !patch.split('\n').some((line) => line.startsWith('@@ '))) {
    throw new EvaError('validation', 'The hunk patch is incomplete');
  }
  const declared = plusLine.slice(4).trim().replace(/^b\//, '').replace(/^"(.*)"$/, '$1');
  if (declared !== relativePath) {
    throw new EvaError('validation', 'The hunk patch targets a different file');
  }
}

async function applyHunkPatch(
  executor: LocalExecutor,
  relativePath: string,
  patch: string,
  reverse: boolean,
  directory = ''
): Promise<void> {
  validateHunkPatch(patch, relativePath);
  const temp = path.join(
    os.tmpdir(),
    `eva-hunk-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`
  );
  fs.writeFileSync(temp, patch, 'utf8');
  try {
    const result = await executor.exec(
      [
        'git',
        'apply',
        '--cached',
        '--whitespace=nowarn',
        '--verbose',
        ...(reverse ? ['-R'] : []),
        // The patch paths are relative to the workspace, but `git apply`
        // resolves them from the repository root. Without this prefix a hunk
        // is silently skipped (exit 0) when the workspace is a subdirectory.
        ...(directory ? [`--directory=${directory}`] : []),
        temp,
      ],
      { cwd: '.', timeoutMs: 30_000 }
    );
    const output = `${result.stderr}\n${result.stdout}`;
    if (result.code !== 0 || /Skipped patch/i.test(output)) {
      throw new EvaError('tool_failed', output.trim() || 'git apply failed');
    }
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}
const MAX_HISTORY_MESSAGES = 24;

export interface RuntimeOptions {
  dataDir: string;
  apiBaseUrl?: string;
  emit?: (event: EvaEvent) => void;
  secretStore?: SecretStore;
  database?: EvaDatabase;
  fetch?: typeof fetch;
  defaultApiBaseUrl?: string;
  desktopRedirect?: string;
}

interface RunningTask {
  workspaceId: string;
  completion?: Promise<void>;
  controller: AbortController;
}

function summariseProvider(record: ProviderRecord, hasCredential: boolean): ProviderSummary {
  return {
    id: record.id,
    kind: record.kind,
    label: record.label,
    baseUrl: record.baseUrl,
    hasCredential,
    cloud: record.cloud,
    enabled: record.enabled,
    models: record.models,
    createdAt: record.createdAt,
  };
}

function base64url(input: Buffer): string {
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class EvaRuntime {
  readonly db: EvaDatabase;
  readonly manager: WorkspaceManager;
  readonly approvals = new ApprovalStore();
  private readonly secrets: SecretStore;
  private readonly emitEvent: (event: EvaEvent) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly router: ModelRouter;
  private readonly running = new Map<string, RunningTask>();
  private readonly authPending = new Map<string, { verifier: string; createdAt: number }>();
  private readonly repoPrefixes = new Map<string, string>();
  private readonly dataDir: string;
  apiBaseUrl: string;
  private readonly desktopRedirect: string;
  private sessionToken: string | null = null;
  private authUser: SessionUser | undefined;
  private authRestore?: Promise<void>;
  private closed = false;
  private readonly terminals: TerminalManager;
  private readonly browser: BrowserManager;
  private readonly mcp: McpManager;
  private readonly voice: VoiceManager;
  private readonly agentProcesses = new AgentProcessManager();
  private readonly externalAgents: ExternalAgentRunner;
  private readonly agentTerminals: AgentTerminalManager;
  private agentCache?: { at: number; agents: AgentInfo[] };

  private constructor(options: RuntimeOptions) {
    this.dataDir = options.dataDir;
    this.terminals = new TerminalManager((event) => this.emit(event));
    this.externalAgents = new ExternalAgentRunner(this.agentProcesses);
    this.agentTerminals = new AgentTerminalManager(
      this.agentProcesses,
      (event) => this.emit(event),
      (sessionId, code, intentional) => {
        this.db.updateAgentSession(sessionId, {
          status: intentional ? 'cancelled' : code === 0 ? 'completed' : 'failed',
        });
      }
    );
    this.browser = new BrowserManager(options.dataDir);
    this.db = options.database ?? new EvaDatabase(path.join(options.dataDir, 'eva.sqlite'));
    this.manager = new WorkspaceManager({
      db: this.db,
      worktreesRoot: path.join(options.dataDir, 'worktrees'),
    });
    this.secrets = options.secretStore ?? createSecretStore(options.dataDir);
    this.mcp = new McpManager(this.db, this.secrets);
    this.emitEvent = options.emit ?? (() => {});
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.voice = new VoiceManager(options.dataDir, () => voiceConfigSchema.parse(this.db.getPreference('voice.config', {})),
      async (id) => {
        const mainId = this.db.getModelRoles().main?.providerId;
        const providers = this.db.listProviders().filter((provider) => provider.enabled && ['openai', 'openai-compatible'].includes(provider.kind));
        const provider = id ? providers.find((provider) => provider.id === id)
          : providers.find((provider) => provider.id === mainId) ?? providers[0];
        if (!provider) throw new Error('Choose an OpenAI or speech-compatible provider in Voice settings, or use local voice.');
        if (provider.cloud && !this.db.getPreference('providers.allowCloud', true)) throw new Error('Cloud providers are disabled. Use local voice or enable cloud access.');
        const apiKey = await this.secret(`${PROVIDER_SECRET_PREFIX}${provider.id}`);
        return { baseUrl: provider.baseUrl, ...(apiKey ? { apiKey } : {}) };
      }, (event) => this.emit(event), (target, text) => this.handleVoiceTranscript(target, text), this.fetchImpl);
    this.apiBaseUrl =
      this.db.getPreference<string>('api.baseUrl', options.apiBaseUrl ?? options.defaultApiBaseUrl ?? 'http://127.0.0.1:8787');
    this.desktopRedirect =
      options.desktopRedirect ?? process.env.EVA_DESKTOP_REDIRECT ?? 'eva://auth/callback';
    this.router = new ModelRouter({
      providers: [],
      roles: this.db.getModelRoles(),
      allowCloud: this.db.getPreference<boolean>('providers.allowCloud', true),
    });
  }

  static async create(options: RuntimeOptions): Promise<EvaRuntime> {
    const runtime = new EvaRuntime(options);
    await runtime.init();
    return runtime;
  }

  /** Path from the repository root to the opened workspace (empty at the root). */
  private async repoPrefix(workspace: Workspace): Promise<string> {
    const cached = this.repoPrefixes.get(workspace.id);
    if (cached !== undefined) return cached;
    const executor = new LocalExecutor(workspace);
    const top = await executor.exec(['git', 'rev-parse', '--show-toplevel'], {
      cwd: '.',
      timeoutMs: 10_000,
    });
    let prefix = '';
    if (top.code === 0) {
      const relative = path.relative(top.stdout.trim(), workspace.root).split(path.sep).join('/');
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) prefix = relative;
    }
    this.repoPrefixes.set(workspace.id, prefix);
    return prefix;
  }

  get version(): string {
    return VERSION;
  }

  private async init(): Promise<void> {
    this.manager.hydrate();
    // A previous process cannot still own a task in this database.
    this.db.interruptRunningTasks();
    for (const session of this.db.listAgentSessions(undefined, 1_000)) {
      if (session.status === 'running') this.db.updateAgentSession(session.id, { status: 'failed' });
    }
    await this.rebuildProviders();
    // Restoring a session must never block startup.
    this.authRestore = this.restoreAuth().catch(() => undefined);
  }

  /* ------------------------------ plumbing ------------------------------ */

  private emit(event: EvaEvent): void {
    try {
      this.emitEvent(event);
      if (event.type === 'assistant.message') this.voice?.speak(spokenRecap(event.content));
      if (event.type === 'approval.required') this.voice?.speak(`I need your permission to ${plainSpeech(event.approval.title).toLowerCase()}. Say approve or deny.`);
      // Error text is mostly paths and stack traces; the chat shows it in full.
      if (event.type === 'task.failed') this.voice?.speak('I could not finish the task. The reason is in the chat.');
      if (event.type === 'task.cancelled') this.voice?.speak('Task stopped.');
    } catch (error) {
      log('warn', 'event emission failed', error);
    }
  }

  private async secret(key: string): Promise<string | null> {
    try {
      return await this.secrets.get(key);
    } catch (error) {
      log('warn', 'keyring unavailable', EvaError.from(error).message);
      return null;
    }
  }

  private async rebuildProviders(): Promise<void> {
    const records = this.db.listProviders();
    const registered = [];
    for (const record of records) {
      const apiKey = record.kind === 'ollama' ? undefined : (await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)) ?? undefined;
      let adapter: ProviderAdapter;
      try {
        adapter = createAdapter(record.kind, record.models[0] ?? 'unconfigured', {
          baseUrl: record.baseUrl,
          ...(apiKey ? { apiKey } : {}),
          fetch: this.fetchImpl,
        });
      } catch (error) {
        log('warn', `provider ${record.id} could not be initialised`, EvaError.from(error).message);
        continue;
      }
      registered.push({
        config: {
          id: record.id,
          kind: record.kind,
          label: record.label,
          baseUrl: record.baseUrl,
          cloud: record.cloud,
          enabled: record.enabled,
          models: record.models,
        },
        adapter,
      });
    }

    this.router.update({
      providers: registered,
      roles: this.db.getModelRoles(),
      allowCloud: this.db.getPreference<boolean>('providers.allowCloud', true),
    });
  }

  private ensureAuth(): string {
    if (!this.sessionToken) {
      throw new EvaError('auth_required', 'Sign in with GitHub to use this feature', {
        hint: 'Use "Continue with GitHub" in onboarding or Settings → Account.',
      });
    }
    return this.sessionToken;
  }

  private apiClient(): EvaApiClient {
    return new EvaApiClient({
      baseUrl: this.apiBaseUrl,
      getSessionToken: async () => this.sessionToken,
      fetch: this.fetchImpl,
    });
  }

  private async apiRequest<T>(route: string, body: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.apiBaseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }).catch((error) => {
      throw new EvaError('network', 'Could not reach the Eva API', { cause: error });
    });

    const text = await response.text();
    if (!response.ok) {
      const code =
        response.status === 401 ? 'auth_invalid' : response.status === 403 ? 'forbidden' : 'provider_unavailable';
      throw new EvaError(code, `Eva API rejected the request (HTTP ${response.status})`, {
        details: { body: redactString(text).slice(0, 600) },
      });
    }
    return JSON.parse(text) as T;
  }

  private async restoreAuth(): Promise<void> {
    const cachedUser = this.db.getPreference<SessionUser | null>('auth.user', null);
    if (!cachedUser) return;
    const refreshToken = await this.secret(AUTH_REFRESH_SECRET);
    if (!refreshToken) return;

    try {
      const tokens = await this.apiRequest<{
        sessionToken: string;
        refreshToken: string;
        user: SessionUser;
      }>('/v1/auth/refresh', {
        refreshToken,
        device: this.deviceInfo(),
      });
      this.sessionToken = tokens.sessionToken;
      this.authUser = tokens.user;
      await this.secrets.set(AUTH_REFRESH_SECRET, tokens.refreshToken).catch(() => undefined);
      this.db.setPreference('auth.user', tokens.user);
      this.emit({ type: 'auth.state', state: { authenticated: true, user: tokens.user } });
    } catch (error) {
      const eva = EvaError.from(error);
      if (eva.code === 'network' && cachedUser) {
        this.authUser = cachedUser;
        this.emit({ type: 'auth.state', state: { authenticated: true, user: cachedUser, offline: true } });
      } else if (eva.code !== 'network') {
        await this.secrets.delete(AUTH_REFRESH_SECRET).catch(() => undefined);
      }
    }
  }

  private deviceInfo(): { name: string; platform: string } {
    return { name: os.hostname(), platform: `${os.type()} ${os.release()}` };
  }

  private computerControlEnabled(): boolean {
    return this.db.getPreference<boolean>('computer.enabled', false);
  }

  private autonomy(): AutonomyPreset {
    return this.db.getPreference<AutonomyPreset>('autonomy', 'balanced');
  }

  /* ------------------------------- handler ------------------------------ */

  async handle(method: ClientMethod, rawParams: unknown): Promise<unknown> {
    if (this.closed) throw new EvaError('runtime_crashed', 'The runtime is shutting down');
    const parsed = parseParams(method, rawParams);
    if (!parsed.ok) throw new EvaError('validation', parsed.message);
    // Params are schema-validated above; the switch narrows per method.
    const params = parsed.value as any;

    switch (method) {
      case 'runtime.hello':
        return {
          version: VERSION,
          protocolVersion: PROTOCOL_VERSION,
          platform: `${os.type()} ${os.release()}`,
          dataDir: this.dataDir,
          workspaces: this.manager.list().length,
          authenticated: Boolean(this.sessionToken),
        };

      case 'runtime.health':
        return {
          ok: true,
          runningTasks: this.running.size,
          pendingApprovals: this.approvals.list().length,
          uptimeSeconds: Math.round(process.uptime()),
        };

      case 'workspace.add': {
        const workspace = await this.manager.add(params.path, params.name);
        this.db.setPreference('workspace.active', workspace.id);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }
      case 'workspace.quickChat': {
        // A project-free conversation still needs an execution root for the
        // agent loop. Keep it inside Eva's private data directory and hide it
        // from the project picker in the desktop app.
        const root = path.join(this.dataDir, 'quick-chat');
        await fs.promises.mkdir(root, { recursive: true });
        const existing = this.manager.list().find((workspace) => workspace.root === root);
        const workspace = existing ?? (await this.manager.add(root, 'Quick chat'));
        this.db.setPreference('workspace.active', workspace.id);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }
      case 'workspace.list':
        return { workspaces: this.manager.list() };
      case 'workspace.inspect': {
        const workspace = await this.manager.inspect(params.workspaceId);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }
      case 'workspace.remove': {
        if ([...this.running.values()].some((task) => task.workspaceId === params.workspaceId)) {
          throw new EvaError('conflict', 'Stop the running task before removing this workspace.');
        }
        this.manager.remove(params.workspaceId);
        return { removed: true };
      }
      case 'workspace.select': {
        const workspace = this.manager.touch(params.workspaceId);
        this.db.setPreference('workspace.active', workspace.id);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }

      case 'worktree.create': {
        const workspace = await this.manager.createWorktree(params.workspaceId, {
          ...(params.name ? { name: params.name } : {}),
          ...(params.baseRef ? { baseRef: params.baseRef } : {}),
        });
        this.db.setPreference('workspace.active', workspace.id);
        this.emit({ type: 'workspace.updated', workspace });
        return { workspace };
      }
      case 'worktree.list': {
        return { threads: await this.manager.inspectWorktreeThreads(params.workspaceId) };
      }
      case 'worktree.remove': {
        if ([...this.running.values()].some((task) => task.workspaceId === params.workspaceId)) {
          throw new EvaError('conflict', 'Stop the running task before removing this workspace.');
        }
        const removed = await this.manager.removeWorktree(params.workspaceId, {
          deleteBranch: params.deleteBranch === true,
        });
        if (this.db.getPreference<string | null>('workspace.active', null) === params.workspaceId) {
          this.db.setPreference('workspace.active', removed.parentId);
        }
        return { removed: true, ...removed };
      }

      case 'provider.upsert':
        return this.upsertProvider(params);
      case 'provider.list': {
        const records = this.db.listProviders();
        const summaries = await Promise.all(
          records.map(async (record) =>
            summariseProvider(record, record.kind !== 'ollama' && Boolean(await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)))
          )
        );
        return { providers: summaries };
      }
      case 'provider.remove': {
        const record = this.db.getProvider(params.providerId);
        if (!record) throw new EvaError('not_found', 'Unknown provider');
        await this.secrets.delete(`${PROVIDER_SECRET_PREFIX}${record.id}`).catch(() => undefined);
        this.db.removeProvider(record.id);
        await this.rebuildProviders();
        return { removed: true };
      }
      case 'provider.test':
        return this.testProvider(params.providerId, params.model);
      case 'provider.models': {
        const record = this.db.getProvider(params.providerId);
        if (!record) throw new EvaError('not_found', 'Unknown provider');
        const adapter = await this.adapterFor(record, params.model ?? record.models[0]);
        const models = preferredFirst(await adapter.listModels(), record, params.model);
        this.db.upsertProvider({ ...record, models });
        await this.rebuildProviders();
        return { models };
      }
      case 'provider.setRoles': {
        const roles = params.roles as ModelRoles;
        for (const [role, ref] of Object.entries(roles) as Array<[keyof ModelRoles, ModelRef]>) {
          const record = this.db.getProvider(ref.providerId);
          if (!record) {
            throw new EvaError('validation', `The ${role} role points at an unknown provider`);
          }
        }
        this.db.setModelRoles(roles);
        this.router.update({ roles });
        return { roles };
      }

      case 'chat.send':
        return this.startChat(params);
      case 'chat.cancel': {
        const task = this.running.get(params.taskId);
        if (!task) throw new EvaError('not_found', 'That task is not running');
        task.controller.abort();
        this.approvals.cancelTask(params.taskId);
        return { cancelled: true };
      }

      case 'task.list':
        return { tasks: this.db.listTasks(params.workspaceId, params.limit) };
      case 'task.get': {
        const task = this.db.getTask(params.taskId);
        if (!task) throw new EvaError('not_found', 'Unknown task');
        return { task, events: this.db.listTaskEvents(task.id) };
      }

      case 'approval.list':
        return { approvals: this.approvals.list() };
      case 'approval.respond': {
        const view = this.approvals.respond(params.approvalId, params.granted);
        if (!view) {
          throw new EvaError('not_found', 'That approval is no longer pending');
        }
        this.db.decideApproval(view.id, params.granted ? 'granted' : 'denied');
        this.emit({
          type: 'approval.resolved',
          taskId: view.taskId,
          approvalId: view.id,
          granted: params.granted,
        });
        return { approvalId: view.id, granted: params.granted };
      }

      case 'voice.status': return this.voice.getStatus();
      case 'voice.configure': {
        const config = voiceConfigSchema.parse(params.config);
        this.db.setPreference('voice.config', config);
        if (!config.enabled) await this.voice.cancel();
        return this.voice.getStatus();
      }
      case 'voice.toggle': {
        const active = this.db.getPreference<string | null>('workspace.active', null);
        const workspace = active ? this.manager.require(active) : await this.handle('workspace.quickChat', {}) as Workspace;
        const conversationId = this.db.getPreference<string | undefined>(`conversation.active.${workspace.id}`, undefined);
        await this.voice.toggle({ workspaceId: workspace.id, ...(conversationId ? { conversationId } : {}) });
        return this.voice.getStatus();
      }
      case 'voice.cancel': await this.voice.cancel(); return { ok: true };
      case 'voice.stopSpeaking': await this.voice.stopSpeaking(); return { ok: true };
      case 'voice.setupLocal': this.voice.setupLocal(); return { started: true };
      case 'voice.test': this.voice.speak('Hello, I am Eva. Voice is ready. You can talk to me using the keyboard shortcut.'); return { queued: true };
      case 'mcp.list': return { servers: this.mcp.list() };
      case 'mcp.save': return this.mcp.save(params.config);
      case 'mcp.remove': await this.mcp.remove(params.id); return { ok: true };
      case 'mcp.connect': await this.mcp.connect(params.id); return { servers: this.mcp.list() };
      case 'terminal.open': return this.terminals.open(this.manager.require(params.workspaceId), params.cols, params.rows);
      case 'terminal.write': this.terminals.write(params.sessionId, params.data); return { ok: true };
      case 'terminal.resize': this.terminals.resize(params.sessionId, params.cols, params.rows); return { ok: true };
      case 'terminal.close': this.terminals.close(params.sessionId); return { ok: true };
      case 'browser.snapshot': this.manager.require(params.workspaceId); return this.browser.snapshot(params.workspaceId, params.screenshot ?? true);
      case 'browser.action': this.manager.require(params.workspaceId); return this.browser.action(params.workspaceId, params.action, params.args);
      case 'conversation.activate': {
        this.manager.require(params.workspaceId);
        if (params.conversationId && this.db.getConversation(params.conversationId)?.workspaceId !== params.workspaceId) throw new EvaError('validation', 'Conversation belongs to another project');
        this.db.setPreference(`conversation.active.${params.workspaceId}`, params.conversationId);
        return { ok: true };
      }
      case 'conversation.resume': {
        this.manager.require(params.workspaceId);
        const saved = this.db.getPreference<string | null | undefined>(`conversation.active.${params.workspaceId}`, undefined);
        if (saved === null) return { conversation: null };
        const conversation = saved ? this.db.getConversation(saved) : undefined;
        return { conversation: conversation?.workspaceId === params.workspaceId ? conversation
          : this.db.listConversations(params.workspaceId, 1)[0] ?? null };
      }
      case 'conversation.list':
        return { conversations: this.db.listConversations(params.workspaceId, params.limit) };

      case 'agent.list':
        return { agents: await this.agentList(false) };
      case 'agent.refresh':
        return { agents: await this.agentList(true) };
      case 'agent.configure':
        return this.configureAgent(params.agentId, params.executable);
      case 'agent.sessions':
        return { sessions: this.db.listAgentSessions(params.workspaceId) };
      case 'agent.pty.open':
        return this.openAgentTerminal(params);
      case 'agent.pty.write':
        return { ok: this.agentTerminals.write(params.sessionId, params.data) };
      case 'agent.pty.resize':
        return { ok: this.agentTerminals.resize(params.sessionId, params.cols, params.rows) };
      case 'agent.pty.close':
        this.agentTerminals.close(params.sessionId);
        return { ok: true };
      case 'conversation.messages': {
        const conversation = this.db.getConversation(params.conversationId);
        if (!conversation) throw new EvaError('not_found', 'Unknown conversation');
        this.db.setPreference(`conversation.active.${conversation.workspaceId}`, conversation.id);
        return { conversation, messages: this.db.listMessages(conversation.id, params.limit) };
      }
      case 'conversation.setAgent': {
        const conversation = this.db.getConversation(params.conversationId);
        if (!conversation) throw new EvaError('not_found', 'Unknown conversation');
        if (!isKnownAgent(params.agentId)) throw new EvaError('validation', 'Unknown agent');
        const running = [...this.running.keys()].some(
          (taskId) => this.db.getTask(taskId)?.conversationId === conversation.id
        );
        if (running) throw new EvaError('conflict', 'Stop the running task before changing this chat\'s agent.');
        this.db.setConversationAgent(conversation.id, params.agentId);
        return { conversation: { ...conversation, agentId: params.agentId } };
      }
      case 'conversation.delete': {
        const conversation = this.db.getConversation(params.conversationId);
        if (!conversation) throw new EvaError('not_found', 'Unknown conversation');
        const running = [...this.running.keys()].some(
          (taskId) => this.db.getTask(taskId)?.conversationId === conversation.id
        );
        if (running) throw new EvaError('validation', 'Stop the running task before deleting this chat');
        this.db.transaction(() => {
          this.db.deleteConversation(conversation.id);
          if (this.db.getPreference<string | null | undefined>(`conversation.active.${conversation.workspaceId}`, undefined) === conversation.id) {
            this.db.setPreference(`conversation.active.${conversation.workspaceId}`, null);
          }
        });
        return { ok: true };
      }

      case 'auth.begin':
        return this.beginAuth();
      case 'auth.complete':
        return this.completeAuth(params.url);
      case 'auth.status': {
        if (this.sessionToken && this.authUser) {
          return { authenticated: true, user: this.authUser };
        }
        if (this.authUser) return { authenticated: Boolean(this.sessionToken), user: this.authUser };
        return { authenticated: false };
      }
      case 'auth.logout':
        return this.logout();

      case 'github.install': {
        const token = this.ensureAuth();
        const response = await this.fetchImpl(`${this.apiBaseUrl}/v1/github/install`, {
          headers: { authorization: `Bearer ${token}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        }).catch((error) => {
          throw new EvaError('network', 'Could not reach the Eva API', { cause: error });
        });
        const location = response.headers.get('location');
        if (!location) {
          throw new EvaError('provider_unavailable', 'The Eva API did not return a GitHub install URL');
        }
        return { url: location };
      }
      case 'github.repositories': {
        const client = this.apiClient();
        this.ensureAuth();
        const repositories: ConnectedRepository[] = await client.listRepositories();
        this.db.replaceConnectedRepositories(repositories);
        return { repositories };
      }
      case 'github.createPr': {
        const client = this.apiClient();
        this.ensureAuth();
        const pr = await client.createPullRequest({
          owner: params.owner ?? parseGitHubRemote(this.manager.require(params.workspaceId).git.remoteUrl)?.owner ?? '',
          repo: params.repo ?? parseGitHubRemote(this.manager.require(params.workspaceId).git.remoteUrl)?.repo ?? '',
          title: params.title,
          ...(params.body ? { body: params.body } : {}),
          base: params.base,
          head: params.head,
          ...(params.draft !== undefined ? { draft: params.draft } : {}),
        });
        return pr;
      }
      case 'github.prStatus': {
        const client = this.apiClient();
        this.ensureAuth();
        const ref = parseGitHubRemote(this.manager.require(params.workspaceId).git.remoteUrl);
        if (!ref) throw new EvaError('validation', 'The workspace has no GitHub remote');
        return client.getPullRequest({ owner: ref.owner, repo: ref.repo, number: params.number });
      }

      case 'github.listPullRequests': {
        const client = this.apiClient();
        this.ensureAuth();
        const workspace = this.manager.require(params.workspaceId);
        const ref = parseGitHubRemote(workspace.git.remoteUrl);
        const owner = params.owner ?? ref?.owner;
        const repo = params.repo ?? ref?.repo;
        if (!owner || !repo) throw new EvaError('validation', 'No GitHub repository selected');
        return { pulls: await client.listPullRequests({ owner, repo, state: params.state }) };
      }
      case 'github.getPullRequest': {
        const client = this.apiClient();
        this.ensureAuth();
        const workspace = this.manager.require(params.workspaceId);
        const ref = parseGitHubRemote(workspace.git.remoteUrl);
        const owner = params.owner ?? ref?.owner;
        const repo = params.repo ?? ref?.repo;
        if (!owner || !repo) throw new EvaError('validation', 'No GitHub repository selected');
        return client.getPullRequest({ owner, repo, number: params.number });
      }
      case 'github.listPullRequestFiles': {
        const client = this.apiClient();
        this.ensureAuth();
        const workspace = this.manager.require(params.workspaceId);
        const ref = parseGitHubRemote(workspace.git.remoteUrl);
        const owner = params.owner ?? ref?.owner;
        const repo = params.repo ?? ref?.repo;
        if (!owner || !repo) throw new EvaError('validation', 'No GitHub repository selected');
        const github = this.sessionToken ? createGitHubBridge(this.apiClient()) : undefined;
        if (!github) throw new EvaError('auth_required', 'GitHub is not connected');
        return { files: await github.listPullRequestFiles({ owner, repo, number: params.number }) };
      }

      case 'file.restore': {
        const workspace = this.manager.require(params.workspaceId);
        if ([...this.running.values()].some((task) => task.workspaceId === workspace.id)) {
          throw new EvaError('conflict', 'Stop the running task before restoring a file.');
        }
        const executor = new LocalExecutor(workspace);
        const absolute = path.isAbsolute(params.path);
        const maxBytes = Buffer.byteLength(params.expectedContent ?? '', 'utf8') + 1;
        let current: string | null;
        try {
          current = absolute ? await executor.readAbsoluteFile(params.path, maxBytes) : await executor.readFile(params.path, maxBytes);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          current = null;
        }
        if (current !== params.expectedContent) {
          throw new EvaError('conflict', 'This file has changed since the agent edit. Review its current contents before restoring it.');
        }
        if (absolute) await executor.restoreAbsoluteFile(params.path, params.content);
        else if (params.content !== null) await executor.writeFile(params.path, params.content);
        else if (current !== null) await executor.remove(params.path, false);
        return { restored: true, path: params.path };
      }

      case 'file.list': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path ?? '.');
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        const stat = await executor.stat(resolved.relativePath);
        if (stat.isFile) {
          return { path: resolved.relativePath, entries: [{ path: resolved.relativePath, type: 'file' }] };
        }
        const listing = await executor.readdir(resolved.relativePath);
        const entries = listing
          .filter((child) => !(child.isDirectory && IGNORED_TREE_DIRS.has(child.name)))
          .map((child) => ({
            path: resolved.relativePath === '.' ? child.name : `${resolved.relativePath}/${child.name}`,
            name: child.name,
            type: child.isDirectory ? 'dir' : child.isSymbolicLink ? 'symlink' : 'file',
          }));
        return { path: resolved.relativePath, entries };
      }

      case 'file.read': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const content = await executor.readFile(params.path, MAX_READ_BYTES);
        const binary = content.includes('\0');
        return {
          path: params.path,
          content: binary ? '' : content,
          binary,
          truncated: !binary && content.length >= MAX_READ_BYTES,
        };
      }

      case 'file.write': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const written = await executor.writeFile(params.path, params.content);
        return { written: true, path: written.relativePath, bytes: written.bytes };
      }

      case 'file.media': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path);
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        const stat = await executor.stat(resolved.relativePath);
        if (!stat.isFile) throw new EvaError('validation', `Not a file: ${params.path}`);
        const media = mediaTypeOf(resolved.relativePath);
        if (!media) return { path: resolved.relativePath, kind: null, mime: null, size: stat.size, dataUrl: null };
        if (stat.size > MAX_MEDIA_BYTES) {
          throw new EvaError('validation',
            `This file is ${Math.ceil(stat.size / (1024 * 1024))} MB; previews are limited to ${MAX_MEDIA_BYTES / (1024 * 1024)} MB.`);
        }
        const bytes = await fs.promises.readFile(resolved.absolutePath);
        return {
          path: resolved.relativePath,
          kind: media.kind,
          mime: media.mime,
          size: stat.size,
          dataUrl: `data:${media.mime};base64,${bytes.toString('base64')}`,
        };
      }

      case 'file.create': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path);
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        if (await fileExists(executor, resolved.relativePath)) {
          throw new EvaError('conflict', `Already exists: ${resolved.relativePath}`);
        }
        if (params.type === 'dir') {
          await executor.mkdir(resolved.relativePath);
        } else {
          await executor.writeFile(resolved.relativePath, '');
        }
        return { created: true, path: resolved.relativePath, type: params.type };
      }

      case 'file.rename': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const from = await executor.resolve(params.from);
        if (!from.ok) throw new EvaError(from.code, from.reason);
        const to = await executor.resolve(params.to);
        if (!to.ok) throw new EvaError(to.code, to.reason);
        if (await fileExists(executor, to.relativePath)) {
          throw new EvaError('conflict', `Already exists: ${to.relativePath}`);
        }
        await executor.rename(from.relativePath, to.relativePath);
        return { renamed: true, from: from.relativePath, to: to.relativePath };
      }

      case 'file.delete': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path);
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        if (resolved.relativePath === '.') {
          throw new EvaError('validation', 'The workspace root cannot be deleted');
        }
        const stat = await executor.stat(resolved.relativePath);
        if (stat.isDirectory && !params.recursive) {
          throw new EvaError('validation', 'Deleting a directory requires recursive confirmation');
        }
        await executor.remove(resolved.relativePath, Boolean(params.recursive));
        return { deleted: true, path: resolved.relativePath };
      }

      case 'file.find': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        return { files: await searchWorkspaceFiles(executor, params.query, params.limit ?? 80) };
      }

      case 'git.status': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const result = await executor.exec(['git', 'status', '--porcelain=v1', '-z', '--branch'], {
          cwd: '.',
          timeoutMs: 30_000,
        });
        if (result.code !== 0) {
          throw new EvaError('tool_failed', (result.stderr || result.stdout).trim() || 'git status failed');
        }
        const prefix = await this.repoPrefix(workspace);
        // Per-file line counts make the changed-files list readable. Runs are
        // best-effort: a diff failure should not hide the file status.
        const [unstagedCounts, stagedCounts] = await Promise.all([
          executor.exec(['git', 'diff', '--numstat', '--no-renames', '--no-color'], { cwd: '.', timeoutMs: 30_000 }),
          executor.exec(['git', 'diff', '--cached', '--numstat', '--no-renames', '--no-color'], { cwd: '.', timeoutMs: 30_000 }),
        ]);
        const normalizeCounts = (stdout: string) => {
          const counts: Record<string, { additions: number; deletions: number }> = {};
          for (const line of stdout.split('\n')) {
            const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
            if (!match) continue;
            const [, additions, deletions, rawPath] = match;
            const inside = prefix ? `${prefix}/` : '';
            if (inside && !rawPath!.startsWith(inside)) continue;
            const filePath = inside ? rawPath!.slice(inside.length) : rawPath!;
            counts[filePath] = {
              additions: additions === '-' ? 0 : Number(additions),
              deletions: deletions === '-' ? 0 : Number(deletions),
            };
          }
          return counts;
        };
        return {
          ...normalizeStatusPaths(parseGitStatus(result.stdout), prefix),
          stats: {
            staged: normalizeCounts(stagedCounts.code === 0 ? stagedCounts.stdout : ''),
            unstaged: normalizeCounts(unstagedCounts.code === 0 ? unstagedCounts.stdout : ''),
          },
          status: result.stdout.replace(/\0/g, '\n').trim(),
        };
      }
      case 'git.diff': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const staged = params.staged ?? false;
        const argv = ['git', 'diff', '--no-ext-diff', '--no-color'];
        if (staged) argv.push('--cached');

        let relativePath: string | undefined;
        if (params.path) {
          const resolved = await executor.resolve(params.path);
          if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
          relativePath = resolved.relativePath;
          argv.push('--', relativePath);
        }

        let result = await executor.exec(argv, { cwd: '.', timeoutMs: 30_000 });
        if (result.code !== 0) {
          throw new EvaError('tool_failed', (result.stderr || result.stdout).trim() || 'git diff failed');
        }

        let diff = result.stdout;
        if (!staged && relativePath && !diff.trim()) {
          const tracked = await executor.exec(['git', 'ls-files', '--error-unmatch', '--', relativePath], {
            cwd: '.',
            timeoutMs: 15_000,
          });
          if (tracked.code !== 0) {
            // Untracked files have no index entry; compare against /dev/null so
            // the viewer still shows the real working-tree contents.
            result = await executor.exec(
              ['git', 'diff', '--no-index', '--no-ext-diff', '--no-color', '--', '/dev/null', relativePath],
              { cwd: '.', timeoutMs: 30_000 }
            );
            if (result.code !== 0 && result.code !== 1) {
              throw new EvaError('tool_failed', (result.stderr || result.stdout).trim() || 'git diff failed');
            }
            diff = result.stdout;
          }
        }

        return {
          ...(relativePath ? { path: relativePath } : {}),
          staged,
          diff,
          binary: /^Binary files .* differ$/m.test(diff),
        };
      }
      case 'git.log': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const registry = createCodingRegistry();
        const result = await registry.execute('git_log', { limit: params.limit ?? 15 }, { executor });
        if (!result.ok) throw new EvaError((result.error?.code ?? 'tool_failed') as 'tool_failed', result.summary, result.error);
        return result.data ?? { log: result.summary };
      }
      case 'git.branches': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const registry = createCodingRegistry();
        const result = await registry.execute('git_list_branches', {}, { executor });
        if (!result.ok) throw new EvaError((result.error?.code ?? 'tool_failed') as 'tool_failed', result.summary, result.error);
        return result.data ?? { branches: [], current: '' };
      }
      case 'git.stage': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const registry = createCodingRegistry();
        const result = await registry.execute('git_stage', { paths: params.paths }, { executor });
        if (!result.ok) throw new EvaError((result.error?.code ?? 'tool_failed') as 'tool_failed', result.summary, result.error);
        return result.data ?? { staged: true };
      }
      case 'git.unstage': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved: string[] = [];
        for (const file of params.paths) {
          const checked = await executor.resolve(file);
          if (!checked.ok) throw new EvaError((checked.code ?? 'tool_failed') as 'tool_failed', checked.reason);
          resolved.push(checked.relativePath);
        }
        // `reset` works in a repository without an initial commit, unlike
        // `restore --staged`; it only touches the index.
        const result = await executor.exec(['git', 'reset', '-q', '--', ...resolved], { cwd: '.', timeoutMs: 60_000 });
        if (result.code !== 0) throw new EvaError('tool_failed', (result.stderr || result.stdout).trim());
        return { unstaged: resolved };
      }
      case 'git.stageAll': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        // `-- .` keeps the action inside the opened workspace when it is a
        // subdirectory of a larger repository.
        const result = await executor.exec(['git', 'add', '-A', '--', '.'], { cwd: '.', timeoutMs: 60_000 });
        if (result.code !== 0) throw new EvaError('tool_failed', (result.stderr || result.stdout).trim() || 'git add failed');
        return { staged: true };
      }
      case 'git.unstageAll': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const result = await executor.exec(['git', 'reset', '-q', '--', '.'], { cwd: '.', timeoutMs: 60_000 });
        if (result.code !== 0) throw new EvaError('tool_failed', (result.stderr || result.stdout).trim() || 'git reset failed');
        return { unstaged: true };
      }
      case 'git.stageHunk': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path);
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        await applyHunkPatch(
          executor,
          resolved.relativePath,
          params.patch,
          false,
          await this.repoPrefix(workspace)
        );
        return { staged: true, path: resolved.relativePath };
      }
      case 'git.unstageHunk': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const resolved = await executor.resolve(params.path);
        if (!resolved.ok) throw new EvaError(resolved.code, resolved.reason);
        await applyHunkPatch(
          executor,
          resolved.relativePath,
          params.patch,
          true,
          await this.repoPrefix(workspace)
        );
        return { unstaged: true, path: resolved.relativePath };
      }
      case 'git.commit': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const registry = createCodingRegistry();
        const result = await registry.execute('git_commit', { message: params.message, all: params.all ?? false }, { executor });
        if (!result.ok) throw new EvaError((result.error?.code ?? 'tool_failed') as 'tool_failed', result.summary, result.error);
        return result.data ?? { committed: true };
      }
      case 'git.checkout': {
        const workspace = this.manager.require(params.workspaceId);
        const executor = new LocalExecutor(workspace);
        const registry = createCodingRegistry();
        const result = await registry.execute('git_checkout', { branch: params.branch, allowDirtyChanges: false }, { executor });
        if (!result.ok) throw new EvaError((result.error?.code ?? 'tool_failed') as 'tool_failed', result.summary, result.error);
        return result.data ?? { branch: params.branch };
      }

      case 'settings.get':
        return {
          autonomy: this.autonomy(),
          allowCloud: this.db.getPreference<boolean>('providers.allowCloud', true),
          apiBaseUrl: this.apiBaseUrl,
          activeWorkspaceId: this.db.getPreference<string | null>('workspace.active', null),
          roles: this.db.getModelRoles(),
          agentId: this.db.getPreference<string>('agent.default', 'native'),
          onboardingComplete: this.db.getPreference<boolean>('onboarding.complete', false),
          computerControl: this.computerControlEnabled(),
          computerControlSupported: computerControlSupported(),
        };
      case 'settings.set': {
        const patch = params.patch as Record<string, unknown>;
        if (patch.autonomy !== undefined) {
          const value = String(patch.autonomy);
          if (!['readonly', 'strict', 'balanced', 'trusted', 'full-access'].includes(value)) {
            throw new EvaError('validation', 'Unknown autonomy preset');
          }
          this.db.setPreference('autonomy', value);
        }
        if (patch.allowCloud !== undefined) {
          this.db.setPreference('providers.allowCloud', Boolean(patch.allowCloud));
          this.router.update({ allowCloud: Boolean(patch.allowCloud) });
        }
        if (patch.computerControl !== undefined) {
          this.db.setPreference('computer.enabled', Boolean(patch.computerControl));
        }
        if (patch.onboardingComplete !== undefined) {
          this.db.setPreference('onboarding.complete', Boolean(patch.onboardingComplete));
        }
        if (patch.agentId !== undefined) {
          const agentId = String(patch.agentId);
          if (!isKnownAgent(agentId)) throw new EvaError('validation', 'Unknown agent');
          this.db.setPreference('agent.default', agentId);
        }
        if (patch.apiBaseUrl !== undefined) {
          const url = String(patch.apiBaseUrl);
          try {
            const parsedUrl = new URL(url);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('bad protocol');
          } catch {
            throw new EvaError('validation', 'The Eva API URL must be an http(s) URL');
          }
          this.apiBaseUrl = url.replace(/\/+$/, '');
          this.db.setPreference('api.baseUrl', this.apiBaseUrl);
        }
        return { updated: Object.keys(patch) };
      }

      default: {
        const exhaustive: never = method;
        throw new EvaError('method_not_found', `Unsupported method: ${String(exhaustive)}`);
      }
    }
  }

  /* ------------------------------ providers ----------------------------- */

  private async adapterFor(record: ProviderRecord, model?: string): Promise<ProviderAdapter> {
    const apiKey = record.kind === 'ollama' ? undefined : (await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)) ?? undefined;
    return createAdapter(record.kind, model ?? record.models[0] ?? 'unconfigured', {
      baseUrl: record.baseUrl,
      ...(apiKey ? { apiKey } : {}),
      fetch: this.fetchImpl,
    });
  }

  private async upsertProvider(params: {
    id?: string;
    kind: ProviderRecord['kind'];
    label: string;
    baseUrl?: string;
    apiKey?: string;
    models?: string[];
    cloud?: boolean;
    enabled?: boolean;
  }): Promise<ProviderSummary> {
    const existing = params.id ? this.db.getProvider(params.id) : undefined;
    const id = params.id ?? randomUUID();
    const record: ProviderRecord = {
      id,
      kind: params.kind,
      label: params.label,
      baseUrl: params.baseUrl ?? existing?.baseUrl ?? DEFAULT_BASE_URLS[params.kind],
      cloud: params.cloud ?? existing?.cloud ?? isCloudKind(params.kind),
      enabled: params.enabled ?? existing?.enabled ?? true,
      models: params.models ?? existing?.models ?? [],
      createdAt: existing?.createdAt ?? Date.now(),
    };

    if (params.apiKey) {
      await this.secrets.set(`${PROVIDER_SECRET_PREFIX}${id}`, params.apiKey);
    }

    this.db.upsertProvider(record);
    await this.rebuildProviders();
    return summariseProvider(record, record.kind !== 'ollama' && Boolean(await this.secret(`${PROVIDER_SECRET_PREFIX}${id}`)));
  }

  private async testProvider(providerId: string, model?: string) {
    const record = this.db.getProvider(providerId);
    if (!record) throw new EvaError('not_found', 'Unknown provider');
    const adapter = await this.adapterFor(record, model);
    const result = await adapter.test(model);
    if (result.ok && result.models?.length) {
      this.db.upsertProvider({ ...record, models: preferredFirst(result.models, record, model) });
      await this.rebuildProviders();
    }
    return result;
  }

  /* -------------------------------- tasks ------------------------------- */

  private async startChat(params: {
    workspaceId: string;
    conversationId?: string;
    content: string;
    autonomy?: AutonomyPreset;
    model?: string;
    providerId?: string;
    agentId?: string;
  }): Promise<{ taskId: string; conversationId: string }> {
    const workspace = this.manager.require(params.workspaceId);
    if ([...this.running.values()].some((task) => task.workspaceId === workspace.id)) {
      throw new EvaError('conflict', 'A task is already running in this workspace. Stop it or wait for it to finish.');
    }
    const agentId = params.agentId?.trim() || this.db.getPreference<string>('agent.default', 'native');
    const definition = agentDefinition(agentId);
    if (!definition) throw new EvaError('validation', 'Unknown agent');
    let agentExecutable: string | undefined;
    if (definition.kind === 'external') {
      const info = (await this.agentList(false)).find((agent) => agent.id === definition.id);
      if (!info?.installed || !info.executable) {
        throw new EvaError(
          'agent_unavailable',
          `${definition.name} is not available. Configure its executable in Settings > Agents.`,
          { hint: info?.error }
        );
      }
      agentExecutable = info.executable;
    }
    const existing = params.conversationId ? this.db.getConversation(params.conversationId) : undefined;
    if (params.conversationId && !existing) throw new EvaError('not_found', 'Unknown conversation');
    const conversation = existing ?? this.db.createConversation(workspace.id, params.content.slice(0, 60), agentId);

    if (conversation.workspaceId !== workspace.id) {
      throw new EvaError('validation', 'That conversation belongs to a different workspace');
    }
    if (conversation.agentId !== agentId) this.db.setConversationAgent(conversation.id, agentId);

    const history = this.db.loadContext<LlmMessage[]>(conversation.id)
      ?? this.db.listMessages(conversation.id, MAX_HISTORY_MESSAGES).flatMap((message) => {
        const value = this.toLlmMessage(message.role, message.content);
        return value ? [value] : [];
      });
    this.db.setPreference(`conversation.active.${workspace.id}`, conversation.id);
    this.db.addMessage({ conversationId: conversation.id, role: 'user', content: params.content });
    this.db.touchConversation(conversation.id);
    this.db.saveContext(conversation.id, [...history, { role: 'user', content: params.content }]);

    const task = this.db.createTask({
      conversationId: conversation.id,
      workspaceId: workspace.id,
      goal: params.content,
    });

    const controller = new AbortController();
    const running: RunningTask = { controller, workspaceId: workspace.id };
    this.running.set(task.id, running);

    this.emit({
      type: 'task.started',
      taskId: task.id,
      conversationId: conversation.id,
      workspaceId: workspace.id,
      goal: task.goal,
    });

    running.completion =
      definition.kind === 'external' && agentExecutable
        ? this.runExternalTask({
            task,
            workspace,
            history,
            content: params.content,
            conversationId: conversation.id,
            definition,
            executable: agentExecutable,
            controller,
          })
        : this.runTask({
            task,
            workspace,
            history,
            content: params.content,
            conversationId: conversation.id,
            autonomy: params.autonomy ?? this.autonomy(),
            controller,
            ...(params.model ? { model: params.model } : {}),
            ...(params.providerId ? { providerId: params.providerId } : {}),
          });

    return { taskId: task.id, conversationId: conversation.id };
  }

  /* ------------------------------- agents ------------------------------- */

  private manualAgentPaths(): Record<string, string> {
    const raw = this.db.getPreference<unknown>('agents.manualPaths', {});
    if (!raw || typeof raw !== 'object') return {};
    const paths: Record<string, string> = {};
    for (const [agentId, value] of Object.entries(raw)) {
      if (isKnownAgent(agentId) && typeof value === 'string' && value.trim()) paths[agentId] = value.trim();
    }
    return paths;
  }

  private async agentList(force: boolean): Promise<AgentInfo[]> {
    if (!force && this.agentCache && Date.now() - this.agentCache.at < 30_000) {
      return this.agentCache.agents;
    }
    const discovered = await discoverAgents({ manual: this.manualAgentPaths() });
    const sessions = this.db.listAgentSessions(undefined, 500);
    const agents = discovered.map((agent) => {
      const own = sessions.filter((session) => session.agentId === agent.id);
      const active = own.filter((session) => session.status === 'running').length;
      const lastUsedAt = own[0]?.updatedAt;
      return {
        ...agent,
        session: { active, ...(lastUsedAt ? { lastUsedAt } : {}) },
      };
    });
    this.agentCache = { at: Date.now(), agents };
    return agents;
  }

  private async configureAgent(
    agentId: string,
    executable: string | null
  ): Promise<{ agents: AgentInfo[] }> {
    const definition = agentDefinition(agentId);
    if (!definition) throw new EvaError('validation', 'Unknown agent');
    if (definition.kind === 'native') {
      throw new EvaError('validation', 'EVA Native uses EVA providers and has no CLI executable.');
    }
    const manual = this.manualAgentPaths();
    if (!executable?.trim()) {
      delete manual[agentId];
    } else {
      const checked = await validateManualExecutable(executable);
      if (!checked.ok) throw new EvaError('validation', checked.message);
      manual[agentId] = checked.path;
    }
    this.db.setPreference('agents.manualPaths', manual);
    this.agentCache = undefined;
    return { agents: await this.agentList(true) };
  }

  private async openAgentTerminal(params: {
    workspaceId: string;
    agentId: string;
    conversationId?: string;
    cols?: number;
    rows?: number;
  }) {
    const workspace = this.manager.require(params.workspaceId);
    const definition = agentDefinition(params.agentId);
    if (!definition || definition.kind !== 'external') {
      throw new EvaError('validation', 'Only external coding agents can open a terminal session');
    }
    if (!definition.capabilities.includes('interactive')) {
      throw new EvaError('not_implemented', `${definition.name} does not expose an interactive terminal in EVA`);
    }
    if ([...this.running.values()].some((task) => task.workspaceId === workspace.id)) {
      throw new EvaError('conflict', 'Stop the running task before opening an agent terminal.');
    }
    const info = (await this.agentList(false)).find((agent) => agent.id === definition.id);
    if (!info?.installed || !info.executable) {
      throw new EvaError('agent_unavailable', `${definition.name} is not available. Configure its executable in Settings > Agents.`, {
        hint: info?.error,
      });
    }

    let conversation = params.conversationId ? this.db.getConversation(params.conversationId) : undefined;
    if (conversation && conversation.workspaceId !== workspace.id) {
      throw new EvaError('validation', 'That conversation belongs to a different project');
    }
    conversation ??= this.db.listConversations(workspace.id, 1)[0]
      ?? this.db.createConversation(workspace.id, `${definition.name} terminal`, definition.id);
    if (conversation.agentId !== definition.id) {
      this.db.setConversationAgent(conversation.id, definition.id);
      conversation = { ...conversation, agentId: definition.id };
    }

    const existing = this.agentTerminals.existing(workspace.id, definition.id, conversation.id);
    if (existing) return existing;

    const previous = definition.capabilities.includes('session_resume')
      ? this.db.latestAgentSession(conversation.id, definition.id)
      : undefined;
    const resumeId = previous?.externalSessionId;
    const session = this.db.createAgentSession({
      workspaceId: workspace.id,
      conversationId: conversation.id,
      agentId: definition.id,
      workingDir: workspace.root,
    });
    if (resumeId) this.db.updateAgentSession(session.id, { externalSessionId: resumeId });

    try {
      return this.agentTerminals.open({
        id: session.id,
        workspaceId: workspace.id,
        cwd: workspace.root,
        agentId: definition.id,
        conversationId: conversation.id,
        definition,
        executable: info.executable,
        ...(resumeId ? { resumeId } : {}),
        ...(params.cols ? { cols: params.cols } : {}),
        ...(params.rows ? { rows: params.rows } : {}),
      });
    } catch (error) {
      this.db.updateAgentSession(session.id, { status: 'failed' });
      throw new EvaError('agent_failed', `Could not start ${definition.name}: ${EvaError.from(error).message}`);
    }
  }

  private async runExternalTask(input: {
    task: TaskRecord;
    workspace: Workspace;
    history: LlmMessage[];
    content: string;
    conversationId: string;
    definition: AgentDefinition;
    executable: string;
    controller: AbortController;
  }): Promise<void> {
    const { task, workspace, conversationId, definition, controller } = input;
    const canResume = definition.capabilities.includes('session_resume');
    const previous = canResume ? this.db.latestAgentSession(conversationId, definition.id) : undefined;
    const resumeId = previous?.externalSessionId;
    const session = this.db.createAgentSession({
      workspaceId: workspace.id,
      conversationId,
      agentId: definition.id,
      workingDir: workspace.root,
    });
    if (resumeId) this.db.updateAgentSession(session.id, { externalSessionId: resumeId });

    let text = '';
    let stderr = '';
    let agentFailure: string | undefined;
    const openTools = new Map<string, { name: string; startedAt: number }>();
    const append = (chunk: string) => {
      if (!chunk) return;
      text += chunk;
      this.emit({ type: 'assistant.delta', taskId: task.id, conversationId, text: chunk });
    };
    const handle = (event: AgentOutputEvent) => {
      switch (event.type) {
        case 'text':
          append(event.text);
          break;
        case 'tool_start':
          openTools.set(event.id, { name: event.name, startedAt: Date.now() });
          this.emit({
            type: 'tool.started',
            taskId: task.id,
            callId: event.id,
            name: event.name,
            category: 'external',
            args: event.args ?? {},
          });
          break;
        case 'tool_end': {
          const tool = openTools.get(event.id);
          openTools.delete(event.id);
          const durationMs = Date.now() - (tool?.startedAt ?? Date.now());
          if (event.ok) {
            this.emit({
              type: 'tool.completed',
              taskId: task.id,
              callId: event.id,
              name: tool?.name ?? 'tool',
              ok: true,
              preview: event.preview,
              durationMs,
            });
          } else {
            this.emit({
              type: 'tool.failed',
              taskId: task.id,
              callId: event.id,
              name: tool?.name ?? 'tool',
              code: 'agent_tool_failed',
              message: event.preview || `${definition.name} reported a failed tool call.`,
            });
          }
          break;
        }
        case 'notice':
          this.db.addTaskEvent(task.id, 'agent.notice', { message: event.message });
          this.emit({ type: 'task.progress', taskId: task.id, message: event.message });
          break;
        case 'error':
          agentFailure = event.message;
          this.db.addTaskEvent(task.id, 'agent.error', { message: event.message });
          this.emit({ type: 'task.progress', taskId: task.id, message: event.message });
          break;
      }
    };

    const context = input.history
      .filter((message) => message.content.trim())
      .slice(-6)
      .map((message) => `${message.role}: ${message.content.slice(0, 1200)}`)
      .join('\n');
    const request =
      !resumeId && context
        ? `Previous conversation from this EVA chat, for context only:\n${context}\n\nCurrent request:\n${input.content}`
        : input.content;
    const prompt = `${request} (${RECAP_INSTRUCTION})`;

    let screen: Awaited<ReturnType<EvaRuntime['screenServerFor']>> | undefined;
    try {
      if (path.resolve(session.workingDir) !== path.resolve(workspace.root)) {
        throw new EvaError('validation', 'The agent session working directory does not match the active project.');
      }
      // Only Claude Code takes a per-run MCP server on its command line.
      if (definition.id === 'claude-code' && this.autonomy() !== 'readonly'
        && this.computerControlEnabled() && computerControlSupported()) {
        screen = await this.screenServerFor(task.id, workspace.id, controller.signal);
      }
      const result = await this.externalAgents.run({
        definition,
        executable: input.executable,
        prompt,
        cwd: workspace.root,
        signal: controller.signal,
        ...(resumeId ? { sessionId: resumeId } : {}),
        autonomy: this.autonomy(),
        ...(screen ? { mcp: screen.mcp } : {}),
        onEvent: handle,
        onStderr: (chunk) => {
          stderr = (stderr + chunk).slice(-4_000);
        },
      });

      for (const [id, tool] of openTools) {
        this.emit({
          type: 'tool.failed',
          taskId: task.id,
          callId: id,
          name: tool.name,
          code: 'agent_exited',
          message: 'The agent exited before reporting this tool result.',
        });
      }

      if (result.aborted || controller.signal.aborted) {
        this.db.updateTask(task.id, { status: 'cancelled', summary: 'Cancelled by the user' });
        this.db.updateAgentSession(session.id, { status: 'cancelled' });
        this.emit({ type: 'task.cancelled', taskId: task.id });
        return;
      }
      if (result.timedOut) {
        throw new EvaError('agent_timeout', `${definition.name} was stopped after running for too long.`);
      }
      if (result.code !== 0) {
        // The runner's stderr is already stripped of ANSI colouring; the local
        // copy is only a fallback for an agent that emitted nothing else.
        const detail = (result.stderr || stderr).trim();
        throw new EvaError(
          'agent_failed',
          `${definition.name} exited with code ${result.code}${detail ? `: ${redactString(detail).slice(-1_200)}` : '.'}`
        );
      }
      if (result.error || agentFailure) {
        throw new EvaError(
          'agent_failed',
          redactString(result.error ?? agentFailure ?? `${definition.name} reported an error.`)
        );
      }

      if (result.sessionId) this.db.updateAgentSession(session.id, { externalSessionId: result.sessionId });
      const finalText = text.trim() || `${definition.name} finished without textual output.`;
      const message = this.db.addMessage({ conversationId, role: 'assistant', content: finalText });
      this.db.touchConversation(conversationId);
      this.db.saveContext(conversationId, [
        ...input.history,
        { role: 'user', content: input.content },
        { role: 'assistant', content: finalText },
      ]);
      const verification = {
        required: true,
        verified: false,
        reason: `${definition.name} exited successfully. Review its changes; EVA did not execute a verification step.`,
      };
      this.db.updateTask(task.id, {
        status: 'unverified',
        summary: finalText.slice(0, 4_000),
        verification,
        completedAt: Date.now(),
      });
      this.db.updateAgentSession(session.id, { status: 'completed' });
      this.emit({
        type: 'assistant.message',
        taskId: task.id,
        conversationId,
        messageId: message.id,
        content: finalText,
      });
      this.emit({
        type: 'task.completed',
        taskId: task.id,
        summary: finalText.slice(0, 4_000),
        verification,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.db.updateTask(task.id, { status: 'cancelled', summary: 'Cancelled by the user' });
        this.db.updateAgentSession(session.id, { status: 'cancelled' });
        this.emit({ type: 'task.cancelled', taskId: task.id });
        return;
      }
      const eva = EvaError.from(error);
      log('error', 'external agent failed', { taskId: task.id, agentId: definition.id, code: eva.code });
      this.db.updateTask(task.id, { status: 'failed', error: eva.message });
      this.db.updateAgentSession(session.id, { status: 'failed' });
      this.db.addTaskEvent(task.id, 'task.failed', eva.toJSON());
      this.emit({ type: 'task.failed', taskId: task.id, code: eva.code, message: eva.message });
    } finally {
      await screen?.close();
      this.running.delete(task.id);
      this.approvals.cancelTask(task.id);
    }
  }

  private async askUser(
    taskId: string,
    workspaceId: string,
    signal: AbortSignal,
    request: Omit<Parameters<ApprovalStore['request']>[0], 'taskId' | 'workspaceId'>
  ): Promise<{ granted: boolean; approvalId: string; reason?: string }> {
    this.db.updateTask(taskId, { status: 'waiting_approval' });
    const pending = this.approvals.request({ taskId, workspaceId, ...request });
    this.db.recordApproval(pending.view);
    this.emit({ type: 'approval.required', taskId, approval: pending.view });
    const granted = await pending.decision;
    this.db.decideApproval(pending.view.id, granted ? 'granted' : 'denied');
    this.emit({ type: 'approval.resolved', taskId, approvalId: pending.view.id, granted });
    if (!signal.aborted) this.db.updateTask(taskId, { status: 'running' });
    return { granted, approvalId: pending.view.id, ...(granted ? {} : { reason: 'The user rejected this action' }) };
  }

  /** Lets Claude Code use the screen, with Eva's policy deciding each call. */
  private async screenServerFor(
    taskId: string,
    workspaceId: string,
    signal: AbortSignal
  ): Promise<{ mcp: AgentMcpServer; close: () => Promise<void> }> {
    const session = new ComputerSession({ tokenFile: path.join(this.dataDir, 'screen-portal-token') });
    const server = serveScreenTools(computerTools(session), async (tool, args) => {
      const description = tool.assess?.(args as never, undefined as never);
      const decision = decide(tool.category, this.autonomy(), { destructive: Boolean(description?.destructive) });
      if (decision === 'ask') {
        const answer = await this.askUser(taskId, workspaceId, signal, {
          category: tool.category,
          tool: tool.name,
          title: description?.title ?? 'Use your screen',
          reason: description?.reason ?? '',
          preview: description?.preview ?? tool.name,
          paths: [],
          args,
        });
        if (!answer.granted) return { ok: false, summary: 'The user rejected this action.' };
      }
      if (decision === 'deny' || signal.aborted) return { ok: false, summary: 'Not allowed.' };
      return tool.execute(args as never, { signal } as never);
    });
    // The token stays out of the process list: it goes in a private file.
    const configFile = path.join(this.dataDir, `screen-mcp-${taskId}.json`);
    await writeFile(
      configFile,
      JSON.stringify({
        mcpServers: { [SCREEN_SERVER]: { type: 'http', url: server.url, headers: { Authorization: `Bearer ${server.token}` } } },
      }),
      { mode: 0o600 }
    );
    return {
      mcp: { configFile, allow: `mcp__${SCREEN_SERVER}` },
      close: async () => {
        server.close();
        session.close();
        await rm(configFile, { force: true });
      },
    };
  }

  private async handleVoiceTranscript(target: VoiceTarget, text: string): Promise<void> {
    const approvals = this.approvals.list().filter((approval) => approval.workspaceId === target.workspaceId);
    const answer = text.toLowerCase().replace(/[^a-z ]/g, '').trim();
    if (approvals.length === 1 && /^(yes|approve|approved|allow|go ahead|yes please|no|deny|reject|dont allow)$/.test(answer)) {
      const granted = !/^(no|deny|reject|dont allow)$/.test(answer);
      await this.handle('approval.respond', { approvalId: approvals[0]!.id, granted });
      this.voice.speak(granted ? 'Approved. Continuing.' : 'Permission denied.');
      return;
    }
    if ([...this.running.values()].some((task) => task.workspaceId === target.workspaceId)) {
      this.emit({ type: 'voice.transcript', ...target, text, sent: false });
      this.voice.speak('I am still working. Your transcription has been saved as a draft.');
      return;
    }
    // Keep talking to the agent this chat already uses.
    const agentId = target.conversationId ? this.db.getConversation(target.conversationId)?.agentId : undefined;
    const result = await this.startChat({ ...target, content: text, ...(agentId ? { agentId } : {}) });
    this.emit({ type: 'voice.transcript', ...target, conversationId: result.conversationId, text, sent: true });
  }

  private toLlmMessage(role: string, content: string): LlmMessage | undefined {
    if (role === 'user') return { role: 'user', content };
    if (role === 'assistant' && content.trim()) return { role: 'assistant', content };
    return undefined;
  }

  private async runTask(input: {
    task: TaskRecord;
    workspace: Workspace;
    history: LlmMessage[];
    content: string;
    conversationId: string;
    autonomy: AutonomyPreset;
    controller: AbortController;
    model?: string;
    providerId?: string;
  }): Promise<void> {
    const { task, workspace, conversationId, controller } = input;
    const computer =
      this.computerControlEnabled() && computerControlSupported()
        ? new ComputerSession({ tokenFile: path.join(this.dataDir, 'screen-portal-token') })
        : undefined;

    try {
      const executor = new LocalExecutor(workspace, { fullAccess: input.autonomy === 'full-access' });
      const fileBaselines = new Map<string, Array<{ path: string; before: string | null }>>();
      const captureBaselines = async (name: string, args: unknown) => {
        const paths: string[] = [];
        if (name === 'write_file' && typeof (args as { path?: unknown }).path === 'string') paths.push((args as { path: string }).path);
        if (name === 'delete_file' && typeof (args as { path?: unknown }).path === 'string') paths.push((args as { path: string }).path);
        if (name === 'apply_patch' && Array.isArray((args as { edits?: unknown }).edits)) {
          for (const edit of (args as { edits: Array<{ path?: unknown }> }).edits) {
            if (typeof edit.path === 'string') paths.push(edit.path);
          }
        }
        const baselines: Array<{ path: string; before: string | null }> = [];
        for (const requested of paths) {
          try {
            const checked = await executor.resolve(requested);
            if (!checked.ok) continue;
            const content = await executor.readFile(checked.relativePath, 1024 * 1024).catch(() => null);
            baselines.push({ path: checked.relativePath, before: content });
          } catch {
            baselines.push({ path: requested, before: null });
          }
        }
        return baselines;
      };
      const repoRef = parseGitHubRemote(workspace.git.remoteUrl);
      const github = this.sessionToken ? createGitHubBridge(this.apiClient()) : undefined;

      const route = this.router.select({
        ...(input.model ? { model: input.model } : {}),
        ...(input.providerId ? { providerId: input.providerId } : {}),
      });

      const instructionFiles = await this.manager.instructionFiles(workspace, executor);
      const memories = this.db.searchMemories(workspace.id, input.content, 5).map((memory) => ({
        kind: memory.kind,
        text: memory.text,
      }));

      const systemPrompt = buildSystemPrompt({
        workspace,
        autonomy: input.autonomy,
        instructionFiles,
        memories,
        model: route.model,
        quickChat: workspace.root === path.join(this.dataDir, 'quick-chat'),
        ...(workspace.worktree ? { worktree: workspace.worktree } : {}),
      });

      const registry = createCodingRegistry();
      for (const tool of this.browser.tools(workspace.id)) registry.register(tool);
      for (const tool of await this.mcp.tools()) registry.register(tool);
      if (computer) for (const tool of computerTools(computer)) registry.register(tool);
      registry.register({
        name: 'recall_conversation', category: 'read',
        description: 'Search the complete saved history of this conversation for older goals, decisions, code, and tool results, including work before a restart or model change.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        schema: z.object({ query: z.string().min(1) }),
        execute: async ({ query }) => {
          const words = query.toLowerCase().split(/\s+/).filter(Boolean);
          const matches = input.history.map((message, index) => ({ index, message, text: JSON.stringify(message).toLowerCase() }))
            .filter((item) => words.some((word: string) => item.text.includes(word))).slice(-12)
            .map(({ index, message }) => ({ index, role: message.role, content: message.content.slice(0, 8000),
              ...(message.role === 'assistant' ? { toolCalls: message.toolCalls } : {}) }));
          return { ok: true, summary: `Found ${matches.length} saved messages`, data: matches };
        },
      });
      registry.register({
        name: 'create_project', category: 'high_impact',
        description: 'Create a brand-new project folder at an absolute path, register it as an Eva project, add a README, and initialise a git repository. Use this when the user asks you to create a new project at a specific location, then write its files with absolute paths inside that folder.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path of the new project folder, e.g. /work/projects/my-app' },
            name: { type: 'string', description: 'Project name (defaults to the folder name)' },
            initGit: { type: 'boolean', description: 'Initialise a git repository (default true)' },
          },
          required: ['path'],
        },
        schema: z.object({
          path: z.string().min(1),
          name: z.string().min(1).max(120).optional(),
          initGit: z.boolean().default(true),
        }),
        assess: ({ path: target }) => ({
          title: 'Create project',
          preview: target,
          paths: [target],
          reason: 'Creates and registers a new project folder',
        }),
        execute: async ({ path: target, name, initGit }) => {
          try {
            const project = await this.manager.createProject({
              path: target,
              ...(name ? { name } : {}),
              initGit,
            });
            this.emit({ type: 'workspace.updated', workspace: project });
            return {
              ok: true,
              summary: `Created project ${project.name} at ${project.root}`,
              data: { id: project.id, name: project.name, root: project.root },
              preview: `${project.root}\nWrite files with absolute paths inside this folder.`,
            };
          } catch (error) {
            const eva = EvaError.from(error, 'tool_failed');
            return { ok: false, summary: eva.message, error: { code: eva.code, message: eva.message } };
          }
        },
      });

      const result = await runAgentTurn({
        provider: route.provider,
        providerId: route.providerId,
        model: route.model,
        role: route.role,
        routeReason: route.reason,
        systemPrompt: `${systemPrompt}\n\n${RECAP_INSTRUCTION}`,
        tools: registry,
        toolContext: {
          executor,
          ...(repoRef ? { repoRef } : {}),
          ...(github ? { github } : {}),
        },
        history: prepareHistory(input.history),
        // Working an interface takes many small steps.
        ...(computer ? { maxIterations: 60 } : {}),
        onCheckpoint: (messages) => {
          // Keep the complete archive, not the compacted prompt passed to the model.
          const currentUser = messages.findLastIndex((message) => message.role === 'user' && message.content === input.content);
          this.db.saveContext(conversationId, [...input.history, ...messages.slice(Math.max(0, currentUser))]);
        },
        userMessage: input.content,
        autonomy: input.autonomy,
        signal: controller.signal,
        gate: {
          request: (request) =>
            this.askUser(task.id, workspace.id, controller.signal, {
              category: request.category,
              tool: request.tool,
              title: request.description.title,
              reason: request.description.reason ?? '',
              preview: request.description.preview,
              paths: request.description.paths ?? [],
              args: request.args,
            }),
        },
        onEvent: (event) => {
          switch (event.type) {
            case 'model':
              this.emit({
                type: 'model.selected',
                taskId: task.id,
                role: event.role,
                providerId: event.providerId,
                model: event.model,
                reason: event.reason,
              });
              break;
            case 'text':
              this.emit({
                type: 'assistant.delta',
                taskId: task.id,
                conversationId,
                text: event.text,
              });
              break;
            case 'tool_start':
              this.db.addTaskEvent(task.id, 'tool.started', {
                name: event.name,
                args: event.args,
                category: event.category,
              });
              this.emit({
                type: 'tool.started',
                taskId: task.id,
                callId: event.callId,
                name: event.name,
                category: event.category,
                args: event.args,
              });
              break;
            case 'tool_output':
              this.emit({
                type: 'tool.output',
                taskId: task.id,
                callId: event.callId,
                stream: event.stream,
                chunk: event.chunk,
              });
              break;
            case 'tool_result':
              this.db.addTaskEvent(task.id, 'tool.result', {
                name: event.name,
                ok: event.ok,
                summary: event.summary,
              });
              this.emit(
                event.ok
                  ? {
                      type: 'tool.completed',
                      taskId: task.id,
                      callId: event.callId,
                      name: event.name,
                      ok: true,
                      preview: event.summary,
                      durationMs: event.durationMs,
                    }
                  : {
                      type: 'tool.failed',
                      taskId: task.id,
                      callId: event.callId,
                      name: event.name,
                      code: event.errorCode ?? 'tool_failed',
                      message: event.summary,
                    }
              );
              if (event.ok && event.result?.data) {
                const data = event.result.data as Record<string, unknown>;
                const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
                if (event.name === 'write_file' && typeof data.path === 'string') {
                  changes.push({ path: data.path, before: (data.before as string | null) ?? null, after: (data.after as string | null) ?? null });
                }
                if (event.name === 'write_absolute_file' && typeof data.path === 'string') {
                  changes.push({ path: data.path, before: (data.before as string | null) ?? null, after: (data.after as string | null) ?? null });
                }
                if (event.name === 'delete_file' && typeof data.path === 'string') {
                  changes.push({ path: data.path, before: (data.before as string | null) ?? null, after: null });
                }
                if (event.name === 'apply_patch' && Array.isArray(data.changed)) {
                  for (const entry of data.changed as Array<Record<string, unknown>>) {
                    if (typeof entry.path === 'string') {
                      changes.push({
                        path: entry.path,
                        before: (entry.before as string | null) ?? null,
                        after: (entry.after as string | null) ?? null,
                      });
                    }
                  }
                }
                for (const change of changes) {
                  const operation =
                    change.before === null && change.after !== null
                      ? 'create'
                      : change.before !== null && change.after === null
                        ? 'delete'
                        : 'update';
                  this.emit({
                    type: 'file.changed',
                    taskId: task.id,
                    path: change.path,
                    operation,
                    before: change.before,
                    after: change.after,
                    diff: computeUnifiedDiff(change.path, change.before, change.after),
                  });
                }
              }
              break;
            case 'verification':
              this.db.addTaskEvent(task.id, 'verification', event.result);
              this.emit({
                type: 'task.progress',
                taskId: task.id,
                message: `Verification required: ${event.result.reason}`,
              });
              break;
            case 'usage':
              break;
            default:
              break;
          }
        },
      });

      if (result.cancelled) {
        this.db.updateTask(task.id, { status: 'cancelled', summary: 'Cancelled by the user' });
        this.emit({ type: 'task.cancelled', taskId: task.id });
        return;
      }

      const message = this.db.addMessage({
        conversationId,
        role: 'assistant',
        content: result.text,
      });
      this.emit({
        type: 'assistant.message',
        taskId: task.id,
        conversationId,
        messageId: message.id,
        content: result.text,
      });

      const status = result.verification.verified ? 'completed' : 'unverified';
      this.db.updateTask(task.id, {
        status,
        summary: result.text.slice(0, 4_000),
        changedFiles: result.changedFiles,
        verification: result.verification,
        completedAt: Date.now(),
      });

      if (result.text.trim()) {
        this.db.remember({
          workspaceId: workspace.id,
          kind: 'task',
          text: redactString(`Goal: ${task.goal.slice(0, 300)}\nOutcome: ${result.text.slice(0, 700)}`),
          tags: ['task'],
        });
      }

      this.emit({
        type: 'task.completed',
        taskId: task.id,
        summary: result.text.slice(0, 4_000),
        verification: result.verification,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.db.updateTask(task.id, { status: 'cancelled', summary: 'Cancelled by the user' });
        this.emit({ type: 'task.cancelled', taskId: task.id });
        return;
      }
      const eva = EvaError.from(error);
      log('error', 'task failed', { taskId: task.id, code: eva.code });
      this.db.updateTask(task.id, { status: 'failed', error: eva.message });
      this.db.addTaskEvent(task.id, 'task.failed', eva.toJSON());
      this.emit({ type: 'task.failed', taskId: task.id, code: eva.code, message: eva.message });
    } finally {
      computer?.close();
      this.running.delete(task.id);
      this.approvals.cancelTask(task.id);
    }
  }

  /* -------------------------------- auth -------------------------------- */

  private async beginAuth(): Promise<{ url: string; state: string }> {
    // The browser would otherwise open a dead API URL and GitHub would never be
    // reached. Fail with the actual address so the UI can show a useful error.
    const health = await this.fetchImpl(`${this.apiBaseUrl}/healthz`, {
      signal: AbortSignal.timeout(5_000),
    }).catch((error) => {
      throw new EvaError('network', `Cannot reach the Eva account service at ${this.apiBaseUrl}`, {
        hint: 'Start the API (bun run api or docker compose up) or set the API URL in Settings.',
        cause: error,
      });
    });
    if (!health.ok) {
      throw new EvaError('provider_unavailable', `The Eva account service at ${this.apiBaseUrl} is not healthy`, {
        hint: 'Check the API logs and try again.',
      });
    }

    const state = randomUUID();
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    this.authPending.set(state, { verifier, createdAt: Date.now() });

    // Drop stale pending states.
    for (const [key, value] of this.authPending) {
      if (Date.now() - value.createdAt > 10 * 60_000) this.authPending.delete(key);
    }

    const url = new URL(`${this.apiBaseUrl}/v1/auth/github/start`);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('redirect_uri', this.desktopRedirect);
    return { url: url.toString(), state };
  }

  private async completeAuth(rawUrl: string): Promise<{ authenticated: boolean; user?: SessionUser }> {
    await this.authRestore;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new EvaError('validation', 'Invalid authentication callback URL');
    }
    if (parsed.protocol !== 'eva:') {
      throw new EvaError('validation', 'Unexpected authentication callback scheme');
    }

    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    const error = parsed.searchParams.get('error');
    if (error) {
      throw new EvaError('auth_invalid', `GitHub authorization was not completed: ${error}`);
    }
    if (!code || !state) {
      throw new EvaError('validation', 'The authentication callback is missing code or state');
    }

    const pending = this.authPending.get(state);
    if (!pending) {
      throw new EvaError('auth_invalid', 'The authentication state is unknown or expired', {
        hint: 'Start the sign-in again.',
      });
    }
    this.authPending.delete(state);

    const tokens = await this.apiRequest<{
      sessionToken: string;
      refreshToken: string;
      user: SessionUser;
    }>('/v1/auth/exchange', {
      code,
      state,
      codeVerifier: pending.verifier,
      device: this.deviceInfo(),
    });

    this.sessionToken = tokens.sessionToken;
    this.authUser = tokens.user;
    try {
      await this.secrets.set(AUTH_REFRESH_SECRET, tokens.refreshToken);
    } catch {
      // A missing keyring must not discard a completed OAuth exchange; the
      // session works for this run, it just cannot be restored after restart.
      this.emit({
        type: 'runtime.error',
        code: 'keyring_unavailable',
        message:
          'Signed in, but the refresh token could not be saved to the keyring. Eva will sign out when it restarts.',
      });
    }
    this.db.setPreference('auth.user', tokens.user);
    this.emit({ type: 'auth.state', state: { authenticated: true, user: tokens.user } });
    return { authenticated: true, user: tokens.user };
  }

  private async logout(): Promise<{ authenticated: false }> {
    // An in-flight refresh must finish before revoking the session.
    await this.authRestore;
    const token = this.sessionToken;
    this.sessionToken = null;
    this.authUser = undefined;
    await this.secrets.delete(AUTH_REFRESH_SECRET).catch(() => undefined);
    this.db.setPreference('auth.user', null);
    this.emit({ type: 'auth.state', state: { authenticated: false } });

    if (token) {
      await this.fetchImpl(`${this.apiBaseUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }
    return { authenticated: false };
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const tasks = [...this.running.values()];
    for (const task of tasks) task.controller.abort();
    this.approvals.cancelAll();
    await Promise.allSettled([...tasks.map((task) => task.completion), this.authRestore]);
    await Promise.allSettled([
      this.terminals.shutdown(),
      this.agentTerminals.shutdown(),
      this.agentProcesses.shutdown(),
      this.browser.shutdown(),
      this.mcp.shutdown(),
      this.voice.shutdown(),
    ]);
    this.db.close();
  }
}

export async function createEvaRuntime(options: RuntimeOptions): Promise<EvaRuntime> {
  return EvaRuntime.create(options);
}

export { VERSION };
