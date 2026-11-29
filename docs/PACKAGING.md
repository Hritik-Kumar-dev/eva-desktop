# Packaging Eva Desktop

Eva builds native bundles for Linux, macOS and Windows from the same source tree; the Tauri shell, runtime sidecar and UI are platform-independent, and the build picks the host platform's targets.

## Prerequisites

Common: Rust toolchain ≥ 1.90, Bun ≥ 1.4.2, Git, and a Tauri CLI (installed as a workspace dev dependency; use `bunx tauri`).

Platform toolchains and Tauri 2 system dependencies:

- **Linux:** `webkit2gtk-4.1`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev` (plus `libsecret-tools` and a running keyring daemon for credential persistence).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`); the build produces `.app` and `.dmg`.
- **Windows:** Microsoft C++ Build Tools and WebView2; the build produces `.msi` (WiX) and `.exe` (NSIS).

Voice: FFmpeg (with PulseAudio on Linux, AVFoundation on macOS, or DirectShow on Windows), Python 3 with venv support (or `uv`); local models install from Settings.

Browser: Google Chrome, Chromium or Microsoft Edge, optionally selected with `EVA_BROWSER_PATH`.

Packaged releases do **not** require Bun or Rust on the user's machine: the runtime is compiled into a single executable and bundled with the app.

On Linux, a running keyring daemon (gnome-keyring or KWallet) is required to persist the GitHub refresh token and provider API keys. On macOS the login Keychain is used, and Windows secrets are DPAPI-encrypted under the app data directory. Without the store, Eva still runs and signs in for the current session, but shows a warning and cannot restore the session after restart.

## Build

```bash
bun install
bun run check-types
bun test

# 1. Compile the local runtime (Bun --compile) into src-tauri/binaries/
#    (eva-runtime on Linux/macOS, eva-runtime.exe on Windows)
bun run runtime:build

# 2. Build the desktop app and this OS's bundles
bun run desktop:tauri:build
```

The whole `src-tauri/binaries/` directory is bundled as a Tauri resource; the shell looks for `eva-runtime` (or `eva-runtime.exe` on Windows) in the resource directory. The shell prefers `EVA_RUNTIME_BIN`, then the bundled resource, then (debug builds only) `packages/runtime/src/main.ts` with Bun.

Cross-compiling is possible with `EVA_BUN_TARGET` (`bun-linux-x64`, `bun-darwin-arm64`, `bun-windows-x64`, …), but Tauri bundles must still be produced on the target OS (or with a full cross toolchain), because the native shell and installers are platform-specific.

Outputs (under `apps/desktop/src-tauri/target/release/bundle/`):

- Linux: `deb/Eva_0.1.0_amd64.deb`, `appimage/Eva_0.1.0_amd64.AppImage`
- macOS: `macos/Eva.app`, `dmg/Eva_0.1.0_<arch>.dmg`
- Windows: `msi/Eva_0.1.0_x64_en-US.msi`, `nsis/Eva_0.1.0_x64-setup.exe`

The icon set in `src-tauri/icons/` includes `.png`, `.icns` (macOS) and `.ico` (Windows) assets.

## Running in development

`bun run desktop:tauri:dev` starts the Vite dev server and a debug build of the app. On Linux it also handles one known WebKitGTK problem: gnome-settings-daemon 50 moved the font-rendering keys out of `org.gnome.settings-daemon.plugins.xsettings`, while WebKitGTK still reads `antialiasing` from that schema and aborts with `GLib-GIO-ERROR: Settings schema ... does not contain a key named 'antialiasing'`. When that key is missing on a Wayland session, the launcher sets `GDK_BACKEND=x11` (through XWayland) for the app; set `GDK_BACKEND` yourself to override the choice.

## Desktop integration

- The `eva://` scheme is registered on first launch (Linux/Windows) and from the bundle's URL types (macOS). Linux `.deb` installations also ship a desktop entry with `Exec=eva-desktop %u` (via `src-tauri/eva.desktop`).
- The AppImage needs a desktop entry for deep links; run the AppImage once, or install the generated `.desktop` file, before testing OAuth returns.
- Voice hotkeys: GNOME registers an EVA-owned custom binding without replacing other bindings. Other X11 desktops and macOS/Windows use the global-shortcut plugin; other Wayland desktops need a system binding to `eva-desktop --voice-toggle`. Disable voice in Settings to remove EVA’s binding.
- No background service is installed. The runtime is a child process of the app and stops when the app exits.

## Install / uninstall

```bash
# Linux (Debian/Ubuntu)
sudo apt install ./Eva_0.1.0_amd64.deb
# or
chmod +x Eva_0.1.0_amd64.AppImage && ./Eva_0.1.0_amd64.AppImage

# macOS
open Eva_0.1.0_<arch>.dmg   # then drag Eva.app to Applications

# Windows
# run Eva_0.1.0_x64-setup.exe or the .msi installer
```

Uninstall:

```bash
# Linux
sudo dpkg -r eva
rm -rf ~/.local/share/eva-desktop

# macOS
rm -rf /Applications/Eva.app
rm -rf ~/Library/Application\ Support/eva-desktop

# Windows
# Settings → Apps → Eva → Uninstall
# then remove %APPDATA%\eva-desktop
```

Removing the app does not touch stored credentials. Delete them with:

```bash
# Linux
secret-tool clear service eva-desktop key auth.refresh

# macOS
security delete-generic-password -s eva-desktop -a auth.refresh

# Windows: remove the DPAPI files under %APPDATA%\eva-desktop\secrets
```

Provider keys use one entry per provider id.

## Updates

There is no auto-updater yet. Reinstall the newer bundle for your OS. A signed Tauri updater is the intended next step; it needs an update endpoint and signing keys, so it is deliberately not enabled.

## Release checks

1. `bun test` and `bun run check-types` pass.
2. Fresh install launches on each target OS and the runtime starts (sidebar shows “Local runtime connected”).
3. Onboarding completes with a local Ollama model and with one BYOK provider, and the provider key survives an app restart (Keychain/DPAPI/keyring).
4. A coding task runs against a test repository, with command approval, including `shell: true` commands on Windows.
5. After a system install, opening `eva://auth/callback?...` returns to the running app after GitHub login.
6. Uninstall removes the app and leaves stored credentials/user data as documented.
