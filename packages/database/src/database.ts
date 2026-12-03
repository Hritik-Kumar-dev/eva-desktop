import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type {
  AgentSessionRecord,
  ChatMessageRecord,
  ConversationRecord,
  ModelRoles,
  ProviderKind,
  ProviderSummary,
  TaskEventRecord,
  TaskRecord,
  TaskStatus,
  Workspace,
} from '@eva/shared';
import { MIGRATIONS } from './migrations.js';

interface WorkspaceRow {
  id: string;
  name: string;
  root: string;
  git_json: string;
  project_json: string;
  worktree_json: string | null;
  created_at: number;
  last_opened_at: number;
}

interface ConversationRow {
  id: string;
  workspace_id: string;
  title: string;
  agent_id: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  tool_calls_json: string | null;
  created_at: number;
}

interface TaskRow {
  id: string;
  conversation_id: string;
  workspace_id: string;
  goal: string;
  status: string;
  summary: string | null;
  error: string | null;
  changed_files_json: string;
  verification_json: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface ProviderRow {
  id: string;
  kind: string;
  label: string;
  base_url: string;
  cloud: number;
  enabled: number;
  models_json: string;
  created_at: number;
}

export interface ProviderRecord {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string;
  cloud: boolean;
  enabled: boolean;
  models: string[];
  createdAt: number;
}

export interface StoredMemory {
  id: string;
  workspaceId: string;
  kind: string;
  text: string;
  tags: string[];
  pinned: boolean;
  hits: number;
  createdAt: number;
  updatedAt: number;
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

interface AgentSessionRow {
  id: string;
  workspace_id: string;
  conversation_id: string;
  agent_id: string;
  working_dir: string;
  external_session_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export class EvaDatabase {
  readonly db: Database;

  constructor(filePath: string) {
    this.db = new Database(filePath, { create: true, strict: true });
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);'
    );
    const applied = new Set(
      (this.db.query('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
        (row) => row.version
      )
    );

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db
          .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, Date.now());
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /* ----------------------------- workspaces ----------------------------- */

  upsertWorkspace(workspace: Workspace): void {
    this.db
      .query(
        `INSERT INTO workspaces (id, name, root, git_json, project_json, worktree_json, created_at, last_opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           root = excluded.root,
           git_json = excluded.git_json,
           project_json = excluded.project_json,
           worktree_json = excluded.worktree_json,
           last_opened_at = excluded.last_opened_at`
      )
      .run(
        workspace.id,
        workspace.name,
        workspace.root,
        JSON.stringify(workspace.git),
        JSON.stringify(workspace.project),
        workspace.worktree ? JSON.stringify(workspace.worktree) : null,
        workspace.createdAt,
        workspace.lastOpenedAt
      );
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .query('SELECT * FROM workspaces ORDER BY last_opened_at DESC')
      .all() as WorkspaceRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      root: row.root,
      git: parseJson(row.git_json, { isRepository: false }),
      project: parseJson(row.project_json, {
        languages: [],
        packageManagers: [],
        testCommands: [],
        buildCommands: [],
        instructionFiles: [],
        entryPoints: [],
        projectTypes: [],
      }),
      ...(row.worktree_json
        ? { worktree: parseJson(row.worktree_json, undefined as Workspace['worktree']) }
        : {}),
      createdAt: row.created_at,
      lastOpenedAt: row.last_opened_at,
    }));
  }

  getWorkspace(id: string): Workspace | undefined {
    return this.listWorkspaces().find((workspace) => workspace.id === id);
  }

  removeWorkspace(id: string): void {
    this.db.query('DELETE FROM workspaces WHERE id = ?').run(id);
  }

  /* ---------------------------- conversations --------------------------- */

  createConversation(workspaceId: string, title: string, agentId = 'native'): ConversationRecord {
    const record: ConversationRecord = {
      id: randomUUID(),
      workspaceId,
      title: title.slice(0, 120),
      agentId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.db
      .query(
        'INSERT INTO conversations (id, workspace_id, title, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(record.id, record.workspaceId, record.title, record.agentId, record.createdAt, record.updatedAt);
    return record;
  }

  listConversations(workspaceId?: string, limit = 50): ConversationRecord[] {
    const rows = workspaceId
      ? (this.db
          .query('SELECT * FROM conversations WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?')
          .all(workspaceId, limit) as ConversationRow[])
      : (this.db
          .query('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?')
          .all(limit) as ConversationRow[]);
    return rows.map(this.toConversation);
  }

  getConversation(id: string): ConversationRecord | undefined {
    const row = this.db.query('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | null;
    return row ? this.toConversation(row) : undefined;
  }

  touchConversation(id: string): void {
    this.db.query('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  setConversationAgent(id: string, agentId: string): void {
    this.db.query('UPDATE conversations SET agent_id = ? WHERE id = ?').run(agentId, id);
  }

  /** Removes a conversation; messages, tasks and saved context cascade with it. */
  deleteConversation(id: string): boolean {
    return this.db.query('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
  }

  addMessage(message: Omit<ChatMessageRecord, 'id' | 'createdAt'> & { id?: string }): ChatMessageRecord {
    const record: ChatMessageRecord = {
      id: message.id ?? randomUUID(),
      conversationId: message.conversationId,
      role: message.role,
      content: message.content,
      createdAt: Date.now(),
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    };
    this.db
      .query(
        'INSERT INTO messages (id, conversation_id, role, content, tool_calls_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        record.id,
        record.conversationId,
        record.role,
        record.content,
        record.toolCalls ? JSON.stringify(record.toolCalls) : null,
        record.createdAt
      );
    return record;
  }

  interruptRunningTasks(): void {
    this.db.query(`UPDATE tasks SET status = 'cancelled', summary = 'Interrupted by runtime restart',
      updated_at = ?, completed_at = ? WHERE status IN ('running', 'waiting_approval')`).run(Date.now(), Date.now());
  }

  loadContext<T>(conversationId: string): T | undefined {
    const row = this.db.query('SELECT messages_json FROM conversation_context WHERE conversation_id = ?')
      .get(conversationId) as { messages_json: string } | null;
    return row ? JSON.parse(row.messages_json) as T : undefined;
  }

  saveContext(conversationId: string, messages: unknown): void {
    this.db.query(`INSERT INTO conversation_context VALUES (?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET messages_json = excluded.messages_json, updated_at = excluded.updated_at`)
      .run(conversationId, JSON.stringify(messages), Date.now());
  }

  listMessages(conversationId: string, limit = 200): ChatMessageRecord[] {
    const rows = this.db
      .query('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(conversationId, limit) as MessageRow[];
    return rows.reverse().map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role as ChatMessageRecord['role'],
      content: row.content,
      createdAt: row.created_at,
      ...(row.tool_calls_json
        ? { toolCalls: parseJson(row.tool_calls_json, [] as NonNullable<ChatMessageRecord['toolCalls']>) }
        : {}),
    }));
  }

  private toConversation = (row: ConversationRow): ConversationRecord => ({
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    agentId: row.agent_id || 'native',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  /* -------------------------------- tasks ------------------------------- */

  createTask(input: { conversationId: string; workspaceId: string; goal: string }): TaskRecord {
    const record: TaskRecord = {
      id: randomUUID(),
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      goal: input.goal,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      changedFiles: [],
    };
    this.db
      .query(
        `INSERT INTO tasks (id, conversation_id, workspace_id, goal, status, changed_files_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`
      )
      .run(record.id, record.conversationId, record.workspaceId, record.goal, record.status, record.createdAt, record.updatedAt);
    return record;
  }

  updateTask(
    id: string,
    patch: {
      status?: TaskStatus;
      summary?: string;
      error?: string;
      changedFiles?: string[];
      verification?: TaskRecord['verification'];
      completedAt?: number;
    }
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const values: Array<string | number | null> = [Date.now()];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (patch.summary !== undefined) {
      sets.push('summary = ?');
      values.push(patch.summary);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      values.push(patch.error);
    }
    if (patch.changedFiles !== undefined) {
      sets.push('changed_files_json = ?');
      values.push(JSON.stringify(patch.changedFiles));
    }
    if (patch.verification !== undefined) {
      sets.push('verification_json = ?');
      values.push(JSON.stringify(patch.verification));
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?');
      values.push(patch.completedAt);
    }
    values.push(id);
    this.db.query(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.query('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | null;
    return row ? this.toTask(row) : undefined;
  }

  listTasks(workspaceId?: string, limit = 50): TaskRecord[] {
    const rows = workspaceId
      ? (this.db
          .query('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(workspaceId, limit) as TaskRow[])
      : (this.db.query('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as TaskRow[]);
    return rows.map((row) => this.toTask(row));
  }

  private toTask(row: TaskRow): TaskRecord {
    const verification = parseJson<TaskRecord['verification'] | null>(row.verification_json, null);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      workspaceId: row.workspace_id,
      goal: row.goal,
      status: row.status as TaskStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.error ? { error: row.error } : {}),
      changedFiles: parseJson(row.changed_files_json, [] as string[]),
      ...(verification ? { verification } : {}),
    };
  }

  addTaskEvent(taskId: string, kind: string, payload: unknown): void {
    this.db
      .query('INSERT INTO task_events (task_id, at, kind, payload_json) VALUES (?, ?, ?, ?)')
      .run(taskId, Date.now(), kind, JSON.stringify(payload ?? null));
  }

  listTaskEvents(taskId: string, limit = 500): TaskEventRecord[] {
    const rows = this.db
      .query('SELECT id, task_id, at, kind, payload_json FROM task_events WHERE task_id = ? ORDER BY id ASC LIMIT ?')
      .all(taskId, limit) as Array<{ id: number; task_id: string; at: number; kind: string; payload_json: string }>;
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      at: row.at,
      kind: row.kind,
      payload: parseJson<unknown>(row.payload_json, null),
    }));
  }

  /* ------------------------------ approvals ----------------------------- */

  recordApproval(view: {
    id: string;
    taskId: string;
    workspaceId: string;
    category: string;
    tool: string;
    title: string;
    reason: string;
    preview: string;
    paths: string[];
    fingerprint: string;
  }): void {
    this.db
      .query(
        `INSERT INTO approvals (id, task_id, workspace_id, category, tool, title, reason, preview, paths_json, fingerprint, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        view.id,
        view.taskId,
        view.workspaceId,
        view.category,
        view.tool,
        view.title,
        view.reason,
        view.preview,
        JSON.stringify(view.paths),
        view.fingerprint,
        Date.now()
      );
  }

  decideApproval(id: string, status: 'granted' | 'denied' | 'expired'): void {
    this.db
      .query('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
  }

  /* ------------------------------ providers ----------------------------- */

  upsertProvider(record: ProviderRecord): void {
    this.db
      .query(
        `INSERT INTO providers (id, kind, label, base_url, cloud, enabled, models_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           label = excluded.label,
           base_url = excluded.base_url,
           cloud = excluded.cloud,
           enabled = excluded.enabled,
           models_json = excluded.models_json`
      )
      .run(
        record.id,
        record.kind,
        record.label,
        record.baseUrl,
        record.cloud ? 1 : 0,
        record.enabled ? 1 : 0,
        JSON.stringify(record.models),
        record.createdAt
      );
  }

  listProviders(): ProviderRecord[] {
    const rows = this.db.query('SELECT * FROM providers ORDER BY created_at ASC').all() as ProviderRow[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as ProviderKind,
      label: row.label,
      baseUrl: row.base_url,
      cloud: Boolean(row.cloud),
      enabled: Boolean(row.enabled),
      models: parseJson(row.models_json, [] as string[]),
      createdAt: row.created_at,
    }));
  }

  getProvider(id: string): ProviderRecord | undefined {
    return this.listProviders().find((provider) => provider.id === id);
  }

  removeProvider(id: string): void {
    this.transaction(() => {
      this.db.query('DELETE FROM providers WHERE id = ?').run(id);
      const roles = this.getModelRoles();
      for (const role of Object.keys(roles) as Array<keyof typeof roles>) {
        if (roles[role]?.providerId === id) delete roles[role];
      }
      this.setModelRoles(roles);
    });
  }

  /* ---------------------------- model settings -------------------------- */

  getModelRoles(): ModelRoles {
    const row = this.db.query('SELECT roles_json FROM model_settings WHERE id = 1').get() as
      | { roles_json: string }
      | null;
    return row ? parseJson(row.roles_json, {} as ModelRoles) : {};
  }

  setModelRoles(roles: ModelRoles): void {
    this.db
      .query(
        `INSERT INTO model_settings (id, roles_json) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET roles_json = excluded.roles_json`
      )
      .run(JSON.stringify(roles));
  }

  /* ------------------------------- memories ----------------------------- */

  remember(input: {
    workspaceId: string;
    kind: string;
    text: string;
    tags?: string[];
    pinned?: boolean;
  }): StoredMemory {
    const text = input.text.trim().slice(0, 2000);
    const existing = this.db
      .query(
        'SELECT * FROM memories WHERE workspace_id = ? AND lower(text) = lower(?) LIMIT 1'
      )
      .get(input.workspaceId, text) as any;

    if (existing) {
      this.db
        .query('UPDATE memories SET hits = hits + 1, updated_at = ? WHERE id = ?')
        .run(Date.now(), existing.id);
      return {
        id: existing.id,
        workspaceId: existing.workspace_id,
        kind: existing.kind,
        text: existing.text,
        tags: parseJson(existing.tags_json, [] as string[]),
        pinned: Boolean(existing.pinned),
        hits: existing.hits + 1,
        createdAt: existing.created_at,
        updatedAt: Date.now(),
      };
    }

    const record: StoredMemory = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      kind: input.kind,
      text,
      tags: (input.tags ?? []).slice(0, 10),
      pinned: input.pinned ?? false,
      hits: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.db
      .query(
        `INSERT INTO memories (id, workspace_id, kind, text, tags_json, pinned, hits, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.workspaceId,
        record.kind,
        record.text,
        JSON.stringify(record.tags),
        record.pinned ? 1 : 0,
        record.hits,
        record.createdAt,
        record.updatedAt
      );
    return record;
  }

  listMemories(workspaceId: string, limit = 12): StoredMemory[] {
    const rows = this.db
      .query('SELECT * FROM memories WHERE workspace_id = ? ORDER BY pinned DESC, updated_at DESC LIMIT ?')
      .all(workspaceId, limit) as any[];
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      kind: row.kind,
      text: row.text,
      tags: parseJson(row.tags_json, [] as string[]),
      pinned: Boolean(row.pinned),
      hits: row.hits,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  searchMemories(workspaceId: string, query: string, limit = 5): StoredMemory[] {
    const like = `%${query.toLowerCase().slice(0, 200)}%`;
    const rows = this.db
      .query(
        'SELECT * FROM memories WHERE workspace_id = ? AND lower(text) LIKE ? ORDER BY pinned DESC, updated_at DESC LIMIT ?'
      )
      .all(workspaceId, like, limit) as any[];
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      kind: row.kind,
      text: row.text,
      tags: parseJson(row.tags_json, [] as string[]),
      pinned: Boolean(row.pinned),
      hits: row.hits,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /* ----------------------------- preferences ---------------------------- */

  getPreference<T>(key: string, fallback: T): T {
    const row = this.db.query('SELECT value_json FROM local_preferences WHERE key = ?').get(key) as
      | { value_json: string }
      | null;
    return row ? parseJson(row.value_json, fallback) : fallback;
  }

  setPreference(key: string, value: unknown): void {
    this.db
      .query(
        `INSERT INTO local_preferences (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(key, JSON.stringify(value));
  }

  /* ---------------------------- agent sessions -------------------------- */

  createAgentSession(input: {
    workspaceId: string;
    conversationId: string;
    agentId: string;
    workingDir: string;
  }): AgentSessionRecord {
    const record: AgentSessionRecord = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      agentId: input.agentId,
      workingDir: input.workingDir,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.db
      .query(
        `INSERT INTO agent_sessions
         (id, workspace_id, conversation_id, agent_id, working_dir, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.workspaceId,
        record.conversationId,
        record.agentId,
        record.workingDir,
        record.status,
        record.createdAt,
        record.updatedAt
      );
    return record;
  }

  updateAgentSession(
    id: string,
    patch: { externalSessionId?: string; status?: AgentSessionRecord['status'] }
  ): void {
    const sets: string[] = ['updated_at = ?'];
    const values: Array<string | number> = [Date.now()];
    if (patch.externalSessionId !== undefined) {
      sets.push('external_session_id = ?');
      values.push(patch.externalSessionId);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      values.push(patch.status);
    }
    values.push(id);
    this.db.query(`UPDATE agent_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  getAgentSession(id: string): AgentSessionRecord | undefined {
    const row = this.db.query('SELECT * FROM agent_sessions WHERE id = ?').get(id) as AgentSessionRow | null;
    return row ? this.toAgentSession(row) : undefined;
  }

  /** Latest session for a conversation/agent, used to resume external sessions. */
  latestAgentSession(conversationId: string, agentId: string): AgentSessionRecord | undefined {
    const row = this.db
      .query(
        'SELECT * FROM agent_sessions WHERE conversation_id = ? AND agent_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1'
      )
      .get(conversationId, agentId) as AgentSessionRow | null;
    return row ? this.toAgentSession(row) : undefined;
  }

  listAgentSessions(workspaceId?: string, limit = 100): AgentSessionRecord[] {
    const rows = workspaceId
      ? (this.db
          .query('SELECT * FROM agent_sessions WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?')
          .all(workspaceId, limit) as AgentSessionRow[])
      : (this.db
          .query('SELECT * FROM agent_sessions ORDER BY updated_at DESC LIMIT ?')
          .all(limit) as AgentSessionRow[]);
    return rows.map((row) => this.toAgentSession(row));
  }

  private toAgentSession(row: AgentSessionRow): AgentSessionRecord {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      conversationId: row.conversation_id,
      agentId: row.agent_id,
      workingDir: row.working_dir,
      ...(row.external_session_id ? { externalSessionId: row.external_session_id } : {}),
      status: row.status as AgentSessionRecord['status'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /* ------------------------ connected repositories ---------------------- */

  replaceConnectedRepositories(
    repositories: Array<{ fullName: string; private: boolean; defaultBranch: string }>
  ): void {
    this.transaction(() => {
      this.db.query('DELETE FROM connected_repositories').run();
      const now = Date.now();
      for (const repo of repositories) {
        this.db
          .query(
            'INSERT INTO connected_repositories (id, full_name, private, default_branch, updated_at) VALUES (?, ?, ?, ?, ?)'
          )
          .run(randomUUID(), repo.fullName, repo.private ? 1 : 0, repo.defaultBranch, now);
      }
    });
  }

  listConnectedRepositories(): Array<{ fullName: string; private: boolean; defaultBranch: string }> {
    const rows = this.db.query('SELECT * FROM connected_repositories ORDER BY full_name').all() as any[];
    return rows.map((row) => ({
      fullName: row.full_name,
      private: Boolean(row.private),
      defaultBranch: row.default_branch,
    }));
  }
}
