// HTTP surface of the Eva account service.
//
// Scope: identity, devices, sessions, GitHub App installation management,
// repository listing, pull requests and webhooks. It never accepts source code,
// conversation content or AI keys.

import { randomUUID } from 'node:crypto';
import { EvaError, redactString } from '@eva/shared';
import type { ApiConfig } from './config.js';
import type { ApiStore, SessionRecord, UserRecord } from './store/types.js';
import type { GitHubService } from './github.js';
import {
  randomToken,
  safeEqual,
  sha256,
  verifyPkce,
  verifyWebhookSignature,
} from './crypto.js';

export interface ApiDeps {
  config: ApiConfig;
  store: ApiStore;
  github: GitHubService;
  now?: () => number;
  /** Requests per window for auth endpoints, per IP. */
  authRateLimit?: { max: number; windowMs: number };
}

const STATE_TTL_MS = 10 * 60_000;
const AUTH_CODE_TTL_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024;

const STATUS_BY_CODE: Record<string, number> = {
  invalid_request: 400,
  validation: 400,
  auth_required: 401,
  auth_invalid: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  provider_unavailable: 502,
  internal: 500,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function fail(code: string, message: string, status?: number): Response {
  return json({ error: { code, message } }, status ?? STATUS_BY_CODE[code] ?? 400);
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new EvaError('validation', 'Request body is too large');
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new EvaError('validation', 'Request body must be a JSON object');
  }
}

function bearer(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ')) return undefined;
  const token = header.slice(7).trim();
  return token || undefined;
}

function publicUser(user: UserRecord): Record<string, unknown> {
  return {
    id: user.id,
    login: user.login,
    ...(user.name ? { name: user.name } : {}),
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
  };
}

function deviceFrom(body: Record<string, unknown>): { name: string; platform: string } {
  const device = body.device as { name?: unknown; platform?: unknown } | undefined;
  const name = typeof device?.name === 'string' ? device.name.slice(0, 120) : 'Eva Desktop';
  const platform = typeof device?.platform === 'string' ? device.platform.slice(0, 120) : 'linux';
  return { name, platform };
}

interface Authenticated {
  session: SessionRecord;
  user: UserRecord;
}

export function createApiHandler(deps: ApiDeps) {
  const { config, store, github } = deps;
  const now = deps.now ?? Date.now;
  const rate = new Map<string, { count: number; resetAt: number }>();
  const limit = deps.authRateLimit ?? { max: 60, windowMs: 60_000 };

  function rateLimited(request: Request): boolean {
    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
      request.headers.get('cf-connecting-ip') ??
      'local';
    const entry = rate.get(ip);
    const timestamp = now();
    if (!entry || entry.resetAt <= timestamp) {
      rate.set(ip, { count: 1, resetAt: timestamp + limit.windowMs });
      return false;
    }
    entry.count++;
    return entry.count > limit.max;
  }

  async function authenticate(request: Request): Promise<Authenticated> {
    const token = bearer(request);
    if (!token) throw new EvaError('auth_required', 'Missing bearer token');
    const session = await store.findSessionByTokenHash(sha256(token));
    if (!session) throw new EvaError('auth_invalid', 'Unknown session');
    if (session.revokedAt) throw new EvaError('auth_invalid', 'Session revoked');
    if (session.expiresAt <= now()) throw new EvaError('auth_invalid', 'Session expired');
    const user = await store.getUser(session.userId);
    if (!user) throw new EvaError('auth_invalid', 'Account no longer exists');
    return { session, user };
  }

  async function issueSession(user: UserRecord, device: { name: string; platform: string }) {
    const deviceRecord = await store.upsertDevice({ userId: user.id, ...device });
    const sessionToken = randomToken(32);
    const refreshToken = randomToken(32);
    const expiresAt = now() + config.sessionTtlMs;
    const refreshExpiresAt = now() + config.refreshTtlMs;
    await store.createSession({
      id: `s_${randomUUID()}`,
      userId: user.id,
      deviceId: deviceRecord.id,
      tokenHash: sha256(sessionToken),
      refreshHash: sha256(refreshToken),
      expiresAt,
      refreshExpiresAt,
    });
    return { sessionToken, refreshToken, expiresAt };
  }

  async function installationFor(user: UserRecord) {
    const installation = await store.getInstallationForUser(user.id);
    if (!installation) {
      throw new EvaError('forbidden', 'The Eva GitHub App is not installed for this account', {
        hint: 'Install the Eva GitHub App from Settings → GitHub.',
      });
    }
    return installation;
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (pathname === '/healthz') {
      return json({ ok: true, service: 'eva-api', version: '0.1.0' });
    }

    if (pathname === '/v1/auth/github/start' && request.method === 'GET') {
      if (rateLimited(request)) return fail('rate_limited', 'Too many authentication attempts');
      const state = url.searchParams.get('state') ?? '';
      const challenge = url.searchParams.get('code_challenge') ?? '';
      const method = url.searchParams.get('code_challenge_method') ?? '';
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';

      if (state.length < 16 || state.length > 200) {
        return fail('validation', 'Invalid OAuth state');
      }
      if (method !== 'S256' || challenge.length < 43 || challenge.length > 128) {
        return fail('validation', 'PKCE S256 challenge is required');
      }
      if (redirectUri !== config.desktopRedirect) {
        return fail('validation', 'Unsupported redirect URI');
      }

      await store.saveOAuthState({
        state,
        codeChallenge: challenge,
        redirectUri,
        expiresAt: now() + STATE_TTL_MS,
      });

      const authorize = new URL('https://github.com/login/oauth/authorize');
      authorize.searchParams.set('client_id', config.githubOAuthClientId);
      authorize.searchParams.set('state', state);
      authorize.searchParams.set('scope', 'read:user');
      authorize.searchParams.set('redirect_uri', `${config.publicUrl}/v1/auth/github/callback`);
      return redirect(authorize.toString());
    }

    if (pathname === '/v1/auth/github/callback' && request.method === 'GET') {
      if (rateLimited(request)) return fail('rate_limited', 'Too many authentication attempts');
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const oauthState = state ? await store.getOAuthState(state) : undefined;

      if (!code || !oauthState || oauthState.expiresAt <= now()) {
        return fail('auth_invalid', 'The authorization request is unknown or expired');
      }

      const identity = await github.exchangeCode(code);
      const user = await store.upsertUser(identity);
      await store.attachOAuthStateUser(state, user.id);

      const desktopCode = randomToken(32);
      await store.saveAuthCode({
        codeHash: sha256(desktopCode),
        state,
        userId: user.id,
        expiresAt: now() + AUTH_CODE_TTL_MS,
      });

      const separator = config.desktopRedirect.includes('?') ? '&' : '?';
      return redirect(
        `${config.desktopRedirect}${separator}code=${encodeURIComponent(desktopCode)}&state=${encodeURIComponent(state)}`
      );
    }

    if (pathname === '/v1/auth/exchange' && request.method === 'POST') {
      if (rateLimited(request)) return fail('rate_limited', 'Too many authentication attempts');
      const body = await readJson(request);
      const code = typeof body.code === 'string' ? body.code : '';
      const state = typeof body.state === 'string' ? body.state : '';
      const verifier = typeof body.codeVerifier === 'string' ? body.codeVerifier : '';

      if (!code || !state || !verifier) {
        return fail('validation', 'code, state and codeVerifier are required');
      }

      const oauthState = await store.getOAuthState(state);
      if (!oauthState || oauthState.expiresAt <= now()) {
        return fail('auth_invalid', 'The authorization request is unknown or expired');
      }
      if (!verifyPkce(verifier, oauthState.codeChallenge)) {
        return fail('auth_invalid', 'PKCE verification failed');
      }

      const authCode = await store.consumeAuthCode(sha256(code));
      if (!authCode || authCode.usedAt || authCode.expiresAt <= now() || authCode.state !== state) {
        return fail('auth_invalid', 'The authorization code is invalid, expired or already used');
      }

      const user = await store.getUser(authCode.userId);
      if (!user) return fail('auth_invalid', 'Account no longer exists');

      const tokens = await issueSession(user, deviceFrom(body));
      await store.markAuthCodeUsed(sha256(code));
      await store.deleteOAuthState(state);

      return json({ ...tokens, user: publicUser(user) });
    }

    if (pathname === '/v1/auth/refresh' && request.method === 'POST') {
      if (rateLimited(request)) return fail('rate_limited', 'Too many authentication attempts');
      const body = await readJson(request);
      const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken : '';
      if (!refreshToken) return fail('validation', 'refreshToken is required');

      const session = await store.findSessionByRefreshHash(sha256(refreshToken));
      if (!session || session.revokedAt || session.refreshExpiresAt <= now()) {
        return fail('auth_invalid', 'The refresh token is invalid or expired');
      }

      const user = await store.getUser(session.userId);
      if (!user) return fail('auth_invalid', 'Account no longer exists');

      const sessionToken = randomToken(32);
      const nextRefresh = randomToken(32);
      const expiresAt = now() + config.sessionTtlMs;
      const refreshExpiresAt = now() + config.refreshTtlMs;
      await store.rotateSession(session.id, {
        tokenHash: sha256(sessionToken),
        refreshHash: sha256(nextRefresh),
        expiresAt,
        refreshExpiresAt,
      });
      const device = deviceFrom(body);
      const existingDevice = await store.getDevice(session.deviceId);
      if (!existingDevice) await store.upsertDevice({ userId: user.id, ...device });

      return json({ sessionToken, refreshToken: nextRefresh, expiresAt, user: publicUser(user) });
    }

    if (pathname === '/v1/auth/logout' && request.method === 'POST') {
      const { session } = await authenticate(request);
      await store.revokeSession(session.id);
      return json({ ok: true });
    }

    if (pathname === '/v1/me' && request.method === 'GET') {
      const { user } = await authenticate(request);
      return json(publicUser(user));
    }

    if (pathname === '/v1/github/install' && request.method === 'GET') {
      const { user } = await authenticate(request);
      const state = randomToken(24);
      await store.saveInstallState(state, user.id, now() + STATE_TTL_MS);
      const installUrl = new URL(`https://github.com/apps/${config.githubAppSlug}/installations/new`);
      installUrl.searchParams.set('state', state);
      return redirect(installUrl.toString());
    }

    if (pathname === '/v1/github/setup' && request.method === 'GET') {
      const installationId = url.searchParams.get('installation_id') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const installState = state ? await store.consumeInstallState(state) : undefined;
      if (!installState || installState.expiresAt <= now()) {
        return fail('validation', 'The GitHub App installation state is invalid or expired');
      }
      if (!/^\d+$/.test(installationId)) {
        return fail('validation', 'Invalid installation_id');
      }

      const { accountLogin } = await github.describeInstallation(installationId);
      await store.saveInstallation({
        userId: installState.userId,
        installationId,
        accountLogin,
        createdAt: now(),
      });

      return redirect(`eva://github/connected?installation_id=${encodeURIComponent(installationId)}`);
    }

    if (pathname === '/v1/github/repositories' && request.method === 'GET') {
      const { user } = await authenticate(request);
      const installation = await installationFor(user);
      const repositories = await github.listRepositories(installation.installationId);
      return json({ repositories });
    }

    if (pathname === '/v1/github/pulls' && request.method === 'POST') {
      const { user } = await authenticate(request);
      const installation = await installationFor(user);
      const body = await readJson(request);

      const owner = typeof body.owner === 'string' ? body.owner : '';
      const repo = typeof body.repo === 'string' ? body.repo : '';
      const title = typeof body.title === 'string' ? body.title : '';
      const base = typeof body.base === 'string' ? body.base : '';
      const head = typeof body.head === 'string' ? body.head : '';
      const safeName = /^[A-Za-z0-9_.-]+$/;

      const safeBranch = (value: string) =>
        /^[A-Za-z0-9._/-]+$/.test(value) && !value.includes('..') && !value.includes('//') && !value.startsWith('/') && !value.endsWith('/');

      if (!safeName.test(owner) || !safeName.test(repo)) return fail('validation', 'Invalid repository');
      if (!safeBranch(base) || !safeBranch(head)) return fail('validation', 'Invalid branch name');
      if (!title) return fail('validation', 'title is required');
      if (title.length > 256) return fail('validation', 'title is too long');

      await github.verifyRepositoryAccess(installation.installationId, owner, repo);
      const pr = await github.createPullRequest(installation.installationId, {
        owner,
        repo,
        title,
        ...(typeof body.body === 'string' ? { body: body.body.slice(0, 60_000) } : {}),
        base,
        head,
        ...(typeof body.draft === 'boolean' ? { draft: body.draft } : {}),
      });
      return json(pr);
    }

    const prListMatch = pathname.match(/^\/v1\/github\/pulls\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (prListMatch && request.method === 'GET') {
      const { user } = await authenticate(request);
      const installation = await installationFor(user);
      const [, owner, repo] = prListMatch;
      await github.verifyRepositoryAccess(installation.installationId, owner!, repo!);
      const state = new URL(request.url).searchParams.get('state') ?? 'open';
      const safeState = state === 'closed' || state === 'all' ? state : 'open';
      const pulls = await github.listPullRequests(installation.installationId, {
        owner: owner!,
        repo: repo!,
        state: safeState,
      });
      return json({ pulls });
    }

    const prFilesMatch = pathname.match(/^\/v1\/github\/pulls\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(\d+)\/files$/);
    if (prFilesMatch && request.method === 'GET') {
      const { user } = await authenticate(request);
      const installation = await installationFor(user);
      const [, owner, repo, number] = prFilesMatch;
      await github.verifyRepositoryAccess(installation.installationId, owner!, repo!);
      const files = await github.listPullRequestFiles(installation.installationId, {
        owner: owner!,
        repo: repo!,
        number: Number(number),
      });
      return json({ files });
    }

    const prMatch = pathname.match(/^\/v1\/github\/pulls\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(\d+)$/);
    if (prMatch && request.method === 'GET') {
      const { user } = await authenticate(request);
      const installation = await installationFor(user);
      const [, owner, repo, number] = prMatch;
      await github.verifyRepositoryAccess(installation.installationId, owner!, repo!);
      const pr = await github.getPullRequest(installation.installationId, {
        owner: owner!,
        repo: repo!,
        number: Number(number),
      });
      return json(pr);
    }

    if (pathname === '/v1/github/webhooks' && request.method === 'POST') {
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) return fail('validation', 'Payload too large');

      const signature = request.headers.get('x-hub-signature-256');
      if (!verifyWebhookSignature(raw, signature, config.webhookSecret)) {
        return fail('auth_invalid', 'Invalid webhook signature', 401);
      }

      const deliveryId = request.headers.get('x-github-delivery') ?? '';
      const event = request.headers.get('x-github-event') ?? 'unknown';
      if (!deliveryId) return fail('validation', 'Missing delivery id');

      const isNew = await store.recordWebhook(deliveryId, event);
      if (!isNew) return json({ ok: true, duplicate: true }, 202);

      let payload: any = {};
      try {
        payload = JSON.parse(raw);
      } catch {
        return fail('validation', 'Webhook payload is not JSON');
      }

      if (event === 'installation' && payload.action === 'created') {
        // Linking happens through /v1/github/setup, which carries user state.
      } else if (event === 'installation' && ['deleted', 'suspend'].includes(payload.action)) {
        const id = payload.installation?.id;
        if (id) await store.deleteInstallation(String(id));
      }

      return json({ ok: true }, 202);
    }

    if (pathname === '/v1/account/preferences') {
      const { user } = await authenticate(request);
      if (request.method === 'GET') return json({ preferences: await store.getPreferences(user.id) });
      if (request.method === 'PATCH') {
        const body = await readJson(request);
        const prefs = (body.preferences ?? body) as Record<string, unknown>;
        const json_ = JSON.stringify(prefs);
        if (json_.length > 8_000) return fail('validation', 'Preferences are too large');
        return json({ preferences: await store.setPreferences(user.id, prefs) });
      }
    }

    return fail('not_found', `No route for ${request.method} ${pathname}`);
  }

  function corsHeaders(request: Request): Record<string, string> {
    const origin = request.headers.get('origin');
    if (!origin || config.allowedOrigins.length === 0) {
      return {
        'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
      };
    }
    if (!config.allowedOrigins.includes(origin)) {
      return { vary: 'origin' };
    }
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '600',
      vary: 'origin',
    };
  }

  return async function handle(request: Request): Promise<Response> {
    try {
      const response = await route(request);
      for (const [key, value] of Object.entries(corsHeaders(request))) {
        response.headers.set(key, value);
      }
      return response;
    } catch (error) {
      const eva = EvaError.from(error);
      if (eva.code === 'internal') {
        process.stderr.write(`api error: ${redactString(eva.message)}\n`);
      }
      return fail(eva.code, eva.message);
    }
  };
}

export { verifyWebhookSignature, verifyPkce, safeEqual };
