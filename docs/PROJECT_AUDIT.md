# Project Audit — eva-agent (legacy CLI)

Audit date: 2026-11-23
Source inspected: `/home/hritik/work/projects/eva-agent` (read-only; nothing in that
project was modified)
Target project: `/home/hritik/work/projects/eva-desktop`

This document describes what actually exists in the repository, not what the
product brief assumes. Every claim below was verified by reading the source.

---

## 1. What the project is today

`eva-agent` is a Bun + TypeScript monorepo containing a terminal (Ink) coding
agent. It is organised as:

```
eva-agent/
├── apps/cli/                 # Ink TUI, agent loop, session, voice control
├── packages/core/            # types, events, planning, repo-intel, memory,
│                             # tasks, verification, notifications, GitHub App
├── packages/e2b-tools/       # filesystem / search / shell / git / GitHub tools
├── packages/playwright-tools/# browser automation tools
├── packages/voice/           # STT/TTS providers, capture, streaming
├── packages/ui-components/   # Ink components
└── .github/workflows/ci.yml  # phase harnesses, requires E2B secrets
```

Size: ~8.5k lines of TypeScript source across 5 packages and 1 app, plus 13
test/harness scripts (~50 assertions).

Tooling: Bun 1.3.11 workspaces, Turborepo 2, TypeScript 5 (strict, `noEmit` +
per-package `tsc` builds), ESLint 9, Prettier. ESM throughout. React 18 +
Ink 4 for the UI.

## 2. Agent orchestration

The runtime is **`@mozaik-ai/core`**, an external agent SDK.
`apps/cli/src/runtime.ts` uses `defineRuntime`, `Agent`, `Human`,
`SituationSpecification`/`SituationProcessor`, `Agent.getMemory().getContext()`.

Two loops exist:

1. `apps/cli/src/agent-loop.ts` — a hand-written model/tool loop used for the
   main coding turn. It supports streaming-off runs, per-tool approval
   (`beforeTool`), usage reporting, abort signals, failure classification and a
   verification-first completion gate.
2. Mozaik's own runtime loop, used for the multi-participant
   Agent/Human/Situation plumbing in `runtime.ts`.

`agent-loop.ts` is the more valuable piece: it is provider-agnostic in shape
(takes a `runner`), but its `runner` is `runtime.getInferenceRunner()`, which is
Mozaik's default OpenAI runner configured from `OPENAI_API_KEY`.

**Consequence:** the legacy agent is effectively single-provider (OpenAI-shaped
endpoint) and cannot do BYOK/multi-provider or local models without replacing
the runner.

## 3. Execution model (critical finding)

Every "local" tool executes **inside an E2B cloud sandbox**, not on the user's
machine:

- `apps/cli/src/code-agent/agent.ts` imports `Sandbox` from
  `@e2b/code-interpreter`.
- `ToolExecutionContext` carries `sandbox: any`.
- `packages/e2b-tools` implements `list_files`, `read_file`, `write_file`,
  `edit_file`, `delete_file`, `bash`, `run_test`, `run_build`, `install_deps`,
  `grep`, all git tools and GitHub tools by calling
  `context.sandbox.commands.run(...)` / `context.sandbox.files.write(...)`.
- `apps/cli/test/phase2.ts`, `sandbox-timeout.ts` and CI require `E2B_API_KEY`.

This directly conflicts with the desktop brief ("coding execution: local machine
only"). It is also the single biggest architectural constraint: source code
leaves the user's machine today.

The useful part is that the tools already talk to an abstract
`commands.run` / `files.read` / `files.write` surface. A local implementation of
that surface is a clean migration seam — but the tool implementations still need
rewriting because they build shell command strings (see §9).

## 4. Tool system

`packages/core/src/tools/types.ts` defines `ToolDefinition` with `name`,
`description`, JSON-schema `parameters`, `riskLevel`, `requireApproval` and
`execute`. `DEFAULT_PERMISSIONS` maps ~55 tool names to risk levels and approval
flags. `ToolRegistryImpl` stores tools, exposes OpenAI-function schemas, applies
per-tool timeouts and returns structured `ToolResult`.

Tool families registered: filesystem (8), search (6), shell (4), git (11),
GitHub (12+), planning (5), memory (3), repo-intel (3), sub-agent (1),
browser (c. 8 via Playwright).

What works: schema shape, registry, timeout handling, risk vocabulary,
structured results, tool-level tests.

What is incomplete:
- `requireApproval` is **not** enforced by the registry. The policy is
  consulted only in `apps/cli/src/session.ts` (`beforeTool`), which decides from
  `riskLevel` and `approvalMode`. Tools with `requireApproval: true` and
  `riskLevel: 'medium'` (e.g. `write_file`, `edit_file`) are auto-approved in
  the default `'dangerous'` mode. The flag is misleading.
- Approval is a boolean per call. There is no action fingerprint, no scoping to
  a resource, no persistence, and no re-validation of arguments at execution
  time.
- `bash` accepts a free-form command string. That is intentional for a coding
  agent, but it means permission checks are the only guard.
- Timeouts use `Promise.race`; the underlying process is not guaranteed to be
  killed (the sandbox call may still be running).

## 5. Providers and authentication

- Inference: Mozaik default runner, `OPENAI_API_KEY`.
- Voice: `packages/voice` supports OpenAI, Deepgram, AssemblyAI (STT) and
  OpenAI, ElevenLabs, Cartesia (TTS) with direct HTTP via injected `fetch`.
- GitHub: `packages/core/src/github.ts` implements GitHub App JWT signing
  (`createSign`), installation-token exchange and a REST client (PRs, checks,
  workflows, reviews, comments). Credentials come from
  `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY_PATH` + `GITHUB_INSTALLATION_ID` or
  a personal `GITHUB_TOKEN`.
- There is **no** Eva account system, no OAuth login, no device registration,
  no session management and no cloud backend.

## 6. Conversation, context and memory

- Mozaik owns the model context for the participant; `agent-loop.ts` owns it for
  the primary turn (`context.addContextItem`, `FunctionCallOutputItem`,
  `SystemMessageItem`).
- `.eva/memory.json`: dependency-free JSON store, project-keyed, lexical
  retrieval, kind/tags/pinned, capped at 200 entries. This is solid and portable.
- `.eva/tasks.json`: durable task journal with statuses, checkpoints, changed
  files, verification evidence, max 100 tasks. Also solid and portable.
- No SQLite, no migrations, no relational history, no conversation list.

## 7. Verification and reliability

`packages/core/src/verification.ts` classifies tool calls (content mutation vs.
verification) and detects completion claims, including negations. `agent-loop.ts`
re-prompts the model up to 2 times when a completion claim lacks evidence. This
is a genuinely good mechanism and is reused in Eva Core.

`packages/core/src/recovery.ts` classifies failures (auth, network, rate limit,
tests, git, missing deps, permissions) into actionable hints; the loop injects
one hint per category per turn.

Error handling is otherwise ad hoc: tools return `{ success:false, error }`,
exceptions are stringified, and there is no structured error code taxonomy.

## 8. Git and GitHub workflows

- Local git operations are just shell commands run in the sandbox
  (`git status`, `diff`, `log`, `commit`, `push`, branch helpers).
- `git-auth.ts` writes `https://x-access-token:<token>@github.com` into
  `~/.git-credentials` **inside the sandbox** and sets `credential.helper store`.
  This must not be ported to a local runtime: it would overwrite the developer's
  real credential store and write a token to disk.
- `git_push` accepts `force: true`. The brief forbids automatic force-push.
- PR creation flows through the GitHub App installation token.
- No worktree support, no merge-conflict inspection, no "protect dirty
  workspace" logic.

## 9. Security review of the existing implementation

1. **Shell injection.** Commands are assembled with string interpolation:
   `cat "${fullPath}"`, `rg ... "${pattern}" "${fullPath}"`,
   `git add "${file}"`, `git commit -m "${escapedMessage}"`. Quoting is not
   escaping: `$(...)`, backticks, quotes in file names and newlines are all
   injectable. Inside the E2B sandbox the blast radius is the sandbox; in a
   local runtime this becomes host command execution.
2. **Path boundaries.** `resolvePath()` normalises and rejects `..`-prefixed or
   absolute paths, but does not resolve symlinks. A symlink inside the workspace
   pointing at `~/.ssh` passes the check. `bash` bypasses it entirely.
3. **Approval granularity.** Risk-level driven, not action driven. No
   re-validation at execution time, no signed approval, no audit trail.
4. **Secrets on disk.** `.env` (OpenAI/E2B/GitHub App config) and
   `hritikagent.2026-11-05.private-key.pem` exist in the working tree. Git
   history shows commit `3b770fb` stopped tracking them, but the files are
   present. The new project must never copy them.
5. **Remote execution.** All code is uploaded to E2B, a third-party service.
6. **Force push.** Allowed by a tool argument with only risk-based approval.
7. **No workspace concept.** `repoPath` comes from config; there is no registry
   of approved roots and no enforcement outside tool argument handling.

## 10. Tests and CI

13 harness scripts under `apps/cli/test/` plus `apps/cli/smoke-phase3.ts`.
CI runs: build + `--help`, Phase 2 (real E2B sandbox), Phase 3 (Playwright),
Phase 4 (voice), Phase 5 (workflows/delegation/telemetry), plus a sandbox
lifetime regression and read-only GitHub PR/Actions checks, then typecheck+lint.

Weaknesses: the main integration path cannot run without paid E2B and GitHub
secrets; several harnesses are phase demos rather than assertions on isolated
units; no offline unit tests for provider adapters or permission logic.

## 11. Classification

### Already works and is worth keeping
- Tool schema vocabulary and risk levels.
- Registry with timeouts and OpenAI-tool serialisation.
- Verification-first completion gate.
- Failure classification / recovery hints.
- JSON memory store and task journal (concepts and most code).
- GitHub App JWT + installation-token client.
- Repo intelligence heuristics (languages, package managers, commands).
- Voice provider adapters and streaming transcription design.

### Partially implemented
- Approval system (only in one code path, risk-level based).
- Git workflow (no worktree/conflict/dirty-state protection).
- GitHub workflow (PR/checks exist; account linking and installation
  management do not).
- Voice (cloud STT/TTS works; no local whisper.cpp/Piper/openWakeWord; no
  Wayland-safe global shortcut story).
- Error taxonomy and logging.

### Missing
- Desktop application (Tauri/React), local runtime, IPC protocol.
- Eva accounts, GitHub OAuth login, device registration, sessions.
- GitHub App installation management and webhooks.
- SQLite persistence and migrations.
- OS keyring integration.
- Local model support (Ollama), model roles, routing, capability detection.
- Local execution of filesystem/shell/git tools.
- `apply_patch`, worktrees, approval fingerprints.
- Packaging/distribution.
- Desktop perception.

### Must remain CLI-specific
- Ink components, terminal layout, keyboard focus handling, TUI progress
  rendering, `--help`/flag parsing, `EVA_AUTO_APPROVE` developer escape hatch.

### Must be refactored, not copied
- All `e2b-tools` implementations: rewrite against a local executor with argv
  based process spawning, realpath boundary checks and no credential-store
  mutation.
- Permissions: replace risk-only gate with action-fingerprinted approvals and
  workspace-scoped policy.
- Agent loop: remove the Mozaik dependency; keep the observable behaviour
  (streaming, tool round-trips, cancellation, verification retries).
- Provider access: replace the Mozaik runner with explicit adapters.

## 12. Constraints discovered

- `node_modules` in the legacy project only contains tooling packages; the agent
  dependencies are not installed. The legacy CLI cannot run in this environment
  as-is without `bun install` and E2B credentials.
- Therefore the new project must not depend on `@mozaik-ai/core`, E2B or the
  legacy package internals to be testable. Eva Core is standalone.
- The legacy CLI stays untouched and keeps its own dependencies; the new CLI in
  `eva-desktop/apps/cli` is the forward-looking entry point backed by Eva Core.
  Parity and cutover are tracked in `MIGRATION_PLAN.md`.
