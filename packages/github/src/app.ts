// Minimal GitHub App client: installation tokens plus the repository, pull
// request and check APIs Eva needs. Errors are typed and never include tokens.

import { EvaError } from '@eva/shared';
import { createAppJwt } from './jwt.js';

export interface GitHubAppOptions {
  appId: string;
  privateKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface InstallationToken {
  token: string;
  expiresAt: number;
}

export interface GitHubRepository {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
}

export interface PullRequestResult {
  number: number;
  url: string;
  state: string;
  head: string;
  base: string;
}

export interface PullRequestSummary {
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
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

const API_VERSION = '2022-11-28';

export class GitHubApp {
  private readonly appId: string;
  private readonly privateKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly tokenCache = new Map<string, InstallationToken>();

  constructor(options: GitHubAppOptions) {
    this.appId = options.appId;
    this.privateKey = options.privateKey;
    this.baseUrl = options.baseUrl ?? 'https://api.github.com';
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
  }

  async getInstallationToken(installationId: string): Promise<string> {
    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAt - 60_000 > this.now()) return cached.token;

    const jwt = createAppJwt(this.appId, this.privateKey, this.now());
    const response = await this.fetchImpl(
      `${this.baseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': API_VERSION,
        },
      }
    );

    if (!response.ok) {
      throw new EvaError('auth_invalid', `GitHub rejected the App installation (HTTP ${response.status})`, {
        hint: 'Check that the GitHub App is installed and the App id/private key match.',
      });
    }

    const body = (await response.json()) as { token?: string; expires_at?: string };
    if (!body.token) throw new EvaError('auth_invalid', 'GitHub returned no installation token');

    const expiresAt = body.expires_at ? Date.parse(body.expires_at) : this.now() + 50 * 60_000;
    this.tokenCache.set(installationId, { token: body.token, expiresAt });
    return body.token;
  }

  async request<T>(
    installationId: string,
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    const token = await this.getInstallationToken(installationId);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': API_VERSION,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const code =
        response.status === 404
          ? 'not_found'
          : response.status === 403
            ? 'forbidden'
            : response.status === 422
              ? 'validation'
              : response.status === 429
                ? 'rate_limited'
                : 'provider_unavailable';
      throw new EvaError(code, `GitHub API request failed (HTTP ${response.status})`, {
        details: { status: response.status, body: detail.slice(0, 1000) },
      });
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  /** App-level request (JWT, not an installation token). */
  async appRequest<T>(path: string): Promise<T> {
    const jwt = createAppJwt(this.appId, this.privateKey, this.now());
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': API_VERSION,
      },
    });
    if (!response.ok) {
      throw new EvaError('auth_invalid', `GitHub App request failed (HTTP ${response.status})`);
    }
    return (await response.json()) as T;
  }

  async getInstallation(installationId: string): Promise<{ accountLogin: string }> {
    const body = await this.appRequest<{ account?: { login?: string } }>(
      `/app/installations/${encodeURIComponent(installationId)}`
    );
    return { accountLogin: body.account?.login ?? 'unknown' };
  }

  async listInstallationRepositories(installationId: string): Promise<GitHubRepository[]> {
    const body = await this.request<{
      repositories?: Array<{
        full_name: string;
        private: boolean;
        default_branch: string;
        html_url: string;
        owner?: { login?: string };
        name?: string;
      }>;
    }>(installationId, '/installation/repositories?per_page=100');

    return (body.repositories ?? []).map((repo) => ({
      fullName: repo.full_name,
      owner: repo.owner?.login ?? repo.full_name.split('/')[0]!,
      name: repo.name ?? repo.full_name.split('/')[1]!,
      private: repo.private,
      defaultBranch: repo.default_branch,
      htmlUrl: repo.html_url,
    }));
  }

  async listPullRequests(
    installationId: string,
    input: { owner: string; repo: string; state?: 'open' | 'closed' | 'all' }
  ): Promise<PullRequestSummary[]> {
    const state = input.state ?? 'open';
    const body = await this.request<
      Array<{
        number: number;
        title: string;
        state: string;
        draft?: boolean;
        html_url: string;
        user?: { login?: string };
        base?: { ref?: string };
        head?: { ref?: string };
        additions?: number;
        deletions?: number;
        changed_files?: number;
      }>
    >(installationId, `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls?state=${encodeURIComponent(state)}&per_page=100`);

    return (body ?? []).map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      user: pr.user?.login ?? 'unknown',
      base: pr.base?.ref ?? '',
      head: pr.head?.ref ?? '',
      url: pr.html_url,
      draft: Boolean(pr.draft),
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
    }));
  }

  async listPullRequestFiles(
    installationId: string,
    input: { owner: string; repo: string; number: number }
  ): Promise<
    Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }>
  > {
    const body = await this.request<
      Array<{
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        patch?: string;
      }>
    >(installationId, `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}/files?per_page=100`);
    return body ?? [];
  }

  async getRepository(installationId: string, owner: string, repo: string): Promise<GitHubRepository> {
    const body = await this.request<{
      full_name: string;
      private: boolean;
      default_branch: string;
      html_url: string;
      owner: { login: string };
      name: string;
    }>(installationId, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);

    return {
      fullName: body.full_name,
      owner: body.owner.login,
      name: body.name,
      private: body.private,
      defaultBranch: body.default_branch,
      htmlUrl: body.html_url,
    };
  }

  async createPullRequest(
    installationId: string,
    input: {
      owner: string;
      repo: string;
      title: string;
      body?: string;
      base: string;
      head: string;
      draft?: boolean;
    }
  ): Promise<PullRequestResult> {
    const body = await this.request<{
      number: number;
      html_url: string;
      state: string;
      head: { ref: string };
      base: { ref: string };
    }>(
      installationId,
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          ...(input.body ? { body: input.body } : {}),
          base: input.base,
          head: input.head,
          draft: input.draft ?? false,
        }),
      }
    );

    return {
      number: body.number,
      url: body.html_url,
      state: body.state,
      head: body.head.ref,
      base: body.base.ref,
    };
  }

  async getPullRequest(
    installationId: string,
    input: { owner: string; repo: string; number: number }
  ): Promise<PullRequestResult & { mergeable: boolean | null; checks: CheckRun[] }> {
    const pr = await this.request<{
      number: number;
      html_url: string;
      state: string;
      head: { ref: string; sha: string };
      base: { ref: string };
      mergeable: boolean | null;
    }>(
      installationId,
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`
    );

    const checks = await this.request<{
      check_runs?: Array<{ name: string; status: string; conclusion: string | null }>;
    }>(
      installationId,
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/commits/${pr.head.sha}/check-runs?per_page=100`
    );

    return {
      number: pr.number,
      url: pr.html_url,
      state: pr.state,
      head: pr.head.ref,
      base: pr.base.ref,
      mergeable: pr.mergeable,
      checks: (checks.check_runs ?? []).map((run) => ({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
      })),
    };
  }
}
