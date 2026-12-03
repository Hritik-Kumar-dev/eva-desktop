// Local SQLite schema. Migrations are append-only: never edit a shipped entry.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT NOT NULL UNIQUE,
        git_json TEXT NOT NULL,
        project_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL
      );

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_conversations_workspace ON conversations(workspace_id, updated_at DESC);

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        error TEXT,
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        verification_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX idx_tasks_workspace ON tasks(workspace_id, created_at DESC);

      CREATE TABLE task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_task_events_task ON task_events(task_id, id);

      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        category TEXT NOT NULL,
        tool TEXT NOT NULL,
        title TEXT NOT NULL,
        reason TEXT NOT NULL,
        preview TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      CREATE INDEX idx_approvals_task ON approvals(task_id);

      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        base_url TEXT NOT NULL,
        cloud INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        models_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE model_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        roles_json TEXT NOT NULL
      );

      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_memories_workspace ON memories(workspace_id, pinned DESC, updated_at DESC);

      CREATE TABLE local_preferences (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE connected_repositories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        full_name TEXT NOT NULL,
        private INTEGER NOT NULL,
        default_branch TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'workspace_worktree',
    sql: `
      ALTER TABLE workspaces ADD COLUMN worktree_json TEXT;
    `,
  },
  {
    version: 3,
    name: 'conversation_context',
    sql: `CREATE TABLE conversation_context (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      messages_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );`,
  },
  {
    version: 4,
    name: 'agent_sessions',
    sql: `
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        external_session_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_agent_sessions_conversation ON agent_sessions(conversation_id, updated_at DESC);
      CREATE INDEX idx_agent_sessions_workspace ON agent_sessions(workspace_id, updated_at DESC);
    `,
  },
  {
    version: 5,
    name: 'conversation_agent',
    sql: `ALTER TABLE conversations ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'native';`,
  },
  {
    version: 6,
    name: 'conversation_agent_backfill',
    sql: `
      UPDATE conversations
      SET agent_id = (
        SELECT agent_sessions.agent_id
        FROM agent_sessions
        WHERE agent_sessions.conversation_id = conversations.id
        ORDER BY agent_sessions.updated_at DESC, agent_sessions.rowid DESC
        LIMIT 1
      )
      WHERE EXISTS (
        SELECT 1 FROM agent_sessions WHERE agent_sessions.conversation_id = conversations.id
      );
    `,
  },
];
