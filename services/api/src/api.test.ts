import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createApiHandler } from './routes.js';
import { MemoryStore } from './store/types.js';
import { sha256Base64url, verifyPkce, verifyWebhookSignature } from './crypto.js';
import type { ApiConfig } from './config.js';
import type { GitHubIdentity, GitHubService } from './github.js';

const config: ApiConfig = {
  port: 0,
  publicUrl: 'https://api.eva.test',
  desktopRedirect: 'eva://auth/callback',
  githubOAuthClientId: 'client-id',
  githubOAuthClientSecret: 'client-secret',
  githubAppId: '1',
  githubAppPrivateKey: 'unused-in-tests',
  githubAppSlug: 'eva-dev',
  webhookSecret: 'webhook-secret',
  sessionTtlMs: 60 * 60_000,
  refreshTtlMs: 30 * 24 * 60 * 60_000,
  allowedOrigins: ['https://app.eva.test'],
  nodeEnv: 'test',
};

class FakeGitHub implements GitHubService {
  prs: Array<{ owner: string; repo: string; head: string; base: string }> = [];
  async exchangeCode(code: string): Promise<GitHubIdentity> {
    if (code !== 'valid-code') throw Object.assign(new Error('bad code'), { code: 'auth_invalid' });
    return { githubId: '42', login: 'octocat', name: 'The Octocat', avatarUrl: 'https://example.test/a.png' };
  }
  async describeInstallation() {
    return { accountLogin: 'octocat' };
  }
  async listRepositories() {
    return [{ fullName: 'octocat/hello', private: true, defaultBranch: 'main' }];
  }
  async createPullRequest(_installationId: string, input: any) {
    this.prs.push(input);
    return { number: 7, url: 'https://github.com/octocat/hello/pull/7', state: 'open' };
  }
  async getPullRequest() {
    return {
      number: 7,
      url: 'https://github.com/octocat/hello/pull/7',
      state: 'open',
      mergeable: true,
      checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    };
  }
  async listPullRequests() {
    return [
      {
        number: 7,
        title: 'Test PR',
        state: 'open',
        user: 'octocat',
        base: 'main',
        head: 'feature',
        url: 'https://github.com/octocat/hello/pull/7',
        draft: false,
      },
    ];
  }
  async listPullRequestFiles() {
    return [
      {
        filename: 'src/index.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1,1 +1,2 @@\n-old\n+new',
      },
    ];
  }
  async verifyRepositoryAccess() {}
}

function makeDeps() {
  const store = new MemoryStore();
  const github = new FakeGitHub();
  const handle = createApiHandler({ config, store, github });
  return { store, github, handle };
}

const verifier = 'a'.repeat(48);
const challenge = sha256Base64url(verifier);
const state = 'state-0123456789abcdef';

async function call(handle: (request: Request) => Promise<Response>, pathname: string, init?: RequestInit) {
  return handle(new Request(`https://api.eva.test${pathname}`, init));
}

async function login(handle: (request: Request) => Promise<Response>) {
  await call(handle, `/v1/auth/github/start?state=${state}&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('eva://auth/callback')}`);
  const callback = await call(handle, `/v1/auth/github/callback?code=valid-code&state=${state}`);
  const location = callback.headers.get('location') ?? '';
  const desktopCode = new URL(location).searchParams.get('code');
  const exchange = await call(handle, '/v1/auth/exchange', {
    method: 'POST',
    body: JSON.stringify({
      code: desktopCode,
      state,
      codeVerifier: verifier,
      device: { name: 'test-host', platform: 'Linux' },
    }),
  });
  const tokens = (await exchange.json()) as any;
  return tokens;
}

describe('oauth login', () => {
  test('starts with GitHub and rejects a mismatched redirect', async () => {
    const { handle } = makeDeps();
    const ok = await call(
      handle,
      `/v1/auth/github/start?state=${state}&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('eva://auth/callback')}`
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toContain('github.com/login/oauth/authorize');
    expect(ok.headers.get('location')).toContain(`state=${state}`);
    // GitHub OAuth Apps do not accept PKCE parameters; the challenge is bound
    // server-side to the state and verified when the desktop exchanges the code.
    expect(ok.headers.get('location')).toContain('client_id=client-id');

    const bad = await call(
      handle,
      `/v1/auth/github/start?state=${state}&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('https://evil.test/cb')}`
    );
    expect(bad.status).toBe(400);
  });

  test('requires PKCE S256', async () => {
    const { handle } = makeDeps();
    const response = await call(
      handle,
      `/v1/auth/github/start?state=${state}&code_challenge=short&code_challenge_method=plain&redirect_uri=${encodeURIComponent('eva://auth/callback')}`
    );
    expect(response.status).toBe(400);
  });

  test('completes the flow and issues a session', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    expect(tokens.sessionToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.user.login).toBe('octocat');

    const me = await call(handle, '/v1/me', {
      headers: { authorization: `Bearer ${tokens.sessionToken}` },
    });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).login).toBe('octocat');
  });

  test('rejects a wrong PKCE verifier', async () => {
    const { handle } = makeDeps();
    await call(handle, `/v1/auth/github/start?state=${state}&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('eva://auth/callback')}`);
    const callback = await call(handle, `/v1/auth/github/callback?code=valid-code&state=${state}`);
    const code = new URL(callback.headers.get('location')!).searchParams.get('code');

    const response = await call(handle, '/v1/auth/exchange', {
      method: 'POST',
      body: JSON.stringify({ code, state, codeVerifier: 'b'.repeat(48), device: {} }),
    });
    expect(response.status).toBe(401);
  });

  test('does not allow reusing an authorization code', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    expect(tokens.sessionToken).toBeTruthy();

    const replay = await call(handle, '/v1/auth/exchange', {
      method: 'POST',
      body: JSON.stringify({ code: 'used', state, codeVerifier: verifier, device: {} }),
    });
    expect(replay.status).toBe(401);
  });

  test('refreshes and rotates the session, invalidating the old access token', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);

    const refreshed = await call(handle, '/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: tokens.refreshToken, device: { name: 'test-host', platform: 'Linux' } }),
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as any;
    expect(next.sessionToken).not.toBe(tokens.sessionToken);

    const old = await call(handle, '/v1/me', { headers: { authorization: `Bearer ${tokens.sessionToken}` } });
    expect(old.status).toBe(401);
    const fresh = await call(handle, '/v1/me', { headers: { authorization: `Bearer ${next.sessionToken}` } });
    expect(fresh.status).toBe(200);
  });

  test('logout revokes the session', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    const logout = await call(handle, '/v1/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.sessionToken}` },
    });
    expect(logout.status).toBe(200);
    const me = await call(handle, '/v1/me', {
      headers: { authorization: `Bearer ${tokens.sessionToken}` },
    });
    expect(me.status).toBe(401);
  });

  test('rejects unauthenticated requests', async () => {
    const { handle } = makeDeps();
    expect((await call(handle, '/v1/me')).status).toBe(401);
    expect((await call(handle, '/v1/github/repositories')).status).toBe(401);
  });
});

describe('github app and pull requests', () => {
  test('installs, lists repositories and creates a pull request', async () => {
    const { handle, github } = makeDeps();
    const tokens = await login(handle);
    const auth = { authorization: `Bearer ${tokens.sessionToken}` };

    const install = await call(handle, '/v1/github/install', { headers: auth });
    expect(install.status).toBe(302);
    const installState = new URL(install.headers.get('location')!).searchParams.get('state');

    const setup = await call(handle, `/v1/github/setup?installation_id=123&state=${installState}`);
    expect(setup.status).toBe(302);
    expect(setup.headers.get('location')).toContain('eva://github/connected');

    const repos = await call(handle, '/v1/github/repositories', { headers: auth });
    expect(((await repos.json()) as any).repositories[0].fullName).toBe('octocat/hello');

    const created = await call(handle, '/v1/github/pulls', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ owner: 'octocat', repo: 'hello', title: 'Fix', base: 'main', head: 'feat/x' }),
    });
    expect(created.status).toBe(200);
    expect(((await created.json()) as any).url).toContain('/pull/7');
    expect(github.prs).toHaveLength(1);

    const status = await call(handle, '/v1/github/pulls/octocat/hello/7', { headers: auth });
    expect(((await status.json()) as any).checks[0].conclusion).toBe('success');
  });

  test('refuses PR creation before the App is installed', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    const response = await call(handle, '/v1/github/pulls', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.sessionToken}` },
      body: JSON.stringify({ owner: 'a', repo: 'b', title: 't', base: 'main', head: 'x' }),
    });
    expect(response.status).toBe(403);
  });

  test('validates repository names', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    const auth = { authorization: `Bearer ${tokens.sessionToken}` };
    const install = await call(handle, '/v1/github/install', { headers: auth });
    const installState = new URL(install.headers.get('location')!).searchParams.get('state');
    await call(handle, `/v1/github/setup?installation_id=123&state=${installState}`);

    const response = await call(handle, '/v1/github/pulls', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ owner: '../etc', repo: 'x', title: 't', base: 'main', head: 'x' }),
    });
    expect(response.status).toBe(400);
  });
});

describe('webhooks', () => {
  test('verifies the HMAC signature and deduplicates deliveries', async () => {
    const { handle } = makeDeps();
    const payload = JSON.stringify({ action: 'deleted', installation: { id: 123 } });
    const signature = `sha256=${createHmac('sha256', config.webhookSecret).update(payload).digest('hex')}`;
    const headers = {
      'x-hub-signature-256': signature,
      'x-github-delivery': 'delivery-1',
      'x-github-event': 'installation',
      'content-type': 'application/json',
    };

    const first = await call(handle, '/v1/github/webhooks', { method: 'POST', headers, body: payload });
    expect(first.status).toBe(202);

    const duplicate = await call(handle, '/v1/github/webhooks', { method: 'POST', headers, body: payload });
    expect(duplicate.status).toBe(202);
    expect(((await duplicate.json()) as any).duplicate).toBe(true);
  });

  test('rejects an invalid signature', async () => {
    const { handle } = makeDeps();
    const response = await call(handle, '/v1/github/webhooks', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-delivery': 'd2', 'x-github-event': 'installation' },
      body: '{}',
    });
    expect(response.status).toBe(401);
  });

  test('signature helpers behave', () => {
    expect(verifyWebhookSignature('a', `sha256=${createHmac('sha256', 'k').update('a').digest('hex')}`, 'k')).toBe(true);
    expect(verifyWebhookSignature('a', 'sha256=bad', 'k')).toBe(false);
    expect(verifyWebhookSignature('a', null, 'k')).toBe(false);
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce('short', challenge)).toBe(false);
  });
});

describe('account preferences', () => {
  test('stores and returns per-account preferences', async () => {
    const { handle } = makeDeps();
    const tokens = await login(handle);
    const auth = { authorization: `Bearer ${tokens.sessionToken}` };
    const patch = await call(handle, '/v1/account/preferences', {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ preferences: { theme: 'dark', autonomy: 'strict' } }),
    });
    expect(((await patch.json()) as any).preferences.theme).toBe('dark');

    const get = await call(handle, '/v1/account/preferences', { headers: auth });
    expect(((await get.json()) as any).preferences.autonomy).toBe('strict');
  });
});
