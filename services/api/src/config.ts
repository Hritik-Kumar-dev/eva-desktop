import { readFileSync } from 'node:fs';

export interface ApiConfig {
  port: number;
  publicUrl: string;
  desktopRedirect: string;
  databaseUrl?: string;
  githubOAuthClientId: string;
  githubOAuthClientSecret: string;
  githubAppId: string;
  githubAppPrivateKey: string;
  githubAppSlug: string;
  webhookSecret: string;
  sessionTtlMs: number;
  refreshTtlMs: number;
  allowedOrigins: string[];
  nodeEnv: string;
}

// Accept the PEM inline (with escaped newlines) or a path to a key file that is
// readable by the server process. The key never leaves the backend.
function appPrivateKey(env: NodeJS.ProcessEnv): string {
  const inline = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const path = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  if (path) return readFileSync(path, 'utf8');
  return required('GITHUB_APP_PRIVATE_KEY');
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const publicUrl = (env.EVA_PUBLIC_URL ?? `http://127.0.0.1:${env.PORT ?? '8787'}`).replace(/\/+$/, '');
  return {
    port: Number(env.PORT ?? 8787),
    publicUrl,
    desktopRedirect: env.EVA_DESKTOP_REDIRECT ?? 'eva://auth/callback',
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    githubOAuthClientId: required('GITHUB_OAUTH_CLIENT_ID'),
    githubOAuthClientSecret: required('GITHUB_OAUTH_CLIENT_SECRET'),
    githubAppId: required('GITHUB_APP_ID'),
    githubAppPrivateKey: appPrivateKey(env),
    githubAppSlug: required('GITHUB_APP_SLUG'),
    webhookSecret: required('GITHUB_WEBHOOK_SECRET'),
    sessionTtlMs: Number(env.EVA_SESSION_TTL_MINUTES ?? 60) * 60_000,
    refreshTtlMs: Number(env.EVA_REFRESH_TTL_DAYS ?? 30) * 24 * 60 * 60_000,
    allowedOrigins: (env.EVA_ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
    nodeEnv: env.NODE_ENV ?? 'development',
  };
}

/** Public shape used in logs and health checks; never includes secrets. */
export function describeConfig(config: ApiConfig): Record<string, unknown> {
  return {
    port: config.port,
    publicUrl: config.publicUrl,
    desktopRedirect: config.desktopRedirect,
    database: config.databaseUrl ? 'postgres' : 'none',
    githubAppSlug: config.githubAppSlug,
    nodeEnv: config.nodeEnv,
  };
}
