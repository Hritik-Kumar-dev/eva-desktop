# Eva Desktop — Security Model

## 1. Trust boundaries

| Boundary | Trusted? | Controls |
|---|---|---|
| React frontend | Low (renderer) | Tauri capabilities restrict commands; no Node/FS access |
| Tauri Rust shell | Medium | Sidecar spawn only; keyring access; validates IPC payloads |
| Eva runtime (Bun) | Medium | Workspace containment, approval gate, env filtering |
| Local workspace | Untrusted content | Path/symlink checks, sensitive-path denylist, no auto-exec of project scripts |
| Eva cloud API | Untrusted for code | Never receives source, conversations, keys; holds only account/GitHub metadata |
| Model provider | Untrusted | Only the prompt/tool context the user's agent sends; keys never in prompts |

## 2. Secrets

- AI provider keys and the Eva refresh token live in the Linux keyring via
  `secret-tool` (runtime) and the `keyring` crate (Tauri). Nothing else.
- Forbidden stores: SQLite, localStorage, cookies, plaintext JSON/TOML/ENV in the
  app data dir, logs, crash reports, cloud DB.
- `providers` rows contain `id`, `kind`, `base_url`, `models`, `enabled` and
  non-secret options only.
- Logging pipeline applies `redactSecrets()` to every record: `sk-…`, `ghp_…`,
  `github_pat_…`, `x-access-token`, AWS keys, `Authorization` headers, JWTs and
  anything matching a configured key value. Tests assert redaction.
- `.env` files are for the self-hosted backend only; `.env.example` ships
  placeholders. The desktop reads no `.env`.
- Git: Eva never writes `~/.git-credentials`, never stores a GitHub token in a
  remote URL, and uses the user's existing credential helper or SSH agent.
  Installation tokens are passed to git only via an ephemeral
  `GIT_ASKPASS`-style environment for a single approved push, then discarded.

## 3. Filesystem and process containment

Every tool call goes through `resolveInsideWorkspace()`:

1. Reject non-relative escapes (`..`, absolute paths outside the workspace).
2. Resolve `realpath` of the target and its nearest existing ancestor.
3. Require the resolved path to be inside the realpath of the approved workspace.
4. Reject symlinks whose target leaves the workspace.
5. Reject sensitive paths regardless of workspace: `~/.ssh`, `~/.aws`,
   `~/.gnupg`, `~/.config/eva`, `~/.local/share/keyrings`, browser profiles,
   `/etc`, `/boot`, `/proc`, `/sys`, `/dev`, `/root`.

Process execution:

- `spawn(binary, argv, { shell: false })`; no string concatenation.
- Commands run with `cwd` inside the workspace and a filtered environment
  allowlist. `HOME` is passed, but credential-bearing variables
  (`GITHUB_TOKEN`, `OPENAI_API_KEY`, `AWS_*`, `SSH_AUTH_SOCK` unless explicitly
  allowed) are stripped.
- New process group; timeout and cancellation escalate SIGTERM → SIGKILL.
- Output caps prevent memory exhaustion; exit code and duration are always
  reported.
- Shell execution (`sh -c`) is only available through an explicit flag, is
  categorised `high`, and always requires approval showing the full command.

Sensitive workspace operations:

- `delete_file` / `delete` of directories, `.git`, or more than N files is
  `high` and requires approval.
- Force push, remote changes, branch deletion, package installation, and any
  command matching privileged patterns (`sudo`, `pkexec`, `systemctl`, `mount`,
  `dd`, `mkfs`) are `high`.
- Dirty workspace protection: before branch switch/commit/push Eva records
  `git status` and refuses to discard or overwrite uncommitted user changes.

## 4. Approval model

Categories:

| Category | Examples | Default |
|---|---|---|
| `read` | list/read/search/git status/diff/log | automatic |
| `workspace_write` | write/edit/patch/create, create branch, run tests/build | automatic in `balanced` |
| `high_impact` | delete, force-push, remote change, sensitive path, privileged command, out-of-workspace access, PR creation | approval required |
| `external` | push, PR, publish, install system package | approval required |

Properties:

- Approval is bound to a **fingerprint**: SHA-256 of canonical JSON
  `{tool, args (normalised paths), workspaceId, category}`. Granting one action
  never authorises another.
- Approvals are single-use, have a TTL, can be rejected, and are recorded in
  `approvals` with actor, timestamp and outcome.
- A pending approval holds the tool call; cancelling the task resolves it as
  denied. Runtime crash invalidates pending approvals (they are not replayed).
- The UI shows tool, exact command/args, affected paths, reason, risk and
  expected result. Rejecting prevents execution — asserted by test.
- Presets `readonly` / `strict` / `balanced` / `trusted` change which categories
  auto-approve. `trusted` still requires approval for `external` and destructive
  operations; force-push always requires approval, even in `trusted`, and is
  never automatic.

## 5. Network and local services

- The runtime does not listen on any port. IPC is stdin/stdout NDJSON owned by
  the Tauri parent. No auth token is needed because there is no network surface,
  and no other process can attach to the pipe.
- Outbound calls: the configured model provider, the configured Eva API, and
  GitHub (via the backend or the user's git). No telemetry is sent by default.
- The cloud API validates `Content-Type`, body size, OAuth `state`, PKCE
  verifier/challenge, GitHub webhook HMAC (`X-Hub-Signature-256`), and uses
  constant-time comparisons.
- CORS is disabled/allowlisted; cookies are not used for the desktop client.

## 6. Cloud backend

- Session tokens: 32 random bytes, returned once, stored as SHA-256 hash with
  expiry and device binding. Refresh tokens rotate and are revocable.
- GitHub App private key: backend only, loaded from a file or secret env var,
  never logged. Installation tokens are minted per request, cached ≤ 50 minutes,
  and scoped to the installation.
- Ownership check on every remote operation: the installation must belong to the
  authenticated user's account.
- Webhooks: HMAC verified before parsing; replay protection via delivery id
  uniqueness.
- No source code, patches, conversation content, AI keys or local paths are
  accepted by the API. Schema has no columns for them.
- Rate limiting and request size limits on auth and webhook routes.

## 7. Known gaps at this milestone

- GitHub OAuth, App installation and PR creation are implemented but have not
  been exercised against live GitHub because no client id/secret or App key is
  configured in this environment. They are not claimed as verified.
- Local model execution (Ollama) is implemented over HTTP but untested here
  because no Ollama daemon is running.
- Voice and desktop perception are not implemented; their future permission
  model (mic indicator, portal prompts, progressive consent) is specified but
  unenforced because the features do not exist.
- The packaged app's code-signing/notarisation story for Linux distribution is
  documented, not implemented.
