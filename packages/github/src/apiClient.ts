// Client for the Eva cloud API. Used by the runtime for account and GitHub
// operations. The session token is passed in from the keyring; this class never
// persists it.

import { EvaError } from '@eva/shared';

export interface EvaApiClientOptions {
  baseUrl: string;
  getSessionToken: () => Promise<string | null>;
  fetch?: typeof fetch;
}

export interface ConnectedRepository {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

export class EvaApiClient {
  private readonly baseUrl: string;
  private readonly getSessionToken: () => Promise<string | null>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: EvaApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.getSessionToken = options.getSessionToken;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.getSessionToken();
    if (!token) {
      throw new EvaError('auth_required', 'Sign in with GitHub to use Eva cloud features');
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      });
    } catch (error) {
      throw new EvaError('network', 'Could not reach the Eva API', {
        hint: 'Check the API endpoint in Settings and your connection.',
        cause: error,
      });
    }

    if (response.status === 401) {
      throw new EvaError('auth_invalid', 'The Eva session expired', {
        hint: 'Sign in again.',
      });
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new EvaError(
        response.status === 403 ? 'forbidden' : response.status === 404 ? 'not_found' : 'provider_unavailable',
        `Eva API request failed (HTTP ${response.status})`,
        { details: { body: detail.slice(0, 800) } }
      );
    }

    return (await response.json()) as T;
  }

  async me(): Promise<{ id: string; login: string; name?: string; avatarUrl?: string }> {
    return this.request('/v1/me');
  }

  async listRepositories(): Promise<ConnectedRepository[]> {
    const body = await this.request<{ repositories: ConnectedRepository[] }>('/v1/github/repositories');
    return body.repositories;
  }

  async createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    body?: string;
    base: string;
    head: string;
    draft?: boolean;
  }): Promise<{ number: number; url: string; state: string }> {
    return this.request('/v1/github/pulls', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getPullRequest(input: {
    owner: string;
    repo: string;
    number: number;
  }): Promise<{
    number: number;
    url: string;
    state: string;
    mergeable: boolean | null;
    checks: Array<{ name: string; status: string; conclusion: string | null }>;
  }> {
    return this.request(
      `/v1/github/pulls/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/${input.number}`
    );
  }

  async listPullRequests(input: {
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
  > {
    const state = input.state ?? 'open';
    const body = await this.request<{ pulls: any[] }>(
      `/v1/github/pulls/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}?state=${encodeURIComponent(state)}`
    );
    return body.pulls ?? [];
  }

  async listPullRequestFiles(input: {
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
  > {
    const body = await this.request<{ files: any[] }>(
      `/v1/github/pulls/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/${input.number}/files`
    );
    return body.files ?? [];
  }
}
