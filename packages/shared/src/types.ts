// Domain types shared by the runtime, CLI, desktop and API client.
// These are intentionally provider- and UI-agnostic.

export type ProviderKind =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'ollama'
  | 'openai-compatible';

export type ModelRole = 'main' | 'fast' | 'vision' | 'embedding';

export type AutonomyPreset = 'readonly' | 'strict' | 'balanced' | 'trusted' | 'full-access';

export type ApprovalCategory = 'read' | 'workspace_write' | 'high_impact' | 'external';

export type TaskStatus =
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'unverified'
  | 'failed'
  | 'cancelled';

export interface ModelRef {
  providerId: string;
  model: string;
}

export type ModelRoles = Partial<Record<ModelRole, ModelRef>>;

export interface ProviderSummary {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string;
  /** Whether a credential is present in the OS keyring. Never the value. */
  hasCredential: boolean;
  /** Whether this provider may be used for cloud requests. */
  cloud: boolean;
  enabled: boolean;
  models: string[];
  createdAt: number;
}

// Wire shapes for Workspace / GitInfo / ApprovalView are defined once in
// protocol.ts and re-exported from the package root.

export interface ChatMessageRecord {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: number;
  toolCalls?: Array<{ id: string; name: string; args: unknown }>;
}

export interface ConversationRecord {
  id: string;
  workspaceId: string;
  title: string;
  /** Coding agent this conversation was last used with. */
  agentId: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskRecord {
  id: string;
  conversationId: string;
  workspaceId: string;
  goal: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  summary?: string;
  error?: string;
  changedFiles: string[];
  verification?: { required: boolean; verified: boolean; reason: string };
}

export interface TaskEventRecord {
  id: number;
  taskId: string;
  at: number;
  kind: string;
  payload: unknown;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  args: unknown;
}

export type AgentKind = 'native' | 'external';

export type AgentCapability =
  | 'streaming'
  | 'interactive'
  | 'session_resume'
  | 'structured_events'
  | 'permissions'
  | 'file_operations'
  | 'cancellation';

export type AgentStatus = 'ready' | 'unavailable' | 'unauthenticated' | 'error';

export interface SessionUser {
  id: string;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface AuthState {
  authenticated: boolean;
  user?: SessionUser;
  /** Whether this session was restored from cache while the API was down. */
  offline?: boolean;
}
