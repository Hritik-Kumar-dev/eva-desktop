export interface UserRecord {
  id: string;
  githubId: string;
  login: string;
  name?: string;
  avatarUrl?: string;
  createdAt: number;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface SessionRecord {
  id: string;
  userId: string;
  deviceId: string;
  tokenHash: string;
  refreshHash: string;
  expiresAt: number;
  refreshExpiresAt: number;
  revokedAt?: number;
}

export interface InstallationRecord {
  userId: string;
  installationId: string;
  accountLogin: string;
  createdAt: number;
}

export interface ApiStore {
  migrate(): Promise<void>;
  close(): Promise<void>;

  saveOAuthState(input: { state: string; codeChallenge: string; redirectUri: string; expiresAt: number }): Promise<void>;
  getOAuthState(state: string): Promise<{ state: string; codeChallenge: string; redirectUri: string; expiresAt: number } | undefined>;
  deleteOAuthState(state: string): Promise<void>;
  attachOAuthStateUser(state: string, userId: string): Promise<void>;
  getOAuthStateUser(state: string): Promise<string | undefined>;

  saveAuthCode(input: { codeHash: string; state: string; userId: string; expiresAt: number }): Promise<void>;
  consumeAuthCode(codeHash: string): Promise<{ state: string; userId: string; expiresAt: number; usedAt?: number } | undefined>;
  markAuthCodeUsed(codeHash: string): Promise<void>;

  saveInstallState(state: string, userId: string, expiresAt: number): Promise<void>;
  consumeInstallState(state: string): Promise<{ userId: string; expiresAt: number } | undefined>;

  upsertUser(input: { githubId: string; login: string; name?: string; avatarUrl?: string }): Promise<UserRecord>;
  getUser(id: string): Promise<UserRecord | undefined>;
  getUserByGithubId(githubId: string): Promise<UserRecord | undefined>;

  upsertDevice(input: { userId: string; name: string; platform: string }): Promise<DeviceRecord>;
  getDevice(id: string): Promise<DeviceRecord | undefined>;

  createSession(input: SessionRecord): Promise<void>;
  findSessionByTokenHash(hash: string): Promise<SessionRecord | undefined>;
  findSessionByRefreshHash(hash: string): Promise<SessionRecord | undefined>;
  rotateSession(id: string, input: { tokenHash: string; refreshHash: string; expiresAt: number; refreshExpiresAt: number }): Promise<void>;
  revokeSession(id: string): Promise<void>;

  saveInstallation(input: InstallationRecord): Promise<void>;
  getInstallationForUser(userId: string): Promise<InstallationRecord | undefined>;
  deleteInstallation(installationId: string): Promise<void>;

  recordWebhook(deliveryId: string, event: string): Promise<boolean>;

  getPreferences(userId: string): Promise<Record<string, unknown>>;
  setPreferences(userId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class MemoryStore implements ApiStore {
  private users = new Map<string, UserRecord>();
  private devices = new Map<string, DeviceRecord>();
  private sessions = new Map<string, SessionRecord>();
  private oauthStates = new Map<string, { state: string; codeChallenge: string; redirectUri: string; expiresAt: number; userId?: string }>();
  private authCodes = new Map<string, { state: string; userId: string; expiresAt: number; usedAt?: number }>();
  private installStates = new Map<string, { userId: string; expiresAt: number }>();
  private installations = new Map<string, InstallationRecord>();
  private webhooks = new Set<string>();
  private preferences = new Map<string, Record<string, unknown>>();
  private counter = 0;

  async migrate(): Promise<void> {}
  async close(): Promise<void> {}

  async saveOAuthState(input: { state: string; codeChallenge: string; redirectUri: string; expiresAt: number }): Promise<void> {
    this.oauthStates.set(input.state, input);
  }
  async getOAuthState(state: string) {
    const row = this.oauthStates.get(state);
    return row ? { state: row.state, codeChallenge: row.codeChallenge, redirectUri: row.redirectUri, expiresAt: row.expiresAt } : undefined;
  }
  async deleteOAuthState(state: string): Promise<void> {
    this.oauthStates.delete(state);
  }
  async attachOAuthStateUser(state: string, userId: string): Promise<void> {
    const row = this.oauthStates.get(state);
    if (row) this.oauthStates.set(state, { ...row, userId });
  }
  async getOAuthStateUser(state: string): Promise<string | undefined> {
    return this.oauthStates.get(state)?.userId;
  }

  async saveAuthCode(input: { codeHash: string; state: string; userId: string; expiresAt: number }): Promise<void> {
    this.authCodes.set(input.codeHash, input);
  }
  async consumeAuthCode(codeHash: string) {
    const row = this.authCodes.get(codeHash);
    return row ? { ...row } : undefined;
  }
  async markAuthCodeUsed(codeHash: string): Promise<void> {
    const row = this.authCodes.get(codeHash);
    if (row) this.authCodes.set(codeHash, { ...row, usedAt: Date.now() });
  }

  async saveInstallState(state: string, userId: string, expiresAt: number): Promise<void> {
    this.installStates.set(state, { userId, expiresAt });
  }
  async consumeInstallState(state: string) {
    const row = this.installStates.get(state);
    if (!row) return undefined;
    this.installStates.delete(state);
    return row;
  }

  async upsertUser(input: { githubId: string; login: string; name?: string; avatarUrl?: string }): Promise<UserRecord> {
    const existing = await this.getUserByGithubId(input.githubId);
    const record: UserRecord = {
      id: existing?.id ?? `u_${++this.counter}`,
      githubId: input.githubId,
      login: input.login,
      ...(input.name ? { name: input.name } : {}),
      ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    this.users.set(record.id, record);
    return record;
  }
  async getUser(id: string): Promise<UserRecord | undefined> {
    return this.users.get(id);
  }
  async getUserByGithubId(githubId: string): Promise<UserRecord | undefined> {
    return [...this.users.values()].find((user) => user.githubId === githubId);
  }

  async upsertDevice(input: { userId: string; name: string; platform: string }): Promise<DeviceRecord> {
    const existing = [...this.devices.values()].find(
      (device) => device.userId === input.userId && device.name === input.name && device.platform === input.platform
    );
    const record: DeviceRecord = {
      id: existing?.id ?? `d_${++this.counter}`,
      userId: input.userId,
      name: input.name,
      platform: input.platform,
      createdAt: existing?.createdAt ?? Date.now(),
      lastSeenAt: Date.now(),
    };
    this.devices.set(record.id, record);
    return record;
  }
  async getDevice(id: string): Promise<DeviceRecord | undefined> {
    return this.devices.get(id);
  }

  async createSession(input: SessionRecord): Promise<void> {
    this.sessions.set(input.id, input);
  }
  async findSessionByTokenHash(hash: string) {
    return [...this.sessions.values()].find((session) => session.tokenHash === hash);
  }
  async findSessionByRefreshHash(hash: string) {
    return [...this.sessions.values()].find((session) => session.refreshHash === hash);
  }
  async rotateSession(id: string, input: { tokenHash: string; refreshHash: string; expiresAt: number; refreshExpiresAt: number }): Promise<void> {
    const session = this.sessions.get(id);
    if (session) this.sessions.set(id, { ...session, ...input });
  }
  async revokeSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) this.sessions.set(id, { ...session, revokedAt: Date.now() });
  }

  async saveInstallation(input: InstallationRecord): Promise<void> {
    this.installations.set(input.userId, input);
  }
  async getInstallationForUser(userId: string) {
    return this.installations.get(userId);
  }
  async deleteInstallation(installationId: string): Promise<void> {
    for (const [userId, record] of this.installations) {
      if (record.installationId === installationId) this.installations.delete(userId);
    }
  }

  async recordWebhook(deliveryId: string): Promise<boolean> {
    if (this.webhooks.has(deliveryId)) return false;
    this.webhooks.add(deliveryId);
    return true;
  }

  async getPreferences(userId: string): Promise<Record<string, unknown>> {
    return this.preferences.get(userId) ?? {};
  }
  async setPreferences(userId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const next = { ...(this.preferences.get(userId) ?? {}), ...patch };
    this.preferences.set(userId, next);
    return next;
  }
}
