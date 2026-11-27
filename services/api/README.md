# Eva account service

Small, self-hostable service for Eva accounts and GitHub integration. It does **not** execute coding tasks, store repositories, conversations or AI provider keys.

## Responsibilities

- GitHub OAuth login with PKCE (S256) and `state` validation.
- Eva accounts, desktop device registration, rotating sessions and refresh tokens.
- Eva GitHub App installation bookkeeping and repository listing.
- Pull request creation/status and GitHub webhooks.
- Optional account preferences (non-secret only).

## Run locally

```bash
cp .env.example .env
# fill GITHUB_OAUTH_* and GITHUB_APP_* (see docs/OAUTH_SETUP.md and docs/GITHUB_APP_SETUP.md)
bun run api
```

The server requires PostgreSQL through `DATABASE_URL` and refuses to start without it. The test suite uses an in-memory store instead; there is no in-memory mode for the running server.

With PostgreSQL:

```bash
docker compose up -d db
DATABASE_URL=postgres://eva:eva@127.0.0.1:5432/eva bun run api
```

If port 5432 is already in use, publish the database elsewhere:

```bash
EVA_DB_PORT=5433 docker compose up -d db
DATABASE_URL=postgres://eva:eva@127.0.0.1:5433/eva bun run api
```

Or run the whole stack: `docker compose up --build`. Migrations are applied automatically on startup (`services/api/src/store/pg.ts`).

### Tests

The unit suite uses an in-memory store. The PostgreSQL store has a separate regression test for reloading OAuth state; point it at a disposable database:

```bash
EVA_TEST_DATABASE_URL=postgres://eva:eva@127.0.0.1:5433/eva bun test services/api/src/store/pg.test.ts
```

The test is skipped when `EVA_TEST_DATABASE_URL` is not set.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` | Liveness and non-secret configuration summary |
| GET | `/v1/auth/github/start` | Begin OAuth; returns authorize URL and state |
| GET | `/v1/auth/github/callback` | GitHub callback; redirects to `eva://auth/callback?code=…&state=…` |
| POST | `/v1/auth/exchange` | Exchange one-time code + PKCE verifier for tokens |
| POST | `/v1/auth/refresh` | Rotate access/refresh tokens |
| POST | `/v1/auth/logout` | Revoke the current session |
| GET | `/v1/me` | Authenticated account profile |
| GET | `/v1/github/install` | GitHub App installation URL |
| GET | `/v1/github/setup` | GitHub App setup callback; binds installation to the account |
| GET | `/v1/github/repositories` | Repositories visible to the installation |
| POST | `/v1/github/pulls` | Create a pull request for a verified installation |
| GET | `/v1/github/pulls/:owner/:repo/:number` | Pull request state and checks |
| POST | `/v1/github/webhooks` | HMAC-verified GitHub webhooks |
| GET/PUT | `/v1/account/preferences` | Non-secret account preferences |

Access tokens are sent as `Authorization: Bearer <token>` and expire after `EVA_SESSION_TTL_MINUTES`. Refresh tokens rotate on every use.

## Security notes

- The GitHub App private key is read only from `GITHUB_APP_PRIVATE_KEY`; it is never sent to clients.
- Webhook signatures are verified against `GITHUB_WEBHOOK_SECRET` and deliveries are deduplicated by delivery id.
- Responses never include provider keys or GitHub access tokens.
- Deploy behind TLS. `EVA_ALLOWED_ORIGINS` is only needed if a browser client calls the API; the desktop app is not a browser origin.
