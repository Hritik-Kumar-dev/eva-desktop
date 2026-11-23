// Server entry point. Requires PostgreSQL for persistence and a configured
// GitHub OAuth App + GitHub App.

import { GitHubApp } from '@eva/github';
import { loadConfig, describeConfig } from './config.js';
import { createApiHandler } from './routes.js';
import { PgStore } from './store/pg.js';
import { RealGitHubService } from './github.js';
import { redactString } from '@eva/shared';

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required. See services/api/README.md for setup.');
  }

  const store = new PgStore(config.databaseUrl);
  await store.migrate();

  const app = new GitHubApp({
    appId: config.githubAppId,
    privateKey: config.githubAppPrivateKey,
  });
  const github = new RealGitHubService({
    clientId: config.githubOAuthClientId,
    clientSecret: config.githubOAuthClientSecret,
    app,
  });

  const handle = createApiHandler({ config, store, github });

  const server = Bun.serve({
    port: config.port,
    hostname: '0.0.0.0',
    fetch: handle,
    error(error) {
      process.stderr.write(`unhandled: ${redactString(String(error))}\n`);
      return new Response(JSON.stringify({ error: { code: 'internal', message: 'Internal error' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  process.stderr.write(`eva-api listening on :${server.port} ${JSON.stringify(describeConfig(config))}\n`);

  const shutdown = async () => {
    server.stop();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((error) => {
  process.stderr.write(`eva-api failed to start: ${redactString(String(error))}\n`);
  process.exit(1);
});
