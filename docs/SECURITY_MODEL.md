# Eva Desktop — implemented access model

## Agent permissions

The runtime owns tool execution, policy, persistence, and approvals. Presets are `readonly`, `strict`, `balanced`, `trusted`, and `full-access`. New installations default to balanced. Trusted still prompts for external/destructive actions. Full access is an explicit opt-out: every category is allowed and file paths/command working directories can leave the project. It uses the current OS account and does not automatically elevate privileges.

Scoped filesystem tools use realpath and ancestor checks, reject escaping symlinks, and deny sensitive paths. The explicit absolute-file tool has its own checks. These checks are **not an OS process sandbox**: commands may access resources available to the OS account. Commands are spawned with argv; explicit shell mode is classified as high impact. Their inherited environment is filtered, they have timeouts/output caps, and cancellation terminates their process group. The embedded terminal is an interactive user-controlled shell with the user's environment and permissions.

Approvals bind tool arguments, workspace, and category to a single expiring fingerprint. Cancellation denies pending approvals. After a crash, interrupted tasks are marked cancelled; pending actions are not automatically replayed. Voice can approve/deny when exactly one permission is pending in the capture's project. The permission is spoken and remains visible in the UI.

## Local data and credentials

Provider API keys, refresh tokens, and MCP env/header credentials are stored in the Linux keyring with `secret-tool`. There is no plaintext credential fallback. Non-secret provider/server settings, conversations, task metadata, and provider-neutral tool context are stored in SQLite. Tool outputs and user-provided content may themselves contain sensitive data; full-access mode does not make them safe to publish.

Browser cookies and website storage live in EVA's separate Chromium profile under its data directory. They are not placed in the provider keyring or copied from the user's normal browser. The profile and voice working directories are created with private permissions. Temporary audio clips are removed after processing/cancellation. Local models persist for offline use. Drafts are stored locally by project and conversation.

## Voice and global shortcuts

Recording starts only on an explicit microphone button/shortcut and stops on a second toggle, cancellation, or the two-minute limit. Runtime state drives the listening indicator. Beginning capture stops existing playback to avoid transcribing EVA's own response. API voice sends recorded audio or response text to the selected speech-compatible provider. Local voice uses Whisper/Piper after a one-time dependency/model download. Cloud-disable settings apply to cloud speech providers too.

GNOME uses an EVA-owned custom keyboard binding, preserving unrelated custom bindings. X11 uses the native shortcut plugin. Other Wayland desktops can bind the single-instance command manually. The minimized renderer does not own audio capture: the shortcut reaches the runtime. No wake-word or permanent microphone listener runs.

## Website and MCP execution

Chromium runs in a separate profile with its normal browser sandbox. Its CDP endpoint binds loopback on an ephemeral port; other same-user processes should be considered trusted. Renderer input and agent browser actions use the same project tab. Websites are untrusted content. Browser action tools use the external category; full access permits them automatically. Downloads go to the app's downloads directory.

Configured MCP stdio servers execute local commands chosen by the user. HTTP/SSE servers receive configured headers only at their configured endpoint. MCP results enter model context. Servers are trusted integrations, not sandboxed programs; read-only annotations inform tool categorization but are not a security boundary. Missing/broken integrations do not prevent the remaining agent tools from running. Interactive MCP OAuth is not implemented.

## IPC and account service

The runtime control channel is parent-owned stdin/stdout NDJSON, with schema validation. The renderer uses Tauri IPC and has no direct Node filesystem/process API. Exposed RPC methods intentionally permit filesystem edits and terminal input, so renderer compromise has access to those capabilities. The runtime does not open a control-network listener; Chromium uses the separate loopback endpoint described above.

The account/GitHub service receives account and repository integration data, not chat context, local code, terminal output, or provider credentials. Model requests go directly to the configured model provider. Git uses the user's ambient credential helper/SSH agent. OAuth uses state/PKCE; refresh tokens rotate; webhooks validate HMAC and delivery IDs. Historical verification and remaining packaging/webhook limitations are in IMPLEMENTATION_STATUS.md.
