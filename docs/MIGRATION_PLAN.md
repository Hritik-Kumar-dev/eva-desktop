# Migration Plan — eva-agent (CLI) → eva-desktop

## 1. Non-negotiables

- `eva-agent/` is **read-only** during this migration. No file in it is deleted,
  renamed or modified. It keeps its own `package.json`, build and CI.
- No second copy of agent logic. Everything that both interfaces need moves into
  `eva-desktop/packages/*` and is consumed by `eva-desktop/apps/cli` today and by
  the runtime tomorrow.
- Migration is incremental: every step leaves a working artifact.

## 2. Reuse matrix

| Legacy artifact | Decision | Where it goes |
|---|---|---|
| `packages/core/src/verification.ts` | **Port, then extend** | `packages/agent/src/verification.ts` (new tool names: `apply_patch`, `run_command`, `run_tests`, git) |
| `packages/core/src/recovery.ts` | **Port** | `packages/shared/src/errors.ts` + classifier |
| `packages/core/src/memory.ts` | **Port, back with SQLite** | `packages/database` + agent context injection; JSON import path for legacy `.eva/memory.json` |
| `packages/core/src/tasks.ts` | **Port, back with SQLite** | `packages/database` task journal + `task_events` |
| `packages/core/src/github.ts` | **Port** | `packages/github/src/app.ts` (JWT, installation token, PR/checks). Keep interface-compatible exports where sane. |
| `packages/core/src/repo-intel.ts` | **Reimplement, narrower** | `packages/runtime/src/workspace.ts` (detect git, language, package manager, commands, instruction files). Shell-free: reads files, does not run commands. |
| `packages/core/src/tools/types.ts` | **Redesign, keep vocabulary** | `packages/tools/src/types.ts`: name, description, JSON schema, category, execute |
| `packages/core/src/tools/registry.ts` | **Reuse shape** | `packages/tools/src/registry.ts` |
| `packages/e2b-tools/*` | **Rewrite** | Local executor + argv; no `sandbox`, no string-built shell commands |
| `packages/voice/*` | **Defer** | Phase 6. Design preserved in ARCHITECTURE; no package created yet |
| `packages/ui-components/*` | **Drop** | Ink-only; React desktop UI is new |
| `apps/cli/src/agent-loop.ts` | **Rewrite** | `packages/agent/src/loop.ts`; adds real streaming and a first-class approval gate |
| `apps/cli/src/runtime.ts` (Mozaik) | **Drop** | Replaced by `packages/runtime` JSON-RPC server + `packages/agent` |
| `apps/cli/src/session.ts` | **Extract behaviour** | System prompt assembly, approval policy, verification wiring into `packages/agent` |
| `apps/cli/src/voice-control.ts` | **Defer** | Phase 6 |
| CLI flag parsing, Ink app | **Keep in legacy CLI** | CLI-specific; `eva-desktop/apps/cli` has its own minimal parser |

## 3. Why not import the legacy packages directly?

- `@eva/core` and `@eva/e2b-tools` require `@mozaik-ai/core`, `e2b` and
  `openai`, and their `dist/` is not present in this checkout. Wiring
  `eva-desktop` to them would make the new project unbuildable without those
  services and would couple local execution to an E2B-shaped interface.
- The legacy tool implementations are unsafe for local execution (shell string
  interpolation, symlink-unaware path checks, credential-store mutation). They
  must be rewritten, not wrapped.
- The reusable modules are small, dependency-free and copied with adaptation
  (verification, recovery, memory/task models, GitHub App client). Provenance is
  recorded in each file's header comment.

The legacy CLI therefore keeps working exactly as before, and
`eva-desktop/apps/cli` becomes the shared-core entry point. When the new CLI
reaches feature parity (local execution + approvals + memory), the legacy
`eva-agent` CLI can be retired or repointed at `@eva/agent` as a separate,
explicit decision — not as a side effect of this migration.

## 4. Execution model migration

| Legacy | Eva Desktop |
|---|---|
| E2B sandbox bootstrap (`Sandbox.create`), repo cloned into VM | Workspace is the user's existing directory |
| `context.sandbox.commands.run("cat …")` | `executor.run('cat', [path])` with argv, `realpath` boundary |
| `context.sandbox.files.write` | `executor.writeFile(path, content)` inside workspace |
| git credentials written to `~/.git-credentials` in VM | Never touch user credentials; use existing credential helper / SSH agent; push approval required |
| `bash` string tool | `run_command` takes `command` + `args[]`; shell mode is explicit and high-risk |
| In-memory conversation in Mozaik | SQLite conversation + messages, runtime-owned |

## 5. Authentication migration

Legacy has none. New users must sign in with GitHub. Existing CLI users are not
blocked: the legacy CLI continues to run with env credentials. The new CLI
supports an offline mode (no account) for local use, and GitHub features require
an authenticated session. This preserves the open-source/self-host promise while
the desktop onboarding requires sign-in as specified.

## 6. Phased delivery

| Phase | Scope | State |
|---|---|---|
| 0 | Audit + architecture + migration + security docs | done |
| 1 | Eva Core: providers, permissions, tools, agent loop, verification; headless CLI; SQLite | done in this change |
| 2 | Tauri + React shell, sidecar runtime, IPC, chat streaming, health monitor | done in this change |
| 3 | Cloud API: OAuth PKCE, accounts, devices, sessions, GitHub App, onboarding | backend done; desktop onboarding wired; live GitHub verification blocked on credentials |
| 4 | Coding agent UX: workspace selection, diff viewer, approvals, task monitor | partially done (workspace, approvals, tasks, chat; diff viewer read-only) |
| 5 | Full GitHub flow (push, PR, checks) | local git + PR client done; live PR creation blocked on App credentials |
| 6 | Voice | deferred (no scaffolding) |
| 7 | Desktop perception | deferred |
| 8 | Packaging (AppImage/deb, sidecar bundling, updater) | config + docs; not built in this environment |

## 7. Risks

| Risk | Mitigation |
|---|---|
| Two CLIs drift | `apps/cli` in eva-desktop is thin (argument parsing only) and imports core; legacy CLI is frozen, not extended |
| Provider differences break tool calling | Adapters normalise tools; contract tests per adapter with recorded fixtures |
| Approval bypass | Single execution entry point (`ToolRunner`) that always consults the gate; tests assert denial prevents execution |
| Path escape | `realpath` containment + sensitive path denylist + tests for `..`, absolute, symlink |
| Secrets leakage | keyring only; redaction in logs; tests assert keys never serialise into messages/log records |
| Cloud outage | Local session cache + degraded mode; cloud is never required for local coding |
