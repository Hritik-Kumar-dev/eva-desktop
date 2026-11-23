# Implementation status

Last updated: 2026-11-24

This file records what is implemented and **actually verified**, and what is not. It is updated as the project evolves.

## Verification summary

| Check | Command | Result |
| --- | --- | --- |
| Unit/integration tests | `bun test packages apps services` | **139 pass, 0 fail** (10 files, 306 assertions, 2.76 s) |
| TypeScript | `bun run check-types` | clean |
| Desktop frontend build | `bun run --cwd apps/desktop build` | `tsc` clean, Vite build succeeds |
| Rust shell | `cargo check` in `apps/desktop/src-tauri` | clean |
| Compiled runtime sidecar | `bun run runtime:build` then NDJSON smoke test | starts, emits `runtime.ready`, answers `runtime.health`, `provider.list`, `workspace.list` |
| Local model end-to-end | `bun run scripts/smoke-local-model.ts lfm2.5:latest` | passed: used `list_files` + `read_file`, answered "Demo Project" from the repo |
| Desktop GUI smoke test | launched under Xvfb/X11 with Vite and the compiled sidecar | window renders; onboarding Welcome → Auth works; IPC established; sidecar kill/restart recovered twice |
| Tauri bundle | — | **not built**; `cargo check` only |
| Live GitHub OAuth / App | — | **not run**; no real client credentials/private key configured |
| PostgreSQL store | — | **not run**; no PostgreSQL server available here (route tests use the in-memory store) |
| Linux keyring | — | **not run**; `secret-tool` is unavailable here. Runtime logs a warning and continues without persistent secrets |

## Desktop smoke test (2026-11-24)

Built with `cargo build` and launched against the Vite dev server on an isolated Xvfb display, with the compiled sidecar served from the resource path (`target/debug/binaries/eva-runtime`).

Verified:

- Window maps at 1180×780; onboarding welcome screen renders with the dark theme.
- Continue → GitHub auth step renders; the runtime answers `runtime.hello`/`settings.get`/`auth.status` over the Tauri bridge.
- Killing the sidecar is detected; the shell respawns it (twice) and the renderer shows “The local runtime was restarted.”
- Production frontend build (`tsc` + Vite) and desktop typecheck pass after the fixes.

Found and fixed during this test:

- `runtime_rpc` invoked with the wrong argument shape, so every RPC failed with “missing required key request”. The renderer now sends `{ request: { method, params } }`.
- “Skip setup” bypassed nothing (auth is mandatory) and acted as a dead control; removed.
- GitHub sign-in could wait forever if the browser did not open or the user aborted. Added **Cancel sign-in**, a browser-open timeout, and a runtime-restart resync (re-bootstrap, clear busy/streaming).

## Phases

| Phase | State | Notes |
| --- | --- | --- |
| 0 — Audit | Done | `PROJECT_AUDIT.md`, `ARCHITECTURE.md`, `MIGRATION_PLAN.md`, `SECURITY_MODEL.md` |
| 1 — Eva Core | Done | shared protocol, permissions, providers, tools, agent loop, database, GitHub App client, runtime, CLI |
| 2 — Desktop foundation | Implemented, compiled, not launched | Tauri 2 shell + React UI + supervised sidecar + IPC + streaming + health/restart |
| 3 — Auth and onboarding | Implemented, tests pass; live blocked | OAuth PKCE + accounts + devices + sessions; 8-step onboarding UI |
| 4 — Coding agent | Done locally | workspace containment, fs/search/patch/command tools, approvals, tests |
| 5 — GitHub workflow | Implemented; live blocked | local git tools with push verification, PR create/status, checks, webhooks |
| 6 — Voice | Not started | architecture leaves room; no audio code yet |
| 7 — Desktop perception | Not started | no screen capture/AT-SPI/OCR code yet |
| 8 — Packaging | Configured, not built | icon set, deb/appimage config, sidecar build script, docs |

## What was built

### `packages/shared`
Versioned JSON-RPC protocol (v1) with zod schemas for every method and event, typed `EvaError` with categories and recovery hints, redaction helpers. Both directions are validated.

### `packages/permissions`
Workspace boundary resolution using `realpath` and nearest existing ancestor, sensitive-path denylist, policy matrix (read / modify / high-impact), destructive command detection, approval store with SHA-256 action fingerprints, TTL and single use.

### `packages/providers`
OpenAI-compatible, Anthropic, Gemini and native Ollama adapters; SSE and NDJSON parsing; deterministic model router (main/fast/vision/embedding) that never silently selects a disabled cloud provider.

### `packages/tools`
21 tools: `list_files`, `read_file`, `search_code`, `write_file`, `apply_patch` (exact-text, no fuzz), `delete_file`, `run_command` (argv spawn, no shell, env allowlist, process-group kill, timeout/cancel, output caps), `get_workspace_info`, `git_status/diff/log/create_branch/checkout/stage/commit/push`, `github_list_repositories`, `github_create_pr`. Every tool has a schema, category and escalation rule.

### `packages/agent`
Provider-agnostic loop with streaming, tool calls, approval gate, cancellation, verification retries and a system prompt that injects `AGENTS.md` and memories.

### `packages/runtime`
`LocalExecutor`, workspace manager, `secret-tool` secret store (with explicit degraded mode), GitHub bridge, `EvaRuntime` RPC handler, `main.ts` NDJSON stdio loop. No listening socket.

### `packages/database`
SQLite migrations (11 tables: workspaces, conversations, messages, tasks, task events, approvals, providers, model roles, memories, preferences, connected repositories) with foreign keys and indexes, plus repositories for each.

### `packages/github`
GitHub App JWT (RS256), installation-token cache, installation/repository/PR/check APIs, repository-access verification, `EvaApiClient`.

### `apps/cli`
`eva chat`, `eva inspect`, `eva doctor` over the same core. `inspect --json` verified. The legacy CLI in `../eva-agent` was not modified.

### `apps/desktop`
Tauri 2 shell: sidecar supervisor (spawn, NDJSON routing, 180 s RPC timeout, crash detection, ≤3 restarts, pending-call failure, clean shutdown), `runtime_rpc`/`runtime_status` commands, deep-link forwarding to `auth.complete`. Capabilities allow only core defaults, opener, dialog and deep-link. React UI: onboarding, chat with streaming/tool activity/approvals, projects, tasks, GitHub, settings (providers, roles, autonomy, API URL, account).

### `services/api`
Config, PKCE/HMAC crypto, in-memory and PostgreSQL stores, GitHub OAuth + App service, routes for login/exchange/refresh/logout/me/install/setup/repos/PR creation/PR status/webhooks/preferences, Bun server, Dockerfile, compose file.

## Known limitations

1. **Live integrations are unverified.** Real GitHub OAuth, App installation, pull requests and PostgreSQL need credentials/servers that were not available. Integration tests use fakes; they prove the logic, not the live GitHub contract.
2. **Keyring unavailable here.** `secret-tool` is missing in this environment, so provider keys and the refresh token cannot persist. The runtime reports this instead of writing plaintext.
3. **Desktop verified only under Xvfb/X11.** Window creation, onboarding, IPC and runtime restart work, but GNOME Wayland rendering, the real `eva://` deep-link round trip and post-login views were not exercised (no GitHub credentials/API). Onboarding therefore stops at the auth step in this environment.
4. **No release bundle produced.** `tauri build`/AppImage/deb were not run; packaging is configured and documented.
5. **Voice and desktop perception are not implemented.** No microphone, wake word, STT/TTS, screen capture, AT-SPI or OCR code exists yet. No fake controls are shown for them.
6. **No auto-update.** Reinstall to upgrade.
7. **No React component tests.** UI behavior is covered by types and manual review only.
8. **SQLite is single-process.** The runtime assumes one instance per data directory; no locking between multiple Eva windows.
9. **Git pushes use the user's ambient credentials.** Eva does not manage Git credentials; failures surface as Git errors.

## Next steps

1. Supplied credentials + PostgreSQL: run the live OAuth/App flow, install the App, create a real PR, and verify the webhook path.
2. Launch `bun run desktop:tauri:dev` on Ubuntu GNOME Wayland and fix UI/deep-link issues found there.
3. Produce and test the `.deb`/AppImage; add a signed updater.
4. Add React tests for approval and onboarding state machines.
5. Phase 6 voice (push-to-talk first) and Phase 7 perception, without changing the agent core.
