# Eva

Eva is a local-first AI development agent for Linux. It reads, edits, runs and verifies real code on your machine, and can take a change from a local branch to a GitHub pull request.

This repository is the desktop evolution of the original Eva CLI. The legacy CLI at `../eva-agent` is left untouched; this project ports its dependency-free logic and replaces the sandboxed execution layer with a local runtime.

## What runs where

| Component | Runs | Responsibility |
| --- | --- | --- |
| `apps/desktop` | Your machine | Tauri 2 shell + React UI, owns the runtime process, keyring access via runtime |
| `packages/runtime` | Your machine | JSON-RPC sidecar: workspaces, tools, database, providers, approvals |
| `packages/agent` | Your machine | Model-agnostic agent loop, verification, cancellation |
| `packages/tools` | Your machine | Filesystem, search, patch, command, git and GitHub tools |
| `services/api` | Self-hosted | Accounts, GitHub OAuth, Eva GitHub App, pull requests, webhooks |

Coding execution is local. The account service never receives source code, conversations, terminal output or AI API keys.

## Quick start (development)

Requirements: Bun ≥ 1.2, Rust ≥ 1.77, `webkit2gtk-4.1`, `libappindicator3`, `librsvg2`, and Git.

```bash
bun install
bun run check-types
bun test

# Legacy-compatible CLI over the shared core
bun run cli doctor
bun run cli inspect --json

# Desktop app (starts Vite and the Tauri shell; the shell runs the runtime from source)
bun run desktop:tauri:dev
```

On first launch, connect a provider, choose a coding model, and optionally open a project folder. You can start a chat in a private scratch workspace without opening a repository. GitHub sign-in is optional; connect it in Settings when you need repository or pull-request integration.

The interface keeps chat, worktree threads, task history, and change review together. Use the file button for the workbench or Ctrl+K to jump to the explorer, source control, GitHub, and other views. Agent edits are applied on disk immediately; review records show the diff, and Reject restores a previous version only if the file still matches that edit. Stop the task before restoring files.

The desktop development server uses `127.0.0.1:1420`. Opening that URL alone shows a shell-required message; run `bun run desktop:tauri:dev` for the working agent. Debug builds use the runtime source; packaged builds use the compiled sidecar.

Provider keys and the GitHub refresh token are stored with the Linux keyring via `secret-tool` (Ubuntu package `libsecret-tools`; the `.deb` declares it). If no keyring is available Eva still completes sign-in but warns that the session cannot be restored; install `libsecret-tools` and run a keyring daemon (gnome-keyring/KWallet) for persistence.

## Repository layout

```
apps/desktop        Tauri shell (src-tauri) and React UI (src)
apps/cli            Eva CLI over the shared core
packages/shared     Versioned JSON-RPC protocol, events, errors, redaction
packages/permissions  Path boundaries, policy matrix, approval fingerprints
packages/providers  OpenAI-compatible, Anthropic, Gemini, Ollama adapters + router
packages/tools      Local tool implementations and schemas
packages/agent      Agent loop, system prompt, verification retry
packages/runtime    Local executor, workspace manager, secret store, JSON-RPC server
packages/github     GitHub App JWT, installation tokens, PRs/checks
packages/database   SQLite schema and repositories
services/api        Account + GitHub integration service (self-hostable)
docs/               Audit, architecture, migration, security, setup and status
```

## Configuration

- Desktop: `EVA_API_URL` overrides the account service URL; `EVA_RUNTIME_BIN` points the shell at a specific runtime binary; `EVA_DATA_DIR` overrides the SQLite/data directory.
- API: see [`.env.example`](.env.example) and [`services/api/README.md`](services/api/README.md).
- GitHub: [App setup](docs/GITHUB_APP_SETUP.md) and [OAuth setup](docs/OAUTH_SETUP.md).
- Packaging: [docs/PACKAGING.md](docs/PACKAGING.md).

## Security model

- All filesystem and command tools resolve paths against the approved workspace with `realpath`, deny sensitive paths, and never use a shell.
- Approvals are bound to a SHA-256 fingerprint of tool, arguments, workspace and category; they are single-use and expire.
- Force-push, deleting remote branches, remote changes and workspace escapes always require approval.
- API keys live in the Linux keyring; they are never written to SQLite, logs or the renderer.
- The renderer can only invoke `runtime_rpc` and `runtime_status`; the runtime has no listening socket.

See [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) for boundaries and known gaps.

## Status

Feature-by-feature status, test results and known limitations live in [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md). Voice and desktop perception are designed but not implemented yet.

## License

MIT
