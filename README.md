# Eva

**[Download Eva](https://hritik-kumar-dev.github.io/eva-desktop/)** for Linux, macOS or Windows.

Eva is a local-first AI development agent for Linux, macOS and Windows. It reads, edits, runs and verifies real code on your machine, and can take a change from a local branch to a GitHub pull request.

This repository is the desktop evolution of the original Eva CLI. The legacy CLI at `../eva-agent` is left untouched; this project ports its dependency-free logic and replaces the sandboxed execution layer with a local runtime.

## Screenshots

![Eva running a coding task with the chat, project explorer, live changes and diff review in one window](apps/desktop/src/screenshots/eva1.png)

| Chat, tool activity and command output | Source control with the staged diff |
| --- | --- |
| ![Tool calls, a failed build and its diagnostics in the conversation](apps/desktop/src/screenshots/eva105.png) | ![Source control view showing a staged file and its diff](apps/desktop/src/screenshots/eva102.png) |
| **Commit, branch and push from the conversation** | **Task history and the execution journal** |
| ![Approved command running git stage, commit, branch and push](apps/desktop/src/screenshots/eva101.png) | ![Task history with per-task verification status and event log](apps/desktop/src/screenshots/eva104.png) |

| GitHub sign-in, the Eva GitHub App and connected repositories |
| --- |
| ![GitHub settings with a connected account, the Eva GitHub App and the repository list](apps/desktop/src/screenshots/eva103.png) |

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

Requirements: Bun ≥ 1.4.2, Rust ≥ 1.90, Git, and the Tauri 2 system dependencies for your OS:

- **Linux:** `webkit2gtk-4.1`, `libappindicator3`, `librsvg2` (plus `libssl-dev` and `patchelf` for release builds).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).
- **Windows:** Microsoft C++ Build Tools and WebView2 (preinstalled on Windows 10/11).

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

Provider keys and the GitHub refresh token are stored in the OS credential store: the Linux keyring via `secret-tool` (Ubuntu package `libsecret-tools`; the `.deb` declares it), the macOS login Keychain, or Windows DPAPI-encrypted files under the app data directory. If the store is unavailable Eva still completes sign-in but warns that the session cannot be restored; on Linux, install `libsecret-tools` and run a keyring daemon (gnome-keyring/KWallet) for persistence.

## Voice and workspace tools

- **Voice:** Settings → Voice supports your existing OpenAI/speech-compatible API, local Whisper + Piper, or automatic API-to-local fallback. Enable voice and save. Ctrl+Space toggles listening and sends the transcription; it works while minimized on GNOME (Wayland or X11) and through native shortcuts on X11. Other Wayland desktops can bind `eva-desktop --voice-toggle` in system keyboard settings. On macOS and Windows the global shortcut plugin registers the same binding (macOS may ask for Accessibility permission). Recording uses FFmpeg with PulseAudio on Linux, AVFoundation on macOS, and DirectShow on Windows; on Windows, “default” picks the first detected capture device. Replies, failures, and permission requests are spoken; say “approve” or “deny” when one permission is pending. Starting a recording interrupts speech. Cancel discards the recording. Clips are deleted after processing.
- **Local voice:** “Set up local voice” installs isolated Python packages and downloads multilingual Whisper base plus the English Piper Lessac voice. Python with venv support (or `uv`), FFmpeg, internet for initial downloads, and disk space are required. Local processing is offline after setup. API processing sends audio/text to your chosen provider and can incur its normal charges. `bun run scripts/smoke-voice.ts` verifies installed local speech and a configured OpenAI API with a synthetic sample.
- **Screen control (Linux):** off by default; enable it in Settings → Screen control. The built-in agent and Claude Code can then look at your screen, click, type, press keys and scroll, so you can ask, by text or voice, for tasks in other applications. It asks once per task before starting, and again before actions it judges to send, pay or delete; that judgement is the model's, so watch what it does and press Stop to take over. Screenshots are sent to your model provider **without masking**, are not stored by Eva, and need a model that reads images. X11 uses `xdotool`; Wayland uses the xdg-desktop-portal RemoteDesktop dialog (GNOME, KDE; not wlroots). Needs `python3-gi` and GTK 3. The feature is modelled on [Benson](https://github.com/kenveroworks/benson), an open-source Skydive alternative.
- **Agents:** pick the built-in agent or an installed CLI (Claude Code, Codex, OpenCode, Kiro, Gemini, Aider) under each message box. With no model configured, Eva starts on the first installed CLI.
- **Voice:** tap the microphone to speak a task. Every agent is asked to end with an "In short:" line, and only that recap is read aloud, without file paths or code.
- **Browser:** the built-in Chromium viewport supports tabs, navigation, clicking, typing, paste, and scrolling. EVA's browser tools operate the same project tab. Install Chrome/Chromium, or set `EVA_BROWSER_PATH`. EVA uses its own persistent browser profile; it does not reuse your normal browser's cookies. Some websites restrict automated/headless browsers.
- **Terminal:** a real PTY shell per project, with input, ANSI output, resize, and session reuse while switching views. Shells end when EVA exits; terminal commands run as your OS account.
- **Live changes:** the chat side panel shows inline diffs and polls the working tree, including edits made through commands and the embedded terminal. Existing uncommitted changes are labeled as working-tree changes.
- **MCP:** Settings → MCP integrations accepts a standard `mcpServers` JSON object or a single server config. Local stdio, Streamable HTTP, and legacy SSE are supported. Env variables and auth headers are stored in the keyring. Enable/disable, reconnect, remove, and inspect available tools there. HTTP authentication uses configured headers; an interactive OAuth login flow is not implemented.
- **Project continuity:** recent chats are grouped by project. Selected conversations, messages, tool calls/results, and drafts survive switching projects. Provider-neutral checkpoints are stored in SQLite after tool steps; switching models retains them. Long histories use bounded context plus `recall_conversation` to search the full archive. Interrupted actions are marked uncertain and must be inspected before retrying.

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

## Access model

Balanced is the default for new installations. Strict, read-only, and trusted presets remain available. **Full access** explicitly allows every agent tool without approval and permits filesystem paths and command working directories outside the project. It uses your OS account; it does not grant root privileges. The interactive terminal is a user-controlled shell.

Scoped file tools resolve real paths and reject escapes and sensitive paths. These application checks are not an operating-system sandbox for commands. Approval decisions are bound to a single tool call. Provider credentials and MCP environment/header secrets stay in the keyring; browser cookies stay in EVA's private Chromium profile. Model requests go directly to the configured provider.

The runtime control channel is stdin/stdout JSON-RPC. Browser automation additionally opens Chromium's debugging endpoint on loopback. See [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) for the implemented boundaries.

## Status

Feature-by-feature status, test results and known limitations live in [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md). Native screen/desktop perception is not implemented; website operation uses the built-in browser.

## License

MIT
