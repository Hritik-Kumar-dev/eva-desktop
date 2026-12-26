// Remote GitHub operations. These go through the Eva API (GitHub App
// installation token); the desktop never holds the App private key.

import { z } from 'zod';
import { ensureRemote, remoteUrl as readRemoteUrl } from './git.js';
import { fail, ok, type ToolDefinition } from './types.js';

export const githubCreateRepositoryTool: ToolDefinition<{
  name: string;
  private: boolean;
  description?: string;
  owner?: string;
  remote: string;
}> = {
  name: 'github_create_repository',
  description:
    'Create a new GitHub repository for the signed-in account with the GitHub CLI, verify it exists, and optionally add it as a git remote.',
  category: 'external',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Repository name, e.g. my-project' },
      private: { type: 'boolean', description: 'Create the repository as private (default true)' },
      description: { type: 'string', description: 'Short repository description' },
      owner: { type: 'string', description: 'Owner account or organisation (default: signed-in user)' },
      remote: {
        type: 'string',
        description: 'Remote name to point at the new repository (default origin, empty string to skip)',
      },
    },
    required: ['name'],
  },
  schema: z.object({
    name: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/, 'Repository names may contain letters, digits, dot, dash and underscore'),
    private: z.boolean().default(true),
    description: z.string().max(350).optional(),
    owner: z.string().min(1).max(100).optional(),
    remote: z.string().max(100).default('origin'),
  }),
  assess: (args) => ({
    title: 'Create GitHub repository',
    preview: `${args.owner ? `${args.owner}/` : ''}${args.name} (${args.private ? 'private' : 'public'})`,
    reason: args.remote
      ? `Creates a repository on GitHub and adds it as the git remote "${args.remote}"`
      : 'Creates a repository on GitHub',
  }),
  execute: async (args, context) => {
    // Checked before anything is created: repointing an existing remote would
    // silently send later pushes to a different repository.
    if (args.remote) {
      const existing = await readRemoteUrl(context, args.remote);
      if (existing) {
        return fail(
          'conflict',
          `Remote ${args.remote} already exists, so no repository was created`,
          'Retry with a different remote name, or with an empty remote to skip adding one. Use git_remote_set only if the user wants to repoint it.'
        );
      }
    }

    const version = await context.executor.exec(['gh', '--version'], { cwd: '.', timeoutMs: 15_000 });
    if (version.code === 127) {
      return fail(
        'provider_unavailable',
        'The GitHub CLI (gh) is not installed',
        'Install it from https://cli.github.com, run `gh auth login`, then retry. You can also create the repository in the browser and call git_remote_set.'
      );
    }
    if (version.code !== 0) {
      return fail('provider_unavailable', 'The GitHub CLI could not be run', (version.stderr || version.stdout).trim().slice(0, 500));
    }

    const auth = await context.executor.exec(['gh', 'auth', 'status'], { cwd: '.', timeoutMs: 30_000 });
    if (auth.code !== 0) {
      return fail(
        'auth_required',
        'The GitHub CLI is installed but not signed in',
        'Run `gh auth login` in a terminal (choose your account and SSH or HTTPS), then ask again.'
      );
    }

    let owner = args.owner;
    if (!owner) {
      const whoami = await context.executor.exec(['gh', 'api', 'user', '--jq', '.login'], {
        cwd: '.',
        timeoutMs: 30_000,
      });
      owner = whoami.stdout.trim();
      if (whoami.code !== 0 || !owner) {
        return fail(
          'auth_required',
          'Could not determine the signed-in GitHub account',
          (whoami.stderr || whoami.stdout).trim().slice(0, 500) || 'Run `gh auth status` in a terminal.'
        );
      }
    }

    const fullName = `${owner}/${args.name}`;
    const created = await context.executor.exec(
      [
        'gh',
        'repo',
        'create',
        fullName,
        args.private ? '--private' : '--public',
        ...(args.description ? ['--description', args.description] : []),
      ],
      { cwd: '.', timeoutMs: 120_000, signal: context.signal }
    );
    if (created.code !== 0) {
      const detail = (created.stderr || created.stdout).trim();
      if (/already exists|Name already exists/i.test(detail)) {
        return fail(
          'conflict',
          `The repository ${fullName} already exists`,
          'Point the workspace at it with git_remote_set instead of creating it again.'
        );
      }
      return fail('tool_failed', `gh repo create failed (exit ${created.code ?? 'none'})`, detail.slice(0, 800) || undefined);
    }

    // Never report success without checking that the repository really exists.
    const view = await context.executor.exec(['gh', 'repo', 'view', fullName, '--json', 'url,sshUrl,isPrivate'], {
      cwd: '.',
      timeoutMs: 60_000,
      signal: context.signal,
    });
    if (view.code !== 0) {
      return fail(
        'verification_failed',
        `gh reported success but ${fullName} could not be read back`,
        (view.stderr || view.stdout).trim().slice(0, 500) || undefined
      );
    }

    let info: { url?: string; sshUrl?: string; isPrivate?: boolean } = {};
    try {
      info = JSON.parse(view.stdout) as typeof info;
    } catch {
      return fail('verification_failed', `Could not parse the repository details for ${fullName}`, view.stdout.slice(0, 500));
    }

    const protocol = await context.executor.exec(['gh', 'config', 'get', 'git_protocol'], {
      cwd: '.',
      timeoutMs: 15_000,
    });
    const useSsh = protocol.code === 0 && protocol.stdout.trim() === 'ssh';
    const remoteUrl = (useSsh ? info.sshUrl : info.url) ?? info.url ?? info.sshUrl;
    if (!remoteUrl) {
      return fail('verification_failed', `GitHub returned no clone URL for ${fullName}`);
    }

    let verifiedRemote = '';
    if (args.remote) {
      const wired = await ensureRemote(context, args.remote, remoteUrl);
      if (!wired.ok) return wired;
      verifiedRemote = args.remote;
    }

    return ok(
      `Created ${fullName} and verified it exists`,
      {
        owner,
        name: args.name,
        fullName,
        url: info.url,
        sshUrl: info.sshUrl,
        private: info.isPrivate ?? args.private,
        ...(verifiedRemote ? { remote: verifiedRemote, remoteUrl } : {}),
      },
      [info.url, verifiedRemote ? `remote ${verifiedRemote} → ${remoteUrl}` : ''].filter(Boolean).join('\n')
    );
  },
};

export const githubListRepositoriesTool: ToolDefinition<Record<string, never>> = {
  name: 'github_list_repositories',
  description:
    'List repositories the Eva GitHub App installation can access for the signed-in account.',
  category: 'read',
  parameters: { type: 'object', properties: {}, required: [] },
  schema: z.object({}),
  execute: async (_args, context) => {
    if (!context.github) {
      return fail(
        'auth_required',
        'GitHub is not connected',
        'Sign in with GitHub and install the Eva GitHub App in Settings → GitHub.'
      );
    }
    const repositories = await context.github.listRepositories();
    return ok(
      `${repositories.length} repositories`,
      { repositories },
      repositories.map((repo) => `${repo.fullName}${repo.private ? ' (private)' : ''}`).join('\n')
    );
  },
};

export const githubCreatePrTool: ToolDefinition<{
  title: string;
  body?: string;
  base: string;
  head: string;
  draft: boolean;
  owner?: string;
  repo?: string;
}> = {
  name: 'github_create_pr',
  description: 'Open a pull request for a pushed branch. Requires approval.',
  category: 'external',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Pull request title' },
      body: { type: 'string', description: 'Pull request description' },
      base: { type: 'string', description: 'Target branch, e.g. main' },
      head: { type: 'string', description: 'Source branch (must be pushed)' },
      draft: { type: 'boolean', description: 'Create as draft' },
      owner: { type: 'string', description: 'Repository owner (default from remote)' },
      repo: { type: 'string', description: 'Repository name (default from remote)' },
    },
    required: ['title', 'base', 'head'],
  },
  schema: z.object({
    title: z.string().min(1).max(256),
    body: z.string().max(60_000).optional(),
    base: z.string().min(1).max(200),
    head: z.string().min(1).max(200),
    draft: z.boolean().default(false),
    owner: z.string().max(100).optional(),
    repo: z.string().max(200).optional(),
  }),
  assess: (args) => ({
    title: 'Create pull request',
    preview: `${args.owner ?? '<remote>'}/${args.repo ?? '<repo>'}: ${args.head} → ${args.base}\n${args.title}`,
    reason: 'Creates a public pull request on GitHub',
  }),
  execute: async (args, context) => {
    if (!context.github) {
      return fail(
        'auth_required',
        'GitHub is not connected',
        'Sign in with GitHub and install the Eva GitHub App in Settings → GitHub.'
      );
    }
    const owner = args.owner ?? context.repoRef?.owner;
    const repo = args.repo ?? context.repoRef?.repo;
    if (!owner || !repo) {
      return fail(
        'validation',
        'Repository owner/name is unknown',
        'Set the git remote origin, or pass owner and repo explicitly.'
      );
    }

    const pr = await context.github.createPullRequest({
      owner,
      repo,
      title: args.title,
      body: args.body,
      base: args.base,
      head: args.head,
      draft: args.draft,
    });

    return ok(`Opened pull request #${pr.number}`, { ...pr, owner, repo }, pr.url);
  },
};

export const githubPrStatusTool: ToolDefinition<{ number: number; owner?: string; repo?: string }> = {
  name: 'github_pr_status',
  description: 'Read a pull request state and its check runs.',
  category: 'read',
  parameters: {
    type: 'object',
    properties: {
      number: { type: 'number', description: 'Pull request number' },
      owner: { type: 'string' },
      repo: { type: 'string' },
    },
    required: ['number'],
  },
  schema: z.object({
    number: z.number().int().positive(),
    owner: z.string().max(100).optional(),
    repo: z.string().max(200).optional(),
  }),
  execute: async (args, context) => {
    if (!context.github) {
      return fail('auth_required', 'GitHub is not connected');
    }
    const owner = args.owner ?? context.repoRef?.owner;
    const repo = args.repo ?? context.repoRef?.repo;
    if (!owner || !repo) return fail('validation', 'Repository owner/name is unknown');

    const pr = await context.github.getPullRequest({ owner, repo, number: args.number });
    const checks = pr.checks
      .map((check) => `${check.conclusion ?? check.status}: ${check.name}`)
      .join('\n');
    return ok(`PR #${pr.number} is ${pr.state}`, pr, `${pr.url}\n${checks}`);
  },
};

export function githubTools(): ToolDefinition[] {
  return [
    githubListRepositoriesTool,
    githubCreatePrTool,
    githubPrStatusTool,
    githubCreateRepositoryTool,
  ] as ToolDefinition[];
}
