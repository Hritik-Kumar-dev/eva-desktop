// Eva runtime: the single owner of workspaces, the local executor, providers,
// tasks, approvals and persistence. It has no network listener; the Tauri shell
// (or the CLI) talks to it over stdin/stdout NDJSON.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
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
import { ApprovalStore } from '@eva/permissions';
import {
  EvaError,
  PROTOCOL_VERSION,
  parseParams,
  redactString,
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
import { SecretToolStore, type SecretStore } from './secrets.js';
import { createGitHubBridge } from './githubBridge.js';
import { createCodingRegistry } from '@eva/tools';
import { buildSystemPrompt, runAgentTurn } from '@eva/agent';
import { log } from './log.js';

const VERSION = '0.1.0';
const PROVIDER_SECRET_PREFIX = 'provider.';
const AUTH_REFRESH_SECRET = 'auth.refresh';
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
  private readonly dataDir: string;
  apiBaseUrl: string;
  private readonly desktopRedirect: string;
  private sessionToken: string | null = null;
  private authUser: SessionUser | undefined;
  private closed = false;

  private constructor(options: RuntimeOptions) {
    this.dataDir = options.dataDir;
    this.db = options.database ?? new EvaDatabase(path.join(options.dataDir, 'eva.sqlite'));
    this.manager = new WorkspaceManager({ db: this.db });
    this.secrets = options.secretStore ?? new SecretToolStore();
    this.emitEvent = options.emit ?? (() => {});
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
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

  get version(): string {
    return VERSION;
  }

  private async init(): Promise<void> {
    this.manager.hydrate();
    await this.rebuildProviders();
    // Restoring a session must never block startup.
    await this.restoreAuth().catch(() => undefined);
  }

  /* ------------------------------ plumbing ------------------------------ */

  private emit(event: EvaEvent): void {
    try {
      this.emitEvent(event);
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
      const apiKey = (await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)) ?? undefined;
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
    const refreshToken = await this.secret(AUTH_REFRESH_SECRET);
    const cachedUser = this.db.getPreference<SessionUser | null>('auth.user', null);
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
      case 'workspace.list':
        return { workspaces: this.manager.list() };
      case 'workspace.inspect': {
        const workspace = await this.manager.inspect(params.workspaceId);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }
      case 'workspace.remove': {
        this.manager.remove(params.workspaceId);
        return { removed: true };
      }
      case 'workspace.select': {
        const workspace = this.manager.touch(params.workspaceId);
        this.db.setPreference('workspace.active', workspace.id);
        this.emit({ type: 'workspace.updated', workspace });
        return workspace;
      }

      case 'provider.upsert':
        return this.upsertProvider(params);
      case 'provider.list': {
        const records = this.db.listProviders();
        const summaries = await Promise.all(
          records.map(async (record) =>
            summariseProvider(record, Boolean(await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)))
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
        const models = await adapter.listModels();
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

      case 'conversation.list':
        return { conversations: this.db.listConversations(params.workspaceId, params.limit) };
      case 'conversation.messages': {
        const conversation = this.db.getConversation(params.conversationId);
        if (!conversation) throw new EvaError('not_found', 'Unknown conversation');
        return { messages: this.db.listMessages(conversation.id, params.limit) };
      }

      case 'auth.begin':
        return this.beginAuth();
      case 'auth.complete':
        return this.completeAuth(params.url);
      case 'auth.status': {
        if (this.sessionToken && this.authUser) {
          return { authenticated: true, user: this.authUser };
        }
        await this.restoreAuth().catch(() => undefined);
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

      case 'settings.get':
        return {
          autonomy: this.autonomy(),
          allowCloud: this.db.getPreference<boolean>('providers.allowCloud', true),
          apiBaseUrl: this.apiBaseUrl,
          activeWorkspaceId: this.db.getPreference<string | null>('workspace.active', null),
          roles: this.db.getModelRoles(),
          onboardingComplete: this.db.getPreference<boolean>('onboarding.complete', false),
        };
      case 'settings.set': {
        const patch = params.patch as Record<string, unknown>;
        if (patch.autonomy !== undefined) {
          const value = String(patch.autonomy);
          if (!['readonly', 'strict', 'balanced', 'trusted'].includes(value)) {
            throw new EvaError('validation', 'Unknown autonomy preset');
          }
          this.db.setPreference('autonomy', value);
        }
        if (patch.allowCloud !== undefined) {
          this.db.setPreference('providers.allowCloud', Boolean(patch.allowCloud));
          this.router.update({ allowCloud: Boolean(patch.allowCloud) });
        }
        if (patch.onboardingComplete !== undefined) {
          this.db.setPreference('onboarding.complete', Boolean(patch.onboardingComplete));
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
    const apiKey = (await this.secret(`${PROVIDER_SECRET_PREFIX}${record.id}`)) ?? undefined;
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
    return summariseProvider(record, Boolean(await this.secret(`${PROVIDER_SECRET_PREFIX}${id}`)));
  }

  private async testProvider(providerId: string, model?: string) {
    const record = this.db.getProvider(providerId);
    if (!record) throw new EvaError('not_found', 'Unknown provider');
    const adapter = await this.adapterFor(record, model);
    const result = await adapter.test(model);
    if (result.ok && result.models?.length) {
      this.db.upsertProvider({ ...record, models: result.models });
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
  }): Promise<{ taskId: string; conversationId: string }> {
    const workspace = this.manager.require(params.workspaceId);
    const conversation =
      (params.conversationId ? this.db.getConversation(params.conversationId) : undefined) ??
      this.db.createConversation(workspace.id, params.content.slice(0, 60));

    if (conversation.workspaceId !== workspace.id) {
      throw new EvaError('validation', 'That conversation belongs to a different workspace');
    }

    const history = this.db.listMessages(conversation.id, MAX_HISTORY_MESSAGES);
    this.db.addMessage({ conversationId: conversation.id, role: 'user', content: params.content });
    this.db.touchConversation(conversation.id);

    const task = this.db.createTask({
      conversationId: conversation.id,
      workspaceId: workspace.id,
      goal: params.content,
    });

    const controller = new AbortController();
    this.running.set(task.id, { controller });

    this.emit({
      type: 'task.started',
      taskId: task.id,
      conversationId: conversation.id,
      workspaceId: workspace.id,
      goal: task.goal,
    });

    void this.runTask({
      task,
      workspace,
      history: history.map((message) => this.toLlmMessage(message.role, message.content)),
      content: params.content,
      conversationId: conversation.id,
      autonomy: params.autonomy ?? this.autonomy(),
      controller,
      ...(params.model ? { model: params.model } : {}),
      ...(params.providerId ? { providerId: params.providerId } : {}),
    });

    return { taskId: task.id, conversationId: conversation.id };
  }

  private toLlmMessage(role: string, content: string): LlmMessage | undefined {
    if (role === 'user') return { role: 'user', content };
    if (role === 'assistant' && content.trim()) return { role: 'assistant', content };
    return undefined;
  }

  private async runTask(input: {
    task: TaskRecord;
    workspace: Workspace;
    history: Array<LlmMessage | undefined>;
    content: string;
    conversationId: string;
    autonomy: AutonomyPreset;
    controller: AbortController;
    model?: string;
    providerId?: string;
  }): Promise<void> {
    const { task, workspace, conversationId, controller } = input;

    try {
      const executor = new LocalExecutor(workspace);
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
      });

      const registry = createCodingRegistry();

      const result = await runAgentTurn({
        provider: route.provider,
        providerId: route.providerId,
        model: route.model,
        role: route.role,
        routeReason: route.reason,
        systemPrompt,
        tools: registry,
        toolContext: {
          executor,
          ...(repoRef ? { repoRef } : {}),
          ...(github ? { github } : {}),
        },
        history: input.history.filter((message): message is LlmMessage => Boolean(message)),
        userMessage: input.content,
        autonomy: input.autonomy,
        signal: controller.signal,
        gate: {
          request: async (request) => {
            this.db.updateTask(task.id, { status: 'waiting_approval' });
            const pending = this.approvals.request({
              taskId: task.id,
              workspaceId: workspace.id,
              category: request.category,
              tool: request.tool,
              title: request.description.title,
              reason: request.description.reason ?? '',
              preview: request.description.preview,
              paths: request.description.paths ?? [],
              args: request.args,
            });
            this.db.recordApproval(pending.view);
            this.emit({ type: 'approval.required', taskId: task.id, approval: pending.view });
            const granted = await pending.decision;
            this.db.decideApproval(pending.view.id, granted ? 'granted' : 'denied');
            this.emit({
              type: 'approval.resolved',
              taskId: task.id,
              approvalId: pending.view.id,
              granted,
            });
            if (!controller.signal.aborted) this.db.updateTask(task.id, { status: 'running' });
            return {
              granted,
              approvalId: pending.view.id,
              ...(granted ? {} : { reason: 'The user rejected this action' }),
            };
          },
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
      this.running.delete(task.id);
      this.approvals.cancelTask(task.id);
    }
  }

  /* -------------------------------- auth -------------------------------- */

  private beginAuth(): { url: string; state: string } {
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
    for (const [, task] of this.running) task.controller.abort();
    this.approvals.cancelAll();
    this.db.close();
  }
}

export async function createEvaRuntime(options: RuntimeOptions): Promise<EvaRuntime> {
  return EvaRuntime.create(options);
}

export { VERSION };
