import type { z } from 'zod';
import type { ApprovalCategory, Workspace } from '@eva/shared';
import type { BoundaryResult } from '@eva/permissions';
import type { JsonSchema, LlmImage, LlmToolSpec } from '@eva/providers';

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  maxOutputBytes?: number;
  /** Explicit, always-approved shell mode. */
  shell?: boolean;
}

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

export interface FileStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
}

/**
 * Execution surface handed to tools. The runtime implements this; tools never
 * touch `node:fs` or `node:child_process` directly, so workspace containment is
 * enforced in one place.
 */
export interface WorkspaceExecutor {
  readonly workspace: Workspace;
  resolve(requested: string): Promise<BoundaryResult>;
  exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(requested: string, maxBytes?: number): Promise<string>;
  writeFile(requested: string, content: string): Promise<{ relativePath: string; bytes: number }>;
  /** Explicit absolute-path access, used by the approval-gated external tool. */
  readAbsoluteFile(requested: string, maxBytes?: number): Promise<string>;
  writeAbsoluteFile(requested: string, content: string): Promise<{ absolutePath: string; bytes: number }>;
  /** Restore or delete a file that was explicitly created outside the workspace. */
  restoreAbsoluteFile(requested: string, content: string | null): Promise<{ absolutePath: string }>;
  remove(requested: string, recursive?: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(requested: string): Promise<{ relativePath: string }>;
  stat(requested: string): Promise<FileStat>;
  readdir(requested: string): Promise<Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>>;
}

export interface GitHubBridge {
  listRepositories(): Promise<Array<{ fullName: string; private: boolean; defaultBranch: string }>>;
  createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    body?: string;
    base: string;
    head: string;
    draft?: boolean;
  }): Promise<{ number: number; url: string; state: string }>;
  getPullRequest(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<{
    number: number;
    url: string;
    state: string;
    mergeable: boolean | null;
    checks: Array<{ name: string; status: string; conclusion: string | null }>;
  }>;
  listPullRequests(input: {
    owner: string;
    repo: string;
    state?: 'open' | 'closed' | 'all';
  }): Promise<
    Array<{
      number: number;
      title: string;
      state: string;
      user: string;
      base: string;
      head: string;
      url: string;
      draft: boolean;
      additions?: number;
      deletions?: number;
      changedFiles?: number;
    }>
  >;
  listPullRequestFiles(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<
    Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }>
  >;
}

export interface ToolContext {
  executor: WorkspaceExecutor;
  signal?: AbortSignal;
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  github?: GitHubBridge;
  /** Resolves the repository owner/name from the workspace remote. */
  repoRef?: { owner: string; repo: string };
}

export interface ToolFailure {
  code: string;
  message: string;
  hint?: string;
}

export interface ToolResult<T = unknown> {
  ok: boolean;
  summary: string;
  data?: T;
  error?: ToolFailure;
  /** Truncated display text for the transcript. */
  preview?: string;
  /** Shown to the model for this turn only; never persisted or sent to the UI. */
  images?: LlmImage[];
}

export interface ToolDescription {
  title: string;
  preview: string;
  paths?: string[];
  reason?: string;
}

export interface ToolDefinition<A = any> {
  name: string;
  description: string;
  category: ApprovalCategory;
  parameters: JsonSchema;
  schema: z.ZodType<A, z.ZodTypeDef, unknown>;
  execute(args: A, context: ToolContext): Promise<ToolResult>;
  /** Optional escalation and human-readable description for approvals. */
  assess?: (args: A, context: ToolContext) => ToolDescription & {
    category?: ApprovalCategory;
    destructive?: boolean;
  };
}

export function toLlmTool(tool: ToolDefinition): LlmToolSpec {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

export function ok<T>(summary: string, data?: T, preview?: string): ToolResult<T> {
  return { ok: true, summary, data, preview };
}

export function fail(code: string, message: string, hint?: string): ToolResult {
  return { ok: false, summary: message, error: { code, message, hint } };
}
