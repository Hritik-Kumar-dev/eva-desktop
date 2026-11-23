import { describe, expect, test } from 'bun:test';
import { createSign, generateKeyPairSync, verify } from 'node:crypto';
import { createAppJwt } from './jwt.js';
import { GitHubApp } from './app.js';
import { EvaApiClient } from './apiClient.js';

describe('app jwt', () => {
  test('is a valid RS256 token signed by the app key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const jwt = createAppJwt('12345', pem);
    const [header, payload, signature] = jwt.split('.');
    expect(header && payload && signature).toBeTruthy();

    const decodedHeader = JSON.parse(Buffer.from(header!, 'base64url').toString());
    const decodedPayload = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    expect(decodedHeader).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decodedPayload.iss).toBe('12345');
    expect(decodedPayload.exp - decodedPayload.iat).toBeLessThanOrEqual(600);

    const valid = verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature!, 'base64url')
    );
    expect(valid).toBe(true);
  });

  test('rejects a non-PEM key', () => {
    expect(() => createAppJwt('1', 'not-a-key')).toThrow(/PEM/);
  });
});

describe('github app client', () => {
  function fakeFetch(handler: (url: string, init?: RequestInit) => Response): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) =>
      handler(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init)) as unknown as typeof fetch;
  }

  test('exchanges the app JWT for a cached installation token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    let tokenCalls = 0;
    const app = new GitHubApp({
      appId: '1',
      privateKey: pem,
      now: () => 1_000_000,
      fetch: fakeFetch((url, init) => {
        if (url.endsWith('/access_tokens')) {
          tokenCalls++;
          expect(String((init?.headers as Record<string, string>).authorization)).toStartWith('Bearer ey');
          return Response.json({ token: 'ghs_test', expires_at: new Date(1_000_000 + 3_600_000).toISOString() });
        }
        return Response.json({ repositories: [] });
      }),
    });

    expect(await app.getInstallationToken('9')).toBe('ghs_test');
    expect(await app.getInstallationToken('9')).toBe('ghs_test');
    expect(tokenCalls).toBe(1);
  });

  test('lists and creates pull requests with installation auth', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    let createdBody: any;
    const app = new GitHubApp({
      appId: '1',
      privateKey: pem,
      fetch: fakeFetch((url, init) => {
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'ghs_x', expires_at: '2999-01-01T00:00:00Z' });
        if (url.endsWith('/installation/repositories?per_page=100')) {
          return Response.json({
            repositories: [
              {
                full_name: 'acme/app',
                private: true,
                default_branch: 'main',
                html_url: 'https://github.com/acme/app',
                owner: { login: 'acme' },
                name: 'app',
              },
            ],
          });
        }
        if (url.endsWith('/pulls')) {
          createdBody = JSON.parse(String(init?.body));
          return Response.json({
            number: 12,
            html_url: 'https://github.com/acme/app/pull/12',
            state: 'open',
            head: { ref: 'feat/x' },
            base: { ref: 'main' },
          });
        }
        return new Response('not found', { status: 404 });
      }),
    });

    const repos = await app.listInstallationRepositories('5');
    expect(repos[0]).toMatchObject({ fullName: 'acme/app', private: true });

    const pr = await app.createPullRequest('5', {
      owner: 'acme',
      repo: 'app',
      title: 'Fix',
      body: 'Body',
      base: 'main',
      head: 'feat/x',
    });
    expect(pr.url).toBe('https://github.com/acme/app/pull/12');
    expect(createdBody.head).toBe('feat/x');
  });

  test('maps a 404 to not_found without leaking the token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const app = new GitHubApp({
      appId: '1',
      privateKey: pem,
      fetch: fakeFetch((url) =>
        url.endsWith('/access_tokens')
          ? Response.json({ token: 'ghs_secret_token', expires_at: '2999-01-01T00:00:00Z' })
          : new Response('Not Found', { status: 404 })
      ),
    });
    try {
      await app.getRepository('5', 'acme', 'missing');
      throw new Error('should have thrown');
    } catch (error: any) {
      expect(error.code).toBe('not_found');
      expect(JSON.stringify(error)).not.toContain('ghs_secret_token');
    }
  });
});

describe('eva api client', () => {
  test('sends the session token and maps repositories', async () => {
    let auth: string | undefined;
    const client = new EvaApiClient({
      baseUrl: 'https://api.eva.test/',
      getSessionToken: async () => 'session-token',
      fetch: (async (url: string, init?: RequestInit) => {
        auth = (init?.headers as Record<string, string>).authorization;
        expect(String(url)).toBe('https://api.eva.test/v1/github/repositories');
        return Response.json({ repositories: [{ fullName: 'a/b', private: false, defaultBranch: 'main' }] });
      }) as unknown as typeof fetch,
    });

    const repos = await client.listRepositories();
    expect(auth).toBe('Bearer session-token');
    expect(repos).toHaveLength(1);
  });

  test('requires a session', async () => {
    const client = new EvaApiClient({ baseUrl: 'https://api.eva.test', getSessionToken: async () => null });
    await expect(client.listRepositories()).rejects.toMatchObject({ code: 'auth_required' });
  });

  test('maps 401 to auth_invalid', async () => {
    const client = new EvaApiClient({
      baseUrl: 'https://api.eva.test',
      getSessionToken: async () => 'token',
      fetch: (async () => new Response('unauthenticated', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(client.me()).rejects.toMatchObject({ code: 'auth_invalid' });
  });
});
