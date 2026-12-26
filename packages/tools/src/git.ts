// Local git operations. Uses the user's own git installation, credential
// helper and SSH agent. Eva never writes credentials to disk.

import { z } from 'zod';
import { assessCommand } from '@eva/permissions';
import { fail, ok, type ToolContext, type ToolDefinition, type ToolResult } from './types.js';

async function git(
  context: ToolContext,
  args: string[],
  options: { timeoutMs?: number; cwd?: string } = {}
) {
  return context.executor.exec(['git', ...args], {
    cwd: options.cwd ?? '.',
    timeoutMs: options.timeoutMs ?? 60_000,
    signal: context.signal,
  });
}

function gitFailure(prefix: string, result: { stderr: string; stdout: string; code: number | null }): ToolResult {
  const detail = (result.stderr || result.stdout).trim().split('\n').slice(0, 8).join('\n');
  return fail('tool_failed', `${prefix} (git exit ${result.code ?? 'none'})`, detail || undefined);
}

async function currentBranch(context: ToolContext): Promise<string> {
  const result = await git(context, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Unable to read the current branch');
  return result.stdout.trim();
}

/** Read a remote URL, or null when the remote does not exist. */
export async function remoteUrl(context: ToolContext, name: string): Promise<string | null> {
  const result = await git(context, ['remote', 'get-url', name]);
  if (result.code !== 0) return null;
  return result.stdout.trim() || null;
}

/**
 * Add or repoint a remote and verify the stored URL. Shared by the remote tool
 * and repository creation so a created repository is wired up the same way.
 */
export async function ensureRemote(
  context: ToolContext,
  name: string,
  url: string
): Promise<ToolResult> {
  const existing = await remoteUrl(context, name);
  if (existing === url) {
    return ok(`Remote ${name} already points at ${url}`, { name, url, changed: false });
  }

  const result = existing
    ? await git(context, ['remote', 'set-url', name, url])
    : await git(context, ['remote', 'add', name, url]);
  if (result.code !== 0) {
    return gitFailure(existing ? `Could not update remote ${name}` : `Could not add remote ${name}`, result);
  }

  const stored = await remoteUrl(context, name);
  if (stored !== url) {
    return fail('verification_failed', `Remote ${name} does not point at ${url} after the update`, stored ?? undefined);
  }
  return ok(
    `${existing ? 'Updated' : 'Added'} remote ${name} → ${url}`,
    { name, url, changed: true },
    url
  );
}

async function assertCleanOrExplain(context: ToolContext, action: string): Promise<ToolResult | null> {
  const status = await git(context, ['status', '--porcelain']);
  if (status.code !== 0) return gitFailure('Unable to read git status', status);
  const dirty = status.stdout.trim();
  if (!dirty) return null;
  const files = dirty.split('\n').slice(0, 20).join('\n');
  return fail(
    'conflict',
    `Refusing to ${action}: the workspace has uncommitted changes`,
    `Commit or stash these files first, then retry:\n${files}`
  );
}

export const gitStatusTool: ToolDefinition<{ short: boolean }> = {
  name: 'git_status',
  description: 'Show branch, ahead/behind and changed files.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: { short: { type: 'boolean', description: 'Porcelain format (default true)' } },
    required: [],
  },
  schema: z.object({ short: z.boolean().default(true) }),
  execute: async (args, context) => {
    const result = await git(
      context,
      args.short ? ['status', '--short', '--branch'] : ['status', '--branch']
    );
    if (result.code !== 0) return gitFailure('git status failed', result);
    return ok('Git status', { status: result.stdout.trim() }, result.stdout.trim());
  },
};

export const gitDiffTool: ToolDefinition<{
  staged: boolean;
  base?: string;
  file?: string;
}> = {
  name: 'git_diff',
  description: 'Show unstaged, staged or branch-comparison diffs.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: {
      staged: { type: 'boolean', description: 'Diff the index (default false)' },
      base: { type: 'string', description: 'Compare against a ref, e.g. origin/main' },
      file: { type: 'string', description: 'Limit to one relative file' },
    },
    required: [],
  },
  schema: z.object({
    staged: z.boolean().default(false),
    base: z.string().max(300).optional(),
    file: z.string().max(1000).optional(),
  }),
  execute: async (args, context) => {
    const argv = ['diff'];
    if (args.staged) argv.push('--cached');
    if (args.base) argv.push(args.base);
    if (args.file) {
      const checked = await context.executor.resolve(args.file);
      if (!checked.ok) return fail(checked.code, checked.reason);
      argv.push('--', checked.relativePath);
    }
    const result = await git(context, argv);
    if (result.code !== 0) return gitFailure('git diff failed', result);
    const diff = result.stdout;
    return ok(`${diff.split('\n').length} diff lines`, { diff }, diff.slice(0, 20_000));
  },
};

export const gitLogTool: ToolDefinition<{ limit: number }> = {
  name: 'git_log',
  description: 'Show recent commits.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: { limit: { type: 'number', description: 'Number of commits (default 15)' } },
    required: [],
  },
  schema: z.object({ limit: z.number().int().min(1).max(100).default(15) }),
  execute: async (args, context) => {
    const result = await git(context, ['log', `-n${args.limit}`, '--pretty=format:%h %ad %an: %s', '--date=short']);
    if (result.code !== 0) return gitFailure('git log failed', result);
    return ok('Recent commits', { log: result.stdout }, result.stdout);
  },
};

export const gitListBranchesTool: ToolDefinition<Record<string, never>> = {
  name: 'git_list_branches',
  description: 'List local branches and mark the current one.',
  category: 'read',
  parameters: { type: 'object', properties: {}, required: [] },
  schema: z.object({}),
  execute: async (_args, context) => {
    const result = await git(context, ['branch', '--format=%(refname:short)']);
    if (result.code !== 0) return gitFailure('git branch failed', result);
    const branch = await currentBranch(context).catch(() => '');
    return ok('Branches', { branches: result.stdout.split('\n').filter(Boolean), current: branch });
  },
};

export const gitInitTool: ToolDefinition<{ initialBranch: string }> = {
  name: 'git_init',
  description:
    'Initialise a git repository in the workspace if it is not one already, and report the branch.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      initialBranch: { type: 'string', description: 'Name for the first branch (default main)' },
    },
    required: [],
  },
  schema: z.object({
    initialBranch: z.string().min(1).max(200).regex(/^[\w./-]+$/, 'Invalid branch name').default('main'),
  }),
  execute: async (args, context) => {
    const inside = await git(context, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code === 0 && inside.stdout.trim() === 'true') {
      // `branch --show-current` also reports the branch of an unborn repository.
      const current = await git(context, ['branch', '--show-current']);
      const branch = current.code === 0 ? current.stdout.trim() : '';
      return ok('The workspace is already a git repository', { created: false, branch });
    }

    const init = await git(context, ['init', '-b', args.initialBranch]);
    if (init.code !== 0) return gitFailure('git init failed', init);

    const verify = await git(context, ['rev-parse', '--is-inside-work-tree']);
    if (verify.code !== 0 || verify.stdout.trim() !== 'true') {
      return gitFailure('git init did not create a usable repository', init);
    }
    return ok(
      `Initialised a repository on ${args.initialBranch}`,
      { created: true, branch: args.initialBranch },
      init.stdout.trim()
    );
  },
  assess: () => ({
    title: 'Initialise git repository',
    preview: 'git init',
    reason: 'Creates a local git repository in the workspace',
  }),
};

export const gitRemoteSetTool: ToolDefinition<{ name: string; url: string }> = {
  name: 'git_remote_set',
  description:
    'Add or update a git remote (for example origin) and verify the stored URL, without pushing.',
  category: 'external',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Remote name (default origin)' },
      url: { type: 'string', description: 'Remote URL, e.g. git@github.com:owner/repo.git' },
    },
    required: ['url'],
  },
  schema: z.object({
    name: z.string().min(1).max(100).default('origin'),
    url: z
      .string()
      .min(1)
      .max(500)
      .refine((value) => !/\s/.test(value), 'Remote URLs cannot contain whitespace'),
  }),
  execute: async (args, context) => ensureRemote(context, args.name, args.url),
  assess: (args) => ({
    title: 'Set git remote',
    preview: `${args.name} → ${args.url}`,
    category: 'external',
    reason: 'Changes where commits are pushed',
  }),
};

export const gitCreateBranchTool: ToolDefinition<{ name: string; base?: string; checkout: boolean }> = {
  name: 'git_create_branch',
  description: 'Create a branch, by default switching to it.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'New branch name' },
      base: { type: 'string', description: 'Start point (default current HEAD)' },
      checkout: { type: 'boolean', description: 'Switch to the branch (default true)' },
    },
    required: ['name'],
  },
  schema: z.object({
    name: z.string().min(1).max(200).regex(/^[\w./-]+$/, 'Invalid branch name'),
    base: z.string().max(300).optional(),
    checkout: z.boolean().default(true),
  }),
  execute: async (args, context) => {
    const argv = args.checkout ? ['switch', '-c', args.name] : ['branch', args.name];
    if (args.base) argv.push(args.base);
    const result = await git(context, argv);
    if (result.code !== 0) return gitFailure('git branch creation failed', result);
    return ok(`Created branch ${args.name}`, { name: args.name, base: args.base ?? 'HEAD' });
  },
  assess: (args) => ({
    title: 'Create branch',
    preview: args.name,
    reason: 'Creates a local branch in the workspace',
  }),
};

export const gitCheckoutTool: ToolDefinition<{ branch: string; allowDirtyChanges: boolean }> = {
  name: 'git_checkout',
  description:
    'Switch branches. Refuses while the workspace is dirty unless allowDirtyChanges is set.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      branch: { type: 'string', description: 'Branch to switch to' },
      allowDirtyChanges: {
        type: 'boolean',
        description: 'Proceed with uncommitted changes (may fail or overwrite)',
      },
    },
    required: ['branch'],
  },
  schema: z.object({
    branch: z.string().min(1).max(200),
    allowDirtyChanges: z.boolean().default(false),
  }),
  execute: async (args, context) => {
    if (!args.allowDirtyChanges) {
      const dirty = await assertCleanOrExplain(context, `switch to ${args.branch}`);
      if (dirty) return dirty;
    }
    const result = await git(context, ['switch', args.branch]);
    if (result.code !== 0) return gitFailure('git switch failed', result);
    return ok(`Switched to ${args.branch}`, { branch: args.branch }, result.stderr.trim());
  },
  assess: (args) => ({
    title: 'Switch branch',
    preview: args.branch,
    reason: 'Changes the working tree',
  }),
};

export const gitStageTool: ToolDefinition<{ paths: string[] }> = {
  name: 'git_stage',
  description: 'Stage specific files.',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      paths: { type: 'array', items: { type: 'string' }, description: 'Relative file paths' },
    },
    required: ['paths'],
  },
  schema: z.object({ paths: z.array(z.string().min(1)).min(1).max(200) }),
  execute: async (args, context) => {
    const resolved: string[] = [];
    for (const file of args.paths) {
      const checked = await context.executor.resolve(file);
      if (!checked.ok) return fail(checked.code, checked.reason);
      resolved.push(checked.relativePath);
    }
    const result = await git(context, ['add', '--', ...resolved]);
    if (result.code !== 0) return gitFailure('git add failed', result);
    return ok(`Staged ${resolved.length} file(s)`, { paths: resolved });
  },
};

export const gitCommitTool: ToolDefinition<{ message: string; all: boolean }> = {
  name: 'git_commit',
  description: 'Commit staged changes (set all=true to stage tracked modifications first).',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Commit message' },
      all: { type: 'boolean', description: 'Stage all changes before committing' },
    },
    required: ['message'],
  },
  schema: z.object({
    message: z.string().min(1).max(10_000),
    all: z.boolean().default(false),
  }),
  execute: async (args, context) => {
    const staged = await git(context, ['diff', '--cached', '--name-only']);
    if (staged.code !== 0) return gitFailure('Unable to inspect the index', staged);

    if (!staged.stdout.trim() && !args.all) {
      return fail(
        'validation',
        'Nothing is staged',
        'Stage files with git_stage (or pass all: true) before committing.'
      );
    }

    if (args.all) {
      const add = await git(context, ['add', '-A']);
      if (add.code !== 0) return gitFailure('git add -A failed', add);
    }

    const result = await git(context, ['commit', '-m', args.message]);
    if (result.code !== 0) return gitFailure('git commit failed', result);

    const head = await git(context, ['rev-parse', 'HEAD']);
    const subject = await git(context, ['log', '-1', '--pretty=%s']);
    if (head.code !== 0 || subject.code !== 0) return gitFailure('Commit verification failed', head);

    return ok(
      `Committed ${head.stdout.trim().slice(0, 9)}`,
      { sha: head.stdout.trim(), subject: subject.stdout.trim() },
      result.stdout.trim()
    );
  },
  assess: (args) => ({
    title: 'Commit',
    preview: args.message.split('\n')[0] ?? '',
    reason: 'Creates a commit in the local repository',
  }),
};

export const gitPushTool: ToolDefinition<{
  remote: string;
  branch?: string;
  force: boolean;
  setUpstream: boolean;
}> = {
  name: 'git_push',
  description:
    'Push a branch to a remote and verify the remote ref matches local HEAD. Force-push is never automatic.',
  category: 'external',
  parameters: {
    type: 'object',
    properties: {
      remote: { type: 'string', description: 'Remote name (default origin)' },
      branch: { type: 'string', description: 'Branch (default current)' },
      force: { type: 'boolean', description: 'Force push (requires explicit approval)' },
      setUpstream: { type: 'boolean', description: 'Set upstream tracking (default true)' },
    },
    required: [],
  },
  schema: z.object({
    remote: z.string().min(1).max(100).default('origin'),
    branch: z.string().max(200).optional(),
    force: z.boolean().default(false),
    setUpstream: z.boolean().default(true),
  }),
  assess: (args) => {
    const argv = ['git', 'push', ...(args.force ? ['--force'] : [])];
    const escalation = assessCommand(argv);
    return {
      title: args.force ? 'Force push' : 'Push branch',
      preview: argv.join(' '),
      reason:
        escalation?.reason ?? 'Publishes commits to a remote repository',
      ...(escalation ? { category: escalation.category, destructive: escalation.destructive } : {}),
    };
  },
  execute: async (args, context) => {
    const branch = args.branch ?? (await currentBranch(context));
    const head = await git(context, ['rev-parse', 'HEAD']);
    if (head.code !== 0) return gitFailure('Unable to read HEAD', head);
    const localSha = head.stdout.trim();

    const argv = ['push'];
    if (args.setUpstream) argv.push('-u');
    if (args.force) argv.push('--force');
    argv.push(args.remote, branch);

    const result = await git(context, argv, { timeoutMs: 180_000 });
    if (result.code !== 0) return gitFailure('git push failed', result);

    // Verify the remote actually has this commit; never report success blindly.
    const remoteRef = await git(context, ['ls-remote', args.remote, `refs/heads/${branch}`], {
      timeoutMs: 60_000,
    });
    if (remoteRef.code !== 0) {
      return fail(
        'verification_failed',
        'Push command succeeded but the remote ref could not be verified',
        (remoteRef.stderr || remoteRef.stdout).trim().slice(0, 500) || undefined
      );
    }
    const remoteSha = remoteRef.stdout.trim().split(/\s+/)[0] ?? '';
    if (!remoteSha) {
      return fail('verification_failed', `Remote branch ${branch} was not found after push`);
    }
    if (remoteSha !== localSha) {
      return fail(
        'verification_failed',
        `Remote ${branch} points at ${remoteSha.slice(0, 9)}, local HEAD is ${localSha.slice(0, 9)}`
      );
    }

    return ok(
      `Pushed ${branch} to ${args.remote} and verified ${localSha.slice(0, 9)}`,
      { remote: args.remote, branch, sha: localSha, verified: true },
      result.stderr.trim() || result.stdout.trim()
    );
  },
};

export const gitWorktreeCreateTool: ToolDefinition<{ path: string; branch: string; base?: string }> = {
  name: 'git_worktree_create',
  description:
    'Create an isolated git worktree inside the workspace (for risky or parallel work).',
  category: 'workspace_write',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative path for the new worktree' },
      branch: { type: 'string', description: 'New branch name for the worktree' },
      base: { type: 'string', description: 'Base ref (default HEAD)' },
    },
    required: ['path', 'branch'],
  },
  schema: z.object({
    path: z.string().min(1).max(500),
    branch: z.string().min(1).max(200).regex(/^[\w./-]+$/),
    base: z.string().max(300).optional(),
  }),
  execute: async (args, context) => {
    const checked = await context.executor.resolve(args.path);
    if (!checked.ok) return fail(checked.code, checked.reason);

    const argv = ['worktree', 'add', checked.relativePath, '-b', args.branch];
    if (args.base) argv.push(args.base);

    const result = await git(context, argv);
    if (result.code !== 0) return gitFailure('git worktree add failed', result);
    return ok(`Worktree created at ${checked.relativePath}`, {
      path: checked.relativePath,
      branch: args.branch,
    });
  },
};

export function gitTools(): ToolDefinition[] {
  return [
    gitStatusTool,
    gitDiffTool,
    gitLogTool,
    gitListBranchesTool,
    gitInitTool,
    gitRemoteSetTool,
    gitCreateBranchTool,
    gitCheckoutTool,
    gitStageTool,
    gitCommitTool,
    gitPushTool,
    gitWorktreeCreateTool,
  ] as ToolDefinition[];
}
