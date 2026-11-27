// PostgreSQL store for the Eva account service.
//
// The schema deliberately contains no source code, no conversation content, no
// AI provider keys and no local paths.

import { Pool } from 'pg';
import type {
  ApiStore,
  DeviceRecord,
  InstallationRecord,
  SessionRecord,
  UserRecord,
} from './types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id TEXT UNIQUE NOT NULL,
  login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  UNIQUE (user_id, name, platform)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  refresh_hash TEXT UNIQUE NOT NULL,
  expires_at BIGINT NOT NULL,
  refresh_expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  user_id TEXT,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);

CREATE TABLE IF NOT EXISTS install_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_installations (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  installation_id TEXT UNIQUE NOT NULL,
  account_login TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_events (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  received_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL
);
`;

function rowToUser(row: any): UserRecord {
  return {
    id: row.id,
    githubId: row.github_id,
    login: row.login,
    ...(row.name ? { name: row.name } : {}),
    ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
    createdAt: Number(row.created_at),
  };
}

function rowToDevice(row: any): DeviceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
  };
}

function rowToSession(row: any): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    deviceId: row.device_id,
    tokenHash: row.token_hash,
    refreshHash: row.refresh_hash,
    expiresAt: Number(row.expires_at),
    refreshExpiresAt: Number(row.refresh_expires_at),
    ...(row.revoked_at ? { revokedAt: Number(row.revoked_at) } : {}),
  };
}

export class PgStore implements ApiStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
  }

  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async saveOAuthState(input: { state: string; codeChallenge: string; redirectUri: string; expiresAt: number }): Promise<void> {
    // Reloading the start URL must not fail with a duplicate state; refresh the
    // PKCE challenge and expiry while clearing any partial callback association.
    await this.pool.query(
      `INSERT INTO oauth_states (state, code_challenge, redirect_uri, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (state) DO UPDATE SET
         code_challenge = excluded.code_challenge,
         redirect_uri = excluded.redirect_uri,
         expires_at = excluded.expires_at,
         user_id = NULL`,
      [input.state, input.codeChallenge, input.redirectUri, input.expiresAt]
    );
  }

  async getOAuthState(state: string) {
    const { rows } = await this.pool.query('SELECT * FROM oauth_states WHERE state = $1', [state]);
    const row = rows[0];
    return row
      ? {
          state: row.state,
          codeChallenge: row.code_challenge,
          redirectUri: row.redirect_uri,
          expiresAt: Number(row.expires_at),
        }
      : undefined;
  }

  async deleteOAuthState(state: string): Promise<void> {
    await this.pool.query('DELETE FROM oauth_states WHERE state = $1', [state]);
  }

  async attachOAuthStateUser(state: string, userId: string): Promise<void> {
    await this.pool.query('UPDATE oauth_states SET user_id = $2 WHERE state = $1', [state, userId]);
  }

  async getOAuthStateUser(state: string): Promise<string | undefined> {
    const { rows } = await this.pool.query('SELECT user_id FROM oauth_states WHERE state = $1', [state]);
    return rows[0]?.user_id ?? undefined;
  }

  async saveAuthCode(input: { codeHash: string; state: string; userId: string; expiresAt: number }): Promise<void> {
    await this.pool.query('INSERT INTO auth_codes (code_hash, state, user_id, expires_at) VALUES ($1, $2, $3, $4)', [
      input.codeHash,
      input.state,
      input.userId,
      input.expiresAt,
    ]);
  }

  async consumeAuthCode(codeHash: string) {
    const { rows } = await this.pool.query('SELECT * FROM auth_codes WHERE code_hash = $1', [codeHash]);
    const row = rows[0];
    return row
      ? {
          state: row.state,
          userId: row.user_id,
          expiresAt: Number(row.expires_at),
          ...(row.used_at ? { usedAt: Number(row.used_at) } : {}),
        }
      : undefined;
  }

  async markAuthCodeUsed(codeHash: string): Promise<void> {
    await this.pool.query('UPDATE auth_codes SET used_at = $2 WHERE code_hash = $1', [codeHash, Date.now()]);
  }

  async saveInstallState(state: string, userId: string, expiresAt: number): Promise<void> {
    await this.pool.query('INSERT INTO install_states (state, user_id, expires_at) VALUES ($1, $2, $3)', [state, userId, expiresAt]);
  }

  async consumeInstallState(state: string) {
    const { rows } = await this.pool.query(
      'DELETE FROM install_states WHERE state = $1 RETURNING user_id, expires_at',
      [state]
    );
    const row = rows[0];
    return row ? { userId: row.user_id, expiresAt: Number(row.expires_at) } : undefined;
  }

  async upsertUser(input: { githubId: string; login: string; name?: string; avatarUrl?: string }): Promise<UserRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO users (id, github_id, login, name, avatar_url, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url
       RETURNING *`,
      [`u_${input.githubId}`, input.githubId, input.login, input.name ?? null, input.avatarUrl ?? null, Date.now()]
    );
    return rowToUser(rows[0]);
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] ? rowToUser(rows[0]) : undefined;
  }

  async getUserByGithubId(githubId: string): Promise<UserRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE github_id = $1', [githubId]);
    return rows[0] ? rowToUser(rows[0]) : undefined;
  }

  async upsertDevice(input: { userId: string; name: string; platform: string }): Promise<DeviceRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO devices (id, user_id, name, platform, created_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (user_id, name, platform) DO UPDATE SET last_seen_at = excluded.last_seen_at
       RETURNING *`,
      [`d_${input.userId}_${Buffer.from(`${input.name}:${input.platform}`).toString('hex').slice(0, 24)}`, input.userId, input.name, input.platform, Date.now()]
    );
    return rowToDevice(rows[0]);
  }

  async getDevice(id: string): Promise<DeviceRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM devices WHERE id = $1', [id]);
    return rows[0] ? rowToDevice(rows[0]) : undefined;
  }

  async createSession(input: SessionRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO sessions (id, user_id, device_id, token_hash, refresh_hash, expires_at, refresh_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [input.id, input.userId, input.deviceId, input.tokenHash, input.refreshHash, input.expiresAt, input.refreshExpiresAt]
    );
  }

  async findSessionByTokenHash(hash: string) {
    const { rows } = await this.pool.query('SELECT * FROM sessions WHERE token_hash = $1', [hash]);
    return rows[0] ? rowToSession(rows[0]) : undefined;
  }

  async findSessionByRefreshHash(hash: string) {
    const { rows } = await this.pool.query('SELECT * FROM sessions WHERE refresh_hash = $1', [hash]);
    return rows[0] ? rowToSession(rows[0]) : undefined;
  }

  async rotateSession(id: string, input: { tokenHash: string; refreshHash: string; expiresAt: number; refreshExpiresAt: number }): Promise<void> {
    await this.pool.query(
      'UPDATE sessions SET token_hash = $2, refresh_hash = $3, expires_at = $4, refresh_expires_at = $5 WHERE id = $1',
      [id, input.tokenHash, input.refreshHash, input.expiresAt, input.refreshExpiresAt]
    );
  }

  async revokeSession(id: string): Promise<void> {
    await this.pool.query('UPDATE sessions SET revoked_at = $2 WHERE id = $1', [id, Date.now()]);
  }

  async saveInstallation(input: InstallationRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO github_installations (user_id, installation_id, account_login, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET installation_id = excluded.installation_id, account_login = excluded.account_login`,
      [input.userId, input.installationId, input.accountLogin, input.createdAt]
    );
  }

  async getInstallationForUser(userId: string): Promise<InstallationRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM github_installations WHERE user_id = $1', [userId]);
    const row = rows[0];
    return row
      ? {
          userId: row.user_id,
          installationId: row.installation_id,
          accountLogin: row.account_login,
          createdAt: Number(row.created_at),
        }
      : undefined;
  }

  async deleteInstallation(installationId: string): Promise<void> {
    await this.pool.query('DELETE FROM github_installations WHERE installation_id = $1', [installationId]);
  }

  async recordWebhook(deliveryId: string, event: string): Promise<boolean> {
    const result = await this.pool.query(
      'INSERT INTO webhook_events (delivery_id, event, received_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [deliveryId, event, Date.now()]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getPreferences(userId: string): Promise<Record<string, unknown>> {
    const { rows } = await this.pool.query('SELECT data FROM account_preferences WHERE user_id = $1', [userId]);
    return (rows[0]?.data as Record<string, unknown>) ?? {};
  }

  async setPreferences(userId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { rows } = await this.pool.query(
      `INSERT INTO account_preferences (user_id, data, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (user_id) DO UPDATE SET data = account_preferences.data || excluded.data, updated_at = excluded.updated_at
       RETURNING data`,
      [userId, JSON.stringify(patch), Date.now()]
    );
    return (rows[0]?.data as Record<string, unknown>) ?? {};
  }
}
