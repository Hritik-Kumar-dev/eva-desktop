# Eva account service. This image serves accounts, GitHub OAuth and the GitHub App
# only — it never runs coding tasks and never stores source code or API keys.
FROM oven/bun:1 AS base
WORKDIR /app

# Manifests first so dependency installation is cached.
COPY package.json bun.lock* tsconfig.json ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY packages packages
COPY services/api/package.json services/api/package.json

RUN bun install --frozen-lockfile

COPY services/api services/api

ENV NODE_ENV=production
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["sh", "-c", "bun -e \"fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))\""]

CMD ["bun", "run", "services/api/src/server.ts"]
