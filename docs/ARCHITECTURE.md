# Eva Desktop — Architecture

Status: implemented baseline (Phase 0–4 slices). See
`IMPLEMENTATION_STATUS.md` for what is actually wired and tested.

## 1. Principles

1. **Local-first.** Code, terminals, git and tests run on the user's machine.
   The cloud service never executes coding tasks and never stores source code,
   conversation content or AI keys.
2. **One core.** The desktop app, the CLI and any future interface share
   `@eva/agent` + `@eva/tools` + `@eva/providers`. UI never re-implements agent
   logic.
3. **Small, honest vertical slices.** Modules exist only when implemented. No
   placeholder packages.
4. **Enforce boundaries in code.** Workspace containment, secret handling and
   approvals are runtime invariants, not prompt instructions.
5. **BYOK + local models.** No Eva-branded model subscription.

## 2. Process topology

```
┌─────────────────────────────┐
│ Tauri shell (Rust)          │
│  · window + capabilities    │
│  · sidecar supervisor       │
│  · keyring access           │
│  · deep-link callback       │
└──────────┬──────────────────┘
           │ NDJSON JSON-RPC over stdin/stdout
           │ (stdout = protocol only, stderr = logs)
┌──────────▼──────────────────┐
│ eva-runtime (Bun sidecar)   │
│  · workspace registry       │
│  · local executor (argv)    │
│  · tool registry            │
│  · agent loop               │
│  · SQLite (bun:sqlite)      │
│  · provider adapters        │
│  · GitHub App client        │
└──────────┬──────────────────┘
           │ HTTPS (account, GitHub, model APIs)
┌──────────▼──────────────────┐
│ Eva API (self-hostable)     │
│  · GitHub OAuth login       │
│  · accounts/devices/sessions│
│  · GitHub App install + PRs │
│  · webhooks                  │
│  · PostgreSQL                │
└─────────────────────────────┘
```

The frontend talks to Rust only. Rust talks to the runtime only. The runtime
never opens a listening socket, so there is no unauthenticated local HTTP
surface.

### Why NDJSON JSON-RPC (and not HTTP)

- No port to bind, firewall, or authenticate; process stdio is already
  private to the parent.
- Backpressure and lifecycle are tied to the child process.
- Streaming events map directly to Tauri events.
- Cancellation is a message, not a second connection.

Trade-off: single-writer stdout, no browser/other-process access. Acceptable
because the desktop is the only client. If a second local client is ever needed,
the same message schema can move to a Unix domain socket with a peer-credential
check without changing the protocol.

## 3. Packages

| Package | Responsibility | Depends on |
|---|---|---|
| `@eva/shared` | Zod-validated JSON-RPC protocol, event types, error codes, redaction, model roles | zod |
| `@eva/permissions` | Workspace boundary resolution, action categories, approval fingerprints, pending-approval store | `@eva/shared` |
| `@eva/providers` | Provider adapters (OpenAI-compatible, Anthropic, Gemini, Ollama), SSE parsing, model discovery, role routing | `@eva/shared` |
| `@eva/runtime` | Local executor (spawn without a shell), workspace detection, JSON-RPC server/dispatcher | `@eva/shared`, `@eva/permissions`, `@eva/tools`, `@eva/agent`, `@eva/database`, `@eva/github` |
| `@eva/tools` | Coding tools with JSON schemas and permission metadata | `@eva/shared`, `@eva/permissions`, `@eva/github` |
| `@eva/agent` | Model/tool loop, streaming, approvals, cancellation, verification gate, system prompt + instruction files | `@eva/shared`, `@eva/providers`, `@eva/tools` |
| `@eva/database` | SQLite migrations and repositories | `bun:sqlite` |
| `@eva/github` | GitHub App JWT, installation tokens, repo/PR/check API client | `@eva/shared` |

## 4. Agent turn

```
user message
  → build system prompt (role, workspace facts, AGENTS.md, memory)
  → provider.stream(request with tool schemas, role-routed model)
      → assistant.delta events (streamed to UI)
      → tool_call(s)
          → permission gate:
              read/routine → allow
              high impact → emit approval.required, await decision
                            (fingerprint-bound, cancellable, times out)
          → tool.execute(workspace-scoped executor)
          → tool.result event → fed back to model
      → assistant.complete
  → verification gate: if files changed and no test/build evidence,
    re-prompt (max 2) instead of accepting "done"
```

Autonomy presets: `strict` (every mutation asks), `balanced` (default: reads and
routine in-workspace edits/tests run; deletes, force-push, remote changes,
out-of-workspace and privileged commands ask), `trusted` (only high-impact asks),
`readonly` (no mutations).

Every approval is bound to a fingerprint of `{tool, normalised args, workspace,
category}`. A granted approval is consumed once and cannot authorise a different
command, path or workspace.

## 5. Local execution

`LocalExecutor` spawns binaries directly with `argv` arrays (`shell: false`).
A shell is opt-in via an explicit `shell: true` tool path, and that path is
category `high` and always requires approval. This removes the injection class
found in the legacy CLI.

- Workspace containment: `resolveInsideWorkspace()` resolves `realpath`, rejects
  `..`, absolute escapes, and symlinks that leave the workspace. Non-existent
  targets are checked against their nearest existing ancestor.
- Sensitive paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/eva/secrets`,
  browser profiles) are denied even inside a workspace.
- Processes run in their own process group; timeout/cancel sends `SIGTERM`,
  then `SIGKILL`. Output is streamed with a byte cap.
- Environment is a filtered allowlist (`PATH`, `HOME`, `LANG`, ...), merged with
  explicit per-call values. Secrets are injected only through the keyring-backed
  secret broker, never inherited.

## 6. Providers

Adapters normalise to one internal shape:

```ts
type LlmRequest = { model, messages, tools, temperature?, maxTokens?, signal? }
type LlmStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id, name, args }
  | { type: 'usage'; promptTokens, completionTokens }
  | { type: 'done'; reason }
```

- **openai-compatible**: OpenAI, OpenRouter, custom endpoints, LM Studio, vLLM.
- **ollama**: native `/api/chat` NDJSON stream + `/api/tags` discovery so local
  models work without an OpenAI shim.
- **anthropic**: Messages API, tool_use blocks.
- **gemini**: `generateContent` with functionDeclarations.

Model roles: `main`, `fast`, `vision`, `embedding`. Routing is deterministic and
reported to the UI with a reason. A task is never routed to a cloud provider
when cloud providers are disabled; routing fails with a typed error instead.

Keys live in the Linux keyring (`secret-tool` in the runtime, `keyring` crate in
Tauri). SQLite stores only provider id, base URL, model ids and non-secret
options.

## 7. Data

Local SQLite (WAL, foreign keys on): `conversations`, `messages`, `workspaces`,
`tasks`, `task_events`, `approvals`, `providers`, `model_settings`, `memories`,
`local_preferences`, `connected_repositories`, plus `schema_migrations`.

Cloud PostgreSQL: `users`, `devices`, `sessions`, `github_accounts`,
`github_installations`, `webhook_events`, `account_preferences`.

No source code, conversation content or AI keys in the cloud schema.

## 8. Authentication and GitHub

Two independent flows:

1. **Sign in with GitHub** (OAuth App): authorization code + PKCE (S256), state
   validated server-side, callback delivered to the desktop over a registered
   `eva://` deep link, server-issued opaque session token (hashed at rest),
   refresh and revocation supported, refresh token in the OS keyring.
2. **Connect repositories** (GitHub App): the user installs the App and picks
   repositories; the installation id is stored against their Eva account; the
   backend mints short-lived installation tokens. The App private key exists
   only on the backend.

The desktop can point at any Eva API base URL (`EVA_API_URL` / settings), so the
open-source build is not tied to one host.

## 9. Voice and desktop perception (deferred)

Not implemented. The architecture reserves `voice/*` protocol messages and
`packages/voice` is intentionally absent until Phase 6. When added: openWakeWord
→ whisper.cpp → Eva Core → Piper, with explicit mic state and Wayland-safe
shortcut fallback. Screen perception (XDG portals, AT-SPI, OCR, vision models)
is Phase 7. No placeholder UI is shipped for either.

## 10. Failure model

Typed error codes (`@eva/shared`): `auth_invalid`, `provider_unavailable`,
`rate_limited`, `network`, `workspace_denied`, `path_escape`, `approval_denied`,
`approval_timeout`, `tool_timeout`, `tool_failed`, `runtime_crashed`, `conflict`,
`validation`. Every failure is surfaced as a human-readable message plus a
machine code. Success is only reported after verification (push → remote ref
check; PR → returned URL; file write → read-back stat).
