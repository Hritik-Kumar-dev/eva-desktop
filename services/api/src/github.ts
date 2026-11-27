import { EvaError } from '@eva/shared';
import { GitHubApp } from '@eva/github';

export interface GitHubIdentity {
  githubId: string;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface GitHubService {
  exchangeCode(code: string): Promise<GitHubIdentity>;
  describeInstallation(installationId: string): Promise<{ accountLogin: string }>;
  listRepositories(installationId: string): Promise<Array<{ fullName: string; private: boolean; defaultBranch: string }>>;
  createPullRequest(
    installationId: string,
    input: { owner: string; repo: string; title: string; body?: string; base: string; head: string; draft?: boolean }
  ): Promise<{ number: number; url: string; state: string }>;
  getPullRequest(
    installationId: string,
    input: { owner: string; repo: string; number: number }
  ): Promise<{
    number: number;
    url: string;
    state: string;
    mergeable: boolean | null;
    checks: Array<{ name: string; status: string; conclusion: string | null }>;
  }>;
  listPullRequests(
    installationId: string,
    input: { owner: string; repo: string; state?: 'open' | 'closed' | 'all' }
  ): Promise<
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
  listPullRequestFiles(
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
  >;
  verifyRepositoryAccess(installationId: string, owner: string, repo: string): Promise<void>;
}

export interface RealGitHubOptions {
  clientId: string;
  clientSecret: string;
  app: GitHubApp;
  fetch?: typeof fetch;
  tokenUrl?: string;
  apiUrl?: string;
}

export class RealGitHubService implements GitHubService {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly app: GitHubApp;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenUrl: string;
  private readonly apiUrl: string;

  constructor(options: RealGitHubOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.app = options.app;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.tokenUrl = options.tokenUrl ?? 'https://github.com/login/oauth/access_token';
    this.apiUrl = options.apiUrl ?? 'https://api.github.com';
  }

  async exchangeCode(code: string): Promise<GitHubIdentity> {
    const tokenResponse = await this.fetchImpl(this.tokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch((error) => {
      throw new EvaError('network', 'GitHub OAuth token exchange failed', { cause: error });
    });

    if (!tokenResponse.ok) {
      throw new EvaError('auth_invalid', `GitHub OAuth token exchange failed (HTTP ${tokenResponse.status})`);
    }
    const tokenBody = (await tokenResponse.json()) as { access_token?: string; error?: string };
    if (!tokenBody.access_token) {
      throw new EvaError('auth_invalid', `GitHub rejected the authorization code: ${tokenBody.error ?? 'unknown'}`);
    }

    const userResponse = await this.fetchImpl(`${this.apiUrl}/user`, {
      headers: {
        authorization: `Bearer ${tokenBody.access_token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!userResponse.ok) {
      throw new EvaError('auth_invalid', `GitHub user lookup failed (HTTP ${userResponse.status})`);
    }
    const user = (await userResponse.json()) as {
      id: number;
      login: string;
      name?: string | null;
      avatar_url?: string;
    };

    return {
      githubId: String(user.id),
      login: user.login,
      ...(user.name ? { name: user.name } : {}),
      ...(user.avatar_url ? { avatarUrl: user.avatar_url } : {}),
    };
  }

  async describeInstallation(installationId: string): Promise<{ accountLogin: string }> {
    return this.app.getInstallation(installationId);
  }

  async listRepositories(installationId: string) {
    const repos = await this.app.listInstallationRepositories(installationId);
    return repos.map((repo) => ({
      fullName: repo.fullName,
      private: repo.private,
      defaultBranch: repo.defaultBranch,
    }));
  }

  async createPullRequest(
    installationId: string,
    input: { owner: string; repo: string; title: string; body?: string; base: string; head: string; draft?: boolean }
  ) {
    const pr = await this.app.createPullRequest(installationId, input);
    return { number: pr.number, url: pr.url, state: pr.state };
  }

  async getPullRequest(installationId: string, input: { owner: string; repo: string; number: number }) {
    return this.app.getPullRequest(installationId, input);
  }

  async listPullRequests(installationId: string, input: { owner: string; repo: string; state?: 'open' | 'closed' | 'all' }) {
    return this.app.listPullRequests(installationId, input);
  }
  async listPullRequestFiles(installationId: string, input: { owner: string; repo: string; number: number }) {
    return this.app.listPullRequestFiles(installationId, input);
  }

  async verifyRepositoryAccess(installationId: string, owner: string, repo: string): Promise<void> {
    await this.app.getRepository(installationId, owner, repo);
  }
}
