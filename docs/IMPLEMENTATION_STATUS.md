# Implementation status

Last updated: 2026-11-28

This file records what is implemented and **actually verified**, and what is not. It is updated as the project evolves.

## Voice, integrations, and project continuity (2026-11-28)

Implemented:
- Full-access mode with explicit tool approval bypass and cross-project filesystem/command access, within normal OS permissions.
- Project-grouped chats, responsive project cards, selected-conversation restoration, provider-neutral tool checkpoints, bounded prompt history and searchable complete conversation archives.
- A real embedded Chromium viewport shared with agent browser tools, project tabs, persistent browser profile, interactive keyboard/mouse input and downloads.
- Real PTY terminals, reused per project while navigating, and a live inline diff panel covering command/terminal edits as well as tool edits.
- Configurable stdio/Streamable HTTP/SSE MCP clients, keyring secrets, tool discovery, enable/disable/reconnect/remove controls.
- Local multilingual Whisper transcription and Piper speech, configured-provider API transcription and speech, optional fallback, spoken replies and permission prompts, voice approval responses, cancellation and per-project drafts.
- Configurable global voice shortcut: compositor-owned GNOME binding (including Wayland), native X11 shortcut, and a single-instance `--voice-toggle` entry point. Microphone capture runs in the runtime while the window is minimized.

Verified: 200 tests pass (including voice tests), 3 PostgreSQL tests skipped; TypeScript, Vite build, Rust check and compiled runtime build pass. Real PTY input/resize/reuse, Chromium navigation/rendering/form interaction, project-tab isolation, stdio MCP tool execution and keyring separation, restart context and approval policy have automated coverage. `scripts/smoke-voice.ts` generated a sample with Piper and successfully transcribed and played speech using **both local models and the configured OpenAI API**. Local setup pins PyAV 16.0.1 to avoid an incompatible newer API. On the running GNOME app, Ctrl+Space was registered and its single-instance command started microphone recording while the window was minimized; cancelling stopped capture and removed the clip. A physical keyboard press was not synthesized on Wayland.

Current limitations: non-GNOME Wayland needs a system keyboard binding; local voice downloads require internet once; API voice needs compatible speech endpoints; Piper's installed default voice is English; browser automation uses a headless Chromium viewport and websites may restrict automation; interactive MCP OAuth is not implemented. No new webhook, AppImage install, or native whole-desktop perception verification was performed.

## Harness cleanup (2026-11-28)

- Replaced the seven-step onboarding flow with provider/model setup. GitHub is optional; local startup does not wait for GitHub restoration, and Ollama does not require a keyring.
- Simplified navigation and chat, removed the duplicate chat file/change sidebars and suggestion cards, and retained the workbench, source control, history, worktrees, and GitHub views.
- Extracted the conversation reducer for regression testing. Background conversations retain streaming text, tool activity and edits; events cannot leak into another chat in the same workspace. Reconnecting restores active tasks and pending approvals.
- Serialized tasks per workspace while retaining concurrency across separate workspaces. Runtime shutdown waits for task cancellation before closing SQLite; startup marks interrupted tasks cancelled.
- Verification understands command/argv inputs and requires passing checks after the final edit. Empty and output-truncated model responses fail visibly. Unverified work is labeled accordingly.
- Rejecting an edit checks current file contents, refuses restore during a task, and never recursively deletes a directory in place of a file.
- Type checking now includes the renderer. Debug builds run source rather than stale bundled sidecars. Development uses port 1420 to avoid the usual Vite port collision.

Current checks: 189 tests pass, 3 PostgreSQL tests skipped; TypeScript and frontend build pass. Rust development build and the compiled sidecar were exercised. The installed Ollama `lfm2.5:latest` successfully used `list_files` and `read_file` and answered with the fixture's project name. Native desktop startup and runtime restart were exercised on Wayland, with fresh-install onboarding, local provider setup, chat submission, history navigation, and cancellation exercised under Xvfb. No new GitHub PR or deployment was created during this verification.

The older verification notes below describe the 2026-11-24 implementation and its historical login-required onboarding.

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
| Packaged Wayland login | `.deb` extracted, launched on GNOME Wayland, real OAuth + packaged `eva://` handler | **pass**: Step 1 → Step 2 with an authenticated session; `auth.user` persisted locally; keyring warning shown |
| Tauri shell link | `cargo build` and `tauri build --bundles deb` | debug binary links and runs; release `.deb` built and installed system-wide |
| Live GitHub OAuth | fresh App via manifest, browser authorization, PKCE exchange | **pass**: session + refresh issued for `Hritik-Kumar-dev`; `/v1/me` 200 |
| Live GitHub App | install through `/v1/github/install`, setup binding | **pass**: installation bound, 75 repositories visible |
| Live pull request | pushed branch + `POST /v1/github/pulls` | **pass**: PR #1 created, status `open`, `mergeable: true` |
| PostgreSQL store | `postgres:16-alpine` container, API migrations | **pass**: migrations and all live routes used PostgreSQL |
| Deep-link forwarding | second process launched with a fake `eva://` URL | **pass**: exited in 47 ms; first instance processed the URL and rejected the unknown state |
| Linux keyring | system `libsecret-tools`, real Secret Service | **pass**: refresh token stored; login restored after restart with no warning |
| System `.deb` + deep link | `dpkg -i` system install, default data dir, installed `eva://` handler | **pass**: login completed through `xdg-open`; restart restored Step 2 from the keyring |
| Local onboarding + first chat | installed app, Ollama `lfm2.5:latest`, `harvey` workspace | **pass**: main/fast roles set to Ollama; `list_files` ran; task completed with no file changes |
| Approval-gated edit + verification | installed app, OpenAI `gpt-4.1`, Strict autonomy, `harvey` workspace | **pass**: `write_file` and `cat` each required approval; both approved; output was `approval test passed.` |
| OpenAI model + tool use | installed app, OpenAI `gpt-4.1`, `harvey` workspace | **pass**: read `README.md` and `package.json`; completed in ~3 s with an accurate three-bullet summary |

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

## Live GitHub verification (2026-11-24)

A fresh GitHub App (`eva-desktop-hritik`, ID 5893297) was created through GitHub's App manifest flow, with contents/PR write and checks read permissions, OAuth callback and setup URLs pointing at the local API. Credentials were written to the gitignored `eva-desktop/.env` (mode 600) and `~/.config/eva/github-app.pem` (mode 600); none were committed.

Flow actually exercised:

1. OAuth start → GitHub authorize → API callback (PKCE S256, single-use code) → `/v1/auth/exchange` → `/v1/me`.
2. `GET /v1/github/install` → GitHub install → `/v1/github/setup` bound the installation to the account.
3. `GET /v1/github/repositories` returned the installation's repositories.
4. Local branch `eva/live-pr-check` with one doc commit, pushed to GitHub.
5. `POST /v1/github/pulls` created [PR #1](https://github.com/Hritik-Kumar-dev/eva-desktop/pull/1); `GET /v1/github/pulls/.../1` returned `open`, `mergeable: true`, 0 checks.

The OAuth return used a local capture endpoint for this test because the desktop deep-link handler is only registered by a packaged install. Desktop deep-link forwarding itself was verified separately by launching a second process with a fake callback URL; the running app received it through `tauri-plugin-single-instance` and reported the expected unknown-state error.

Found and fixed during this test:

- Linux deep links would have launched a second app process and never reached the running window. Added `tauri-plugin-single-instance` with the `deep-link` feature, registered first.
- The API docs claimed an in-memory server mode; the server actually requires `DATABASE_URL`. Docs, `.env.example` and Compose now state the real requirement and expose the database port for host runs.

## Packaged Wayland login (2026-11-24)

Built `Eva_0.1.0_amd64.deb`, extracted it to `/tmp/eva-pkg`, and registered a user-level `eva://` handler pointing at the packaged binary (no system install; sudo was unavailable). The app ran natively on GNOME Wayland, resolved its bundled runtime from `/usr/lib/Eva/binaries/eva-runtime`, and rendered onboarding through AT-SPI.

Flow exercised:

1. AT-SPI activated **Continue** and **Continue with GitHub** in the packaged app.
2. The app opened the API's OAuth start; GitHub authorized the App and redirected to the API callback.
3. The callback's one-time code/state was delivered to the packaged `eva://` handler with `xdg-open`; single-instance forwarded it to the running window.
4. `auth.complete` exchanged the code, persisted `auth.user` in SQLite, and the UI advanced to **Step 2 · Connect an AI provider**.

Chrome's “Open Eva (packaged)?” external-protocol prompt cannot be clicked by the available Wayland input tools (`wtype` is unsupported by GNOME, `ydotool` needs a root daemon), so the test used a localhost capture redirect and invoked the registered scheme handler directly. The packaged handler, single-instance forwarding, token exchange and UI transition were all real.

Found and fixed:

- **Keyring failure broke a successful login.** `auth.complete` threw while storing the refresh token, so no `auth.state` was emitted. It now keeps the session for the run, warns the user, and continues.
- **The desktop redirect was hardcoded** to `eva://auth/callback`, so a self-hosted or test redirect was rejected by the API. The runtime now uses `EVA_DESKTOP_REDIRECT` (option or env, same default).

After installing `secret-tool` from `libsecret-tools` into `~/.local/bin`, the login stored `auth.refresh` in gnome-keyring. Relaunching the packaged app with the normal `eva://` configuration restored Step 2 with no keyring warning, confirming session persistence across restarts.

## System install and deep-link callback (2026-11-24)

Installed the `.deb` system-wide with `dpkg` (through the desktop polkit prompt). `libsecret-tools` is now also installed system-wide; the package's declared dependency pulls it in on a normal `apt` install.

The first installed desktop entry used `Exec=eva-desktop`, so the URL argument was dropped and `xdg-open eva://...` only launched a second process. Added `apps/desktop/src-tauri/eva.desktop` and wired it through `bundle.linux.deb.desktopTemplate`; the generated entry now uses `Exec=eva-desktop %u`. Rebuilt and reinstalled the `.deb`.

Verified with the default data directory (`~/.local/share/dev.eva.desktop`) and no test overrides:

1. Fresh login reached GitHub and captured the callback on a local endpoint (Chrome's external-protocol prompt cannot be automated on this host).
2. `xdg-open "eva://auth/callback?..."` used the installed `Eva.desktop` handler; single-instance forwarded the URL to the running window.
3. The UI advanced to **Step 2 · Connect an AI provider**, no keyring warning appeared, and `auth.refresh` was stored (43 bytes).
4. After closing Eva, restarting the API with the default `eva://auth/callback` redirect and relaunching the installed app restored Step 2 with `auth.user` intact.

## Phases

| Phase | State | Notes |
| --- | --- | --- |
| 0 — Audit | Done | `PROJECT_AUDIT.md`, `ARCHITECTURE.md`, `MIGRATION_PLAN.md`, `SECURITY_MODEL.md` |
| 1 — Eva Core | Done | shared protocol, permissions, providers, tools, agent loop, database, GitHub App client, runtime, CLI |
| 2 — Desktop foundation | Implemented and smoke-tested | Tauri 2 shell + React UI + supervised sidecar + IPC + streaming + health/restart |
| 3 — Auth and onboarding | Live OAuth verified in the packaged app | OAuth PKCE + accounts + devices + sessions; 8-step onboarding UI; provider setup not completed |
| 4 — Coding agent | Done locally | workspace containment, fs/search/patch/command tools, approvals, tests |
| 5 — GitHub workflow | Live PR verified | local git tools with push verification, PR create/status, checks; webhooks implemented but not exercised |
| 6 — Voice | Implemented and live-tested | local + API speech, global toggle, spoken replies/approvals |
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
24 tools: `list_files`, `read_file`, `search_code`, `write_file`, `apply_patch` (exact-text, no fuzz), `delete_file`, `run_command` (argv spawn, no shell, env allowlist, process-group kill, timeout/cancel, output caps), `get_workspace_info`, `git_status/diff/log/init/remote_set/create_branch/checkout/stage/commit/push`, `github_list_repositories`, `github_create_repository`, `github_create_pr`. Every tool has a schema, category and escalation rule.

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
Tauri 2 shell: sidecar supervisor (spawn, NDJSON routing, 180 s RPC timeout, crash detection, ≤3 restarts, pending-call failure, clean shutdown), `runtime_rpc`/`runtime_status` commands, single-instance + deep-link forwarding to `auth.complete`. Capabilities allow only core defaults, opener, dialog and deep-link. React UI: onboarding, chat with streaming/tool activity/approvals, projects, tasks, GitHub, settings (providers, roles, autonomy, API URL, account).

### `services/api`
Config, PKCE/HMAC crypto, in-memory and PostgreSQL stores, GitHub OAuth + App service, routes for login/exchange/refresh/logout/me/install/setup/repos/PR creation/PR status/webhooks/preferences, Bun server, Dockerfile, compose file.

## Known limitations

1. **Webhooks are unverified.** The fresh App was created without a webhook (no public URL); `POST /v1/github/webhooks` is implemented and unit-tested but has not received a real delivery. Add a public webhook URL and `GITHUB_WEBHOOK_SECRET` to test it.
2. **Chrome's external-protocol prompt was bypassed.** The packaged `eva://` handler and single-instance forwarding were exercised directly after a localhost capture; the native Wayland app itself completed login and reached provider setup. Provider configuration, a local chat and approval prompts were exercised separately in the installed app.
3. **The AppImage deep-link path is untested.** The `.deb` handler and restart were verified; the AppImage desktop entry has not been installed and exercised.
4. **Whole-desktop perception is not implemented.** Voice and built-in website operation are implemented as described above. Wake-word detection and native desktop AT-SPI/OCR automation are not included.
5. **No auto-update.** Reinstall to upgrade.
6. **No DOM-level React component suite.** The conversation reducer has automated regression coverage; rendered setup and desktop navigation are smoke-tested manually.
7. **SQLite is single-process.** The runtime assumes one instance per data directory; no locking between multiple Eva windows.
8. **Git pushes use the user's ambient credentials.** Eva does not manage Git credentials; failures surface as Git errors.

## Next steps

1. Run a multi-step coding task with an approved edit and a passing project check.
2. Add a public webhook URL and verify signed deliveries end-to-end.
3. Install the AppImage desktop entry and verify its deep-link return; add a signed updater.
4. Add React tests for approval and onboarding state machines.
5. Add native desktop perception and broader Wayland shortcut portal support.
