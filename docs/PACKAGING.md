# Packaging Eva Desktop

## Prerequisites

- Linux (tested target: Ubuntu with GNOME, Wayland)
- Rust toolchain ≥ 1.90
- Bun ≥ 1.4.2
- `webkit2gtk-4.1`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`
- Voice: FFmpeg, Python 3 with venv support (or uv); local models install from Settings.
- Browser: Google Chrome or Chromium, optionally selected with `EVA_BROWSER_PATH`.
- Runtime: `libsecret-tools` (provides `secret-tool`; declared as a `.deb` dependency) and a running keyring daemon
- Tauri CLI (installed as a workspace dev dependency; use `bunx tauri`)

Packaged releases do **not** require Bun or Rust on the user's machine: the runtime is compiled into a single executable and bundled with the app.

A running keyring daemon (gnome-keyring or KWallet) is required to persist the GitHub refresh token and provider API keys. Without one, Eva still runs and signs in for the current session, but shows a warning and cannot restore the session after restart.

## Build

```bash
bun install
bun run check-types
bun test

# 1. Compile the local runtime (Bun --compile) into src-tauri/binaries/eva-runtime
bun run runtime:build

# 2. Build the desktop app and Linux bundles
bun run desktop:tauri:build
```

Outputs (under `apps/desktop/src-tauri/target/release/bundle/`):

- `deb/Eva_0.1.0_amd64.deb`
- `appimage/Eva_0.1.0_amd64.AppImage`

The runtime is bundled as a Tauri resource at `binaries/eva-runtime`; the shell prefers `EVA_RUNTIME_BIN`, then the resource, then (debug builds only) `packages/runtime/src/main.ts` with Bun.

## Desktop integration

- The `eva://` scheme is registered by the packaged desktop entry. The `.deb` entry uses `Exec=eva-desktop %u` (via `src-tauri/eva.desktop`), so the callback URL is passed to the app.
- The AppImage needs a desktop entry for deep links; run the AppImage once, or install the generated `.desktop` file, before testing OAuth returns.
- Voice hotkeys: GNOME registers an EVA-owned custom binding without replacing other bindings. Other X11 desktops use the global-shortcut plugin; other Wayland desktops need a system binding to `eva-desktop --voice-toggle`. Disable voice in Settings to remove EVA’s binding.
- No background service is installed. The runtime is a child process of the app and stops when the app exits.

## Install / uninstall

```bash
sudo apt install ./Eva_0.1.0_amd64.deb   # Debian/Ubuntu; resolves libsecret-tools
# or
chmod +x Eva_0.1.0_amd64.AppImage && ./Eva_0.1.0_amd64.AppImage
```

Uninstall:

```bash
sudo dpkg -r eva        # or the package name shown by `dpkg -l | grep -i eva`
rm -rf ~/.local/share/dev.eva.desktop   # local SQLite database and logs
```

Removing the app does not touch keyring entries. Delete them with:

```bash
secret-tool clear service eva-desktop key auth.refresh
# provider keys: one entry per provider id
```

## Updates

There is no auto-updater yet. Reinstall the newer `.deb`/AppImage. A signed Tauri updater is the intended next step; it needs an update endpoint and signing keys, so it is deliberately not enabled.

## Release checks

1. `bun test` and `bun run check-types` pass.
2. Fresh install on Ubuntu GNOME Wayland: app launches, runtime starts (sidebar shows "Runtime ready").
3. Onboarding completes with a local Ollama model and with one BYOK provider.
4. A coding task runs against a test repository, with command approval.
5. After a system install, `xdg-open "eva://auth/callback?..."` returns to the running app after GitHub login.
6. Uninstall removes the app and leaves the keyring/user data as documented.
