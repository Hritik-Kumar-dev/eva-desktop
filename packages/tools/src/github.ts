// Remote GitHub operations. These go through the Eva API (GitHub App
// installation token); the desktop never holds the App private key.

import { z } from 'zod';
import { fail, ok, type ToolDefinition } from './types.js';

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
  ] as ToolDefinition[];
}
