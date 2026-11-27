// Regression test for a reloaded OAuth start URL. This must run against a real
// PostgreSQL instance because the bug was in the production PgStore upsert.
//
// Run with:
//   EVA_TEST_DATABASE_URL=postgres://eva:eva@127.0.0.1:5433/eva \
//     bun test services/api/src/store/pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PgStore } from './pg.js';

const databaseUrl = process.env.EVA_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('PostgreSQL store', () => {
  const state = `oauth-state-test-${randomUUID()}`;
  let store: PgStore | undefined;

  beforeAll(async () => {
    store = new PgStore(databaseUrl!);
    await store.migrate();
  });

  afterAll(async () => {
    if (!store) return;
    await store.deleteOAuthState(state).catch(() => undefined);
    await store.close();
  });

  test('reuses an OAuth state row when a start URL is reloaded', async () => {
    const firstExpiry = Date.now() + 60_000;
    await store!.saveOAuthState({
      state,
      codeChallenge: 'a'.repeat(43),
      redirectUri: 'eva://auth/callback',
      expiresAt: firstExpiry,
    });

    // Simulate a callback that has already attached a user, then reloading the
    // original start URL with the same state.
    await store!.attachOAuthStateUser(state, 'u_test');
    expect(await store!.getOAuthStateUser(state)).toBe('u_test');

    const refreshedExpiry = Date.now() + 120_000;
    await expect(
      store!.saveOAuthState({
        state,
        codeChallenge: 'b'.repeat(43),
        redirectUri: 'eva://auth/callback',
        expiresAt: refreshedExpiry,
      })
    ).resolves.toBeUndefined();

    expect(await store!.getOAuthState(state)).toMatchObject({
      state,
      codeChallenge: 'b'.repeat(43),
      redirectUri: 'eva://auth/callback',
      expiresAt: refreshedExpiry,
    });

    // A reload must not leave a partial previous callback association behind.
    expect(await store!.getOAuthStateUser(state)).toBeUndefined();
  });
});
