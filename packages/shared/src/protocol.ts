// Versioned JSON-RPC protocol between the Tauri shell / CLI and the Eva runtime.
//
// Transport: one JSON object per line (NDJSON) over the runtime's stdin/stdout.
// stdout carries protocol frames only; diagnostics go to stderr.
//
// Both directions are schema-validated. Method params are validated before a
// handler runs; events are validated by the client.

import { z } from 'zod';
import type {
  ApprovalCategory,
  AuthState,
  AutonomyPreset,
  ModelRef,
  ModelRole,
  ProviderKind,
  TaskStatus,
} from './types.js';

export const PROTOCOL_VERSION = 1 as const;
export const MAX_FRAME_BYTES = 1024 * 1024;

const idSchema = z.union([z.string().min(1).max(120), z.number().int()]);
const roleSchema = z.enum(['main', 'fast', 'vision', 'embedding']);
const providerKindSchema = z.enum([
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'ollama',
  'openai-compatible',
]);
const autonomySchema = z.enum(['readonly', 'strict', 'balanced', 'trusted', 'full-access']);

export const gitInfoSchema = z.object({
  isRepository: z.boolean(),
  branch: z.string().optional(),
  remoteUrl: z.string().optional(),
  hasUncommittedChanges: z.boolean().optional(),
  ahead: z.number().int().optional(),
  behind: z.number().int().optional(),
});

export const workspaceProjectInfoSchema = z.object({
  languages: z.array(z.string()),
  packageManagers: z.array(z.string()),
  testCommands: z.array(z.string()),
  buildCommands: z.array(z.string()),
  instructionFiles: z.array(z.string()),
  entryPoints: z.array(z.string()),
  projectTypes: z.array(z.string()),
});

export const workspaceWorktreeSchema = z.object({
  /** Project workspace this thread was branched from. */
  parentId: z.string(),
  parentRoot: z.string(),
  branch: z.string(),
  baseRef: z.string(),
});

export const workspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  root: z.string(),
  createdAt: z.number(),
  lastOpenedAt: z.number(),
  git: gitInfoSchema,
  project: workspaceProjectInfoSchema,
  /** Present when this workspace is an isolated parallel thread. */
  worktree: workspaceWorktreeSchema.optional(),
});

export type Workspace = z.infer<typeof workspaceSchema>;
export type GitInfo = z.infer<typeof gitInfoSchema>;
export type WorkspaceProjectInfo = z.infer<typeof workspaceProjectInfoSchema>;
export type WorkspaceWorktree = z.infer<typeof workspaceWorktreeSchema>;

export const approvalViewSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  category: z.enum(['read', 'workspace_write', 'high_impact', 'external']),
  tool: z.string(),
  title: z.string(),
  reason: z.string(),
  preview: z.string(),
  paths: z.array(z.string()),
  workspaceId: z.string(),
  fingerprint: z.string(),
  expiresAt: z.number(),
});

export const taskStatusSchema = z.enum([
  'running',
  'waiting_approval',
  'completed',
  'unverified',
  'failed',
  'cancelled',
]);

export const taskSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  workspaceId: z.string(),
  goal: z.string(),
  status: taskStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  completedAt: z.number().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  changedFiles: z.array(z.string()),
  verification: z
    .object({ required: z.boolean(), verified: z.boolean(), reason: z.string() })
    .optional(),
});

export const agentCapabilitySchema = z.enum([
  'streaming',
  'interactive',
  'session_resume',
  'structured_events',
  'permissions',
  'file_operations',
  'cancellation',
]);

export const agentInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  kind: z.enum(['native', 'external']),
  installed: z.boolean(),
  status: z.enum(['ready', 'unavailable', 'unauthenticated', 'error']),
  capabilities: z.array(agentCapabilitySchema),
  executable: z.string().optional(),
  version: z.string().optional(),
  authenticated: z.boolean().nullable().optional(),
  error: z.string().optional(),
  configHint: z.string().optional(),
  session: z.object({ active: z.number().int().min(0), lastUsedAt: z.number().optional() }).optional(),
});

export const agentSessionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  conversationId: z.string(),
  agentId: z.string(),
  workingDir: z.string(),
  externalSessionId: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const conversationSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  agentId: z.string().default('native'),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const messageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  createdAt: z.number(),
  toolCalls: z
    .array(z.object({ id: z.string(), name: z.string(), args: z.unknown() }))
    .optional(),
});

export const providerSummarySchema = z.object({
  id: z.string(),
  kind: providerKindSchema,
  label: z.string(),
  baseUrl: z.string(),
  hasCredential: z.boolean(),
  cloud: z.boolean(),
  enabled: z.boolean(),
  models: z.array(z.string()),
  createdAt: z.number(),
});

export const authStateSchema = z.object({
  authenticated: z.boolean(),
  user: z
    .object({
      id: z.string(),
      login: z.string(),
      name: z.string().optional(),
      avatarUrl: z.string().optional(),
    })
    .optional(),
  offline: z.boolean().optional(),
});

/* ------------------------------------------------------------------ */
/* Client → runtime methods                                            */
/* ------------------------------------------------------------------ */

const empty = z.object({}).strict();

export const paramsSchemas = {
  'runtime.hello': empty,
  'runtime.health': empty,
  'voice.status': empty,
  'voice.configure': z.object({ config: z.record(z.unknown()) }).strict(),
  'voice.toggle': empty,
  'voice.cancel': empty,
  'voice.stopSpeaking': empty,
  'voice.setupLocal': empty,
  'voice.test': empty,
  'mcp.list': empty,
  'mcp.save': z.object({ config: z.record(z.unknown()) }).strict(),
  'mcp.remove': z.object({ id: z.string() }).strict(),
  'mcp.connect': z.object({ id: z.string() }).strict(),
  'terminal.open': z.object({ workspaceId: z.string(), cols: z.number().int().min(10).max(400).optional(), rows: z.number().int().min(2).max(200).optional() }).strict(),
  'terminal.write': z.object({ sessionId: z.string(), data: z.string().max(100_000) }).strict(),
  'terminal.resize': z.object({ sessionId: z.string(), cols: z.number().int().min(10).max(400), rows: z.number().int().min(2).max(200) }).strict(),
  'terminal.close': z.object({ sessionId: z.string() }).strict(),
  'browser.snapshot': z.object({ workspaceId: z.string(), screenshot: z.boolean().optional() }).strict(),
  'browser.action': z.object({ workspaceId: z.string(), action: z.string(), args: z.record(z.unknown()).default({}) }).strict(),

  'workspace.add': z.object({ path: z.string().min(1), name: z.string().min(1).optional() }).strict(),
  'workspace.quickChat': empty,
  'workspace.list': empty,
  'workspace.inspect': z.object({ workspaceId: z.string() }).strict(),
  'workspace.remove': z.object({ workspaceId: z.string() }).strict(),
  'workspace.select': z.object({ workspaceId: z.string() }).strict(),

  'worktree.create': z
    .object({
      workspaceId: z.string(),
      name: z.string().min(1).max(60).optional(),
      baseRef: z.string().min(1).max(200).optional(),
    })
    .strict(),
  'worktree.list': z.object({ workspaceId: z.string().optional() }).strict(),
  'worktree.remove': z
    .object({ workspaceId: z.string(), deleteBranch: z.boolean().optional() })
    .strict(),

  'provider.upsert': z
    .object({
      id: z.string().optional(),
      kind: providerKindSchema,
      label: z.string().min(1).max(60),
      baseUrl: z.string().url().optional(),
      apiKey: z.string().min(1).optional(),
      models: z.array(z.string()).max(200).optional(),
      cloud: z.boolean().optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  'provider.list': empty,
  'provider.remove': z.object({ providerId: z.string() }).strict(),
  'provider.test': z
    .object({ providerId: z.string(), model: z.string().optional() })
    .strict(),
  'provider.models': z.object({ providerId: z.string() }).strict(),
  'provider.setRoles': z
    .object({
      roles: z.record(
        roleSchema,
        z.object({ providerId: z.string(), model: z.string().min(1) }).strict()
      ),
    })
    .strict(),

  'chat.send': z
    .object({
      workspaceId: z.string(),
      conversationId: z.string().optional(),
      content: z.string().min(1).max(200_000),
      autonomy: autonomySchema.optional(),
      model: z.string().min(1).optional(),
      providerId: z.string().optional(),
      agentId: z.string().min(1).max(120).optional(),
    })
    .strict(),
  'chat.cancel': z.object({ taskId: z.string() }).strict(),

  'task.list': z
    .object({ workspaceId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() })
    .strict(),
  'task.get': z.object({ taskId: z.string() }).strict(),

  'approval.list': empty,
  'approval.respond': z
    .object({ approvalId: z.string(), granted: z.boolean(), reason: z.string().max(500).optional() })
    .strict(),

  'conversation.activate': z.object({ workspaceId: z.string(), conversationId: z.string().nullable() }).strict(),
  'conversation.resume': z.object({ workspaceId: z.string() }).strict(),
  'conversation.list': z
    .object({ workspaceId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() })
    .strict(),

  'agent.list': empty,
  'agent.refresh': empty,
  'agent.configure': z.object({ agentId: z.string().min(1).max(120), executable: z.string().max(4096).nullable() }).strict(),
  'agent.sessions': z.object({ workspaceId: z.string().optional() }).strict(),
  'agent.pty.open': z
    .object({
      workspaceId: z.string(),
      agentId: z.string().min(1).max(120),
      conversationId: z.string().optional(),
      cols: z.number().int().min(10).max(400).optional(),
      rows: z.number().int().min(2).max(200).optional(),
    })
    .strict(),
  'agent.pty.write': z.object({ sessionId: z.string(), data: z.string().max(100_000) }).strict(),
  'agent.pty.resize': z
    .object({
      sessionId: z.string(),
      cols: z.number().int().min(10).max(400),
      rows: z.number().int().min(2).max(200),
    })
    .strict(),
  'agent.pty.close': z.object({ sessionId: z.string() }).strict(),
  'conversation.messages': z
    .object({ conversationId: z.string(), limit: z.number().int().min(1).max(1000).optional() })
    .strict(),
  'conversation.setAgent': z
    .object({ conversationId: z.string(), agentId: z.string().min(1).max(120) })
    .strict(),
  'conversation.delete': z.object({ conversationId: z.string() }).strict(),

  'auth.begin': empty,
  'auth.complete': z.object({ url: z.string().min(1) }).strict(),
  'auth.status': empty,
  'auth.logout': empty,

  'github.install': empty,
  'github.repositories': z.object({ workspaceId: z.string().optional() }).strict(),
  'github.createPr': z
    .object({
      workspaceId: z.string(),
      title: z.string().min(1).max(256),
      body: z.string().max(60_000).optional(),
      base: z.string().min(1),
      head: z.string().min(1),
      draft: z.boolean().optional(),
      owner: z.string().max(100).optional(),
      repo: z.string().max(200).optional(),
    })
    .strict(),
  'github.prStatus': z
    .object({ workspaceId: z.string(), number: z.number().int().positive() })
    .strict(),
  'github.listPullRequests': z
    .object({
      workspaceId: z.string(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      state: z.enum(['open', 'closed', 'all']).optional(),
    })
    .strict(),
  'github.getPullRequest': z
    .object({
      workspaceId: z.string(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      number: z.number().int().positive(),
    })
    .strict(),
  'github.listPullRequestFiles': z
    .object({
      workspaceId: z.string(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      number: z.number().int().positive(),
    })
    .strict(),

  'settings.get': empty,
  'settings.set': z.object({ patch: z.record(z.string(), z.unknown()) }).strict(),

  'file.restore': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      content: z.string().nullable(),
      expectedContent: z.string().nullable(),
    })
    .strict(),

  'file.list': z
    .object({
      workspaceId: z.string(),
      path: z.string().optional(),
    })
    .strict(),
  'file.read': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
    })
    .strict(),
  'file.write': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      content: z.string().max(2_000_000),
    })
    .strict(),
  'file.create': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      type: z.enum(['file', 'dir']),
    })
    .strict(),
  'file.rename': z
    .object({
      workspaceId: z.string(),
      from: z.string().min(1),
      to: z.string().min(1),
    })
    .strict(),
  'file.delete': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      recursive: z.boolean().optional(),
    })
    .strict(),
  'file.find': z
    .object({
      workspaceId: z.string(),
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'file.media': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
    })
    .strict(),

  'git.status': z.object({ workspaceId: z.string() }).strict(),
  'git.diff': z
    .object({
      workspaceId: z.string(),
      path: z.string().optional(),
      staged: z.boolean().optional(),
    })
    .strict(),
  'git.log': z.object({ workspaceId: z.string(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  'git.branches': z.object({ workspaceId: z.string() }).strict(),
  'git.stage': z.object({ workspaceId: z.string(), paths: z.array(z.string().min(1)).min(1) }).strict(),
  'git.unstage': z.object({ workspaceId: z.string(), paths: z.array(z.string().min(1)).min(1) }).strict(),
  'git.stageAll': z.object({ workspaceId: z.string() }).strict(),
  'git.unstageAll': z.object({ workspaceId: z.string() }).strict(),
  'git.stageHunk': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      patch: z.string().min(1).max(1_000_000),
    })
    .strict(),
  'git.unstageHunk': z
    .object({
      workspaceId: z.string(),
      path: z.string().min(1),
      patch: z.string().min(1).max(1_000_000),
    })
    .strict(),
  'git.commit': z.object({ workspaceId: z.string(), message: z.string().min(1), all: z.boolean().optional() }).strict(),
  'git.checkout': z.object({ workspaceId: z.string(), branch: z.string().min(1) }).strict(),
} as const;

export type ClientMethod = keyof typeof paramsSchemas;
export type ParamsOf<M extends ClientMethod> = z.infer<(typeof paramsSchemas)[M]>;

export const clientMethods = Object.keys(paramsSchemas) as ClientMethod[];

export const requestSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    id: idSchema,
    method: z.string().min(1).max(120),
    params: z.unknown().optional(),
  })
  .strict();

export const responseSchema = z.union([
  z
    .object({
      v: z.literal(PROTOCOL_VERSION),
      id: idSchema,
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      v: z.literal(PROTOCOL_VERSION),
      id: idSchema,
      error: z
        .object({
          code: z.string(),
          message: z.string(),
          data: z.unknown().optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type RequestFrame = z.infer<typeof requestSchema>;
export type ResponseFrame = z.infer<typeof responseSchema>;

/* ------------------------------------------------------------------ */
/* Runtime → client events                                             */
/* ------------------------------------------------------------------ */

// The schema is the single source of truth for event payloads.
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('terminal.output'), sessionId: z.string(), workspaceId: z.string(), data: z.string(), sequence: z.number() }),
  z.object({ type: z.literal('terminal.exit'), sessionId: z.string(), code: z.number() }),
  z.object({
    type: z.literal('agent.pty.output'),
    sessionId: z.string(),
    workspaceId: z.string(),
    agentId: z.string(),
    data: z.string(),
    sequence: z.number(),
  }),
  z.object({
    type: z.literal('agent.pty.exit'),
    sessionId: z.string(),
    workspaceId: z.string(),
    agentId: z.string(),
    code: z.number(),
  }),
  z.object({ type: z.literal('runtime.ready'), version: z.string(), protocolVersion: z.number() }),
  z.object({ type: z.literal('runtime.error'), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('workspace.updated'), workspace: workspaceSchema }),
  z.object({
    type: z.literal('task.started'),
    taskId: z.string(),
    conversationId: z.string(),
    workspaceId: z.string(),
    goal: z.string(),
  }),
  z.object({ type: z.literal('task.progress'), taskId: z.string(), message: z.string() }),
  z.object({
    type: z.literal('assistant.delta'),
    taskId: z.string(),
    conversationId: z.string(),
    text: z.string(),
  }),
  z.object({
    type: z.literal('assistant.message'),
    taskId: z.string(),
    conversationId: z.string(),
    messageId: z.string(),
    content: z.string(),
  }),
  z.object({
    type: z.literal('model.selected'),
    taskId: z.string(),
    role: roleSchema,
    providerId: z.string(),
    model: z.string(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('tool.started'),
    taskId: z.string(),
    callId: z.string(),
    name: z.string(),
    category: z.enum(['read', 'workspace_write', 'high_impact', 'external']),
    args: z.unknown(),
  }),
  z.object({
    type: z.literal('tool.output'),
    taskId: z.string(),
    callId: z.string(),
    stream: z.enum(['stdout', 'stderr']),
    chunk: z.string(),
  }),
  z.object({
    type: z.literal('tool.completed'),
    taskId: z.string(),
    callId: z.string(),
    name: z.string(),
    ok: z.boolean(),
    preview: z.string(),
    durationMs: z.number(),
  }),
  z.object({
    type: z.literal('tool.failed'),
    taskId: z.string(),
    callId: z.string(),
    name: z.string(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({
    type: z.literal('approval.required'),
    taskId: z.string(),
    approval: approvalViewSchema,
  }),
  z.object({
    type: z.literal('approval.resolved'),
    taskId: z.string(),
    approvalId: z.string(),
    granted: z.boolean(),
  }),
  z.object({
    type: z.literal('task.completed'),
    taskId: z.string(),
    summary: z.string(),
    verification: z
      .object({ required: z.boolean(), verified: z.boolean(), reason: z.string() })
      .optional(),
  }),
  z.object({
    type: z.literal('task.failed'),
    taskId: z.string(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({ type: z.literal('task.cancelled'), taskId: z.string() }),
  z.object({
    type: z.literal('file.changed'),
    taskId: z.string(),
    path: z.string(),
    operation: z.enum(['create', 'update', 'delete']),
    before: z.string().nullable(),
    after: z.string().nullable(),
    diff: z.string(),
  }),
  z.object({ type: z.literal('auth.state'), state: authStateSchema }),
  z.object({ type: z.literal('github.connected'), installationId: z.string() }),
  z.object({ type: z.literal('voice.state'), state: z.string(), message: z.string().optional() }),
  z.object({ type: z.literal('voice.transcript'), workspaceId: z.string(), conversationId: z.string().optional(), text: z.string(), sent: z.boolean() }),
]);

export type ApprovalView = z.infer<typeof approvalViewSchema>;
export type AgentInfo = z.infer<typeof agentInfoSchema>;
export type AgentSessionRecord = z.infer<typeof agentSessionSchema>;
export type EvaEvent = z.infer<typeof eventSchema>;
export type ModelSelectedEvent = Extract<EvaEvent, { type: 'model.selected' }>;

export const notificationSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    event: eventSchema,
  })
  .strict();

export type NotificationFrame = z.infer<typeof notificationSchema>;

export function parseRequest(input: unknown):
  | { ok: true; value: RequestFrame }
  | { ok: false; id: string | number | null; message: string } {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    const rawId = (input as { id?: unknown } | null)?.id;
    const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
    return { ok: false, id, message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true, value: parsed.data };
}

export function parseParams<M extends ClientMethod>(
  method: M,
  params: unknown
): { ok: true; value: ParamsOf<M> } | { ok: false; message: string } {
  const schema = paramsSchemas[method];
  if (!schema) return { ok: false, message: `Unknown method: ${method}` };
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'params'}: ${issue.message}`)
        .join('; '),
    };
  }
  return { ok: true, value: parsed.data as ParamsOf<M> };
}

export type { ApprovalCategory, AuthState, AutonomyPreset, ModelRef, ModelRole, ProviderKind, TaskStatus };
export type { AgentCapability, AgentKind, AgentStatus } from './types.js';
