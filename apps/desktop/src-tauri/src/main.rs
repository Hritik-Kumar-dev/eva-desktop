// Tauri shell for Eva Desktop.
//
// Responsibilities:
//  - own the runtime sidecar process (stdin/stdout NDJSON JSON-RPC)
//  - forward runtime events to the renderer as `eva://event`
//  - detect crashes, restart with a bounded backoff, and fail pending calls
//  - deliver `eva://auth/callback` deep links to the runtime (never the renderer)
//
// The renderer never spawns processes and never sees credentials.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use tokio::time::timeout;

const PROTOCOL_VERSION: u64 = 1;
const RPC_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_RESTARTS: u32 = 3;

#[derive(Default)]
struct Shared {
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    stdin: AsyncMutex<Option<ChildStdin>>,
    child: AsyncMutex<Option<Child>>,
    next_id: AtomicU64,
    running: AtomicBool,
    restarts: AtomicU32,
    shutting_down: AtomicBool,
    detail: Mutex<String>,
    seen_deep_links: Mutex<HashSet<String>>,
}

impl Shared {
    fn set_detail(&self, detail: impl Into<String>) {
        if let Ok(mut guard) = self.detail.lock() {
            *guard = detail.into();
        }
    }

    fn detail(&self) -> String {
        self.detail
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn fail_pending(&self, message: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            for (_, sender) in pending.drain() {
                let _ = sender.send(Err(message.to_string()));
            }
        }
    }
}

struct RuntimeState {
    shared: Arc<Shared>,
}

#[derive(Deserialize)]
struct RpcRequest {
    method: String,
    #[serde(default)]
    params: Value,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("EVA_DATA_DIR") {
        return Ok(PathBuf::from(explicit));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("cannot resolve the app data directory: {error}"))?;
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
    Ok(dir)
}

/// Locate the runtime executable. Packaged builds use the bundled sidecar;
/// development builds fall back to running the TypeScript entry point with Bun.
fn resolve_runtime(_app: &AppHandle) -> Result<(String, Vec<String>), String> {
    if let Ok(explicit) = std::env::var("EVA_RUNTIME_BIN") {
        return Ok((explicit, Vec::new()));
    }

    #[cfg(debug_assertions)]
    {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let entry = manifest.join("../../../packages/runtime/src/main.ts");
        if entry.is_file() {
            let bun = std::env::var("EVA_BUN_BIN").unwrap_or_else(|_| "bun".to_string());
            return Ok((
                bun,
                vec!["run".to_string(), entry.to_string_lossy().to_string()],
            ));
        }
        return Err(format!(
            "Runtime entry point not found at {}. Build the sidecar with `bun run runtime:build` and set EVA_RUNTIME_BIN.",
            entry.display()
        ));
    }

    #[cfg(not(debug_assertions))]
    {
        if let Ok(resource_dir) = _app.path().resource_dir() {
            let exe = format!("eva-runtime{}", std::env::consts::EXE_SUFFIX);
            for candidate in [
                resource_dir.join(&exe),
                resource_dir.join("binaries").join(&exe),
                resource_dir.join("bin").join(&exe),
            ] {
                if candidate.is_file() {
                    return Ok((candidate.to_string_lossy().to_string(), Vec::new()));
                }
            }
        }

        Err("The bundled Eva runtime was not found. Reinstall Eva Desktop.".to_string())
    }
}

async fn spawn_runtime(app: &AppHandle, shared: Arc<Shared>) -> Result<(), String> {
    if let Some(mut child) = shared.child.lock().await.take() {
        let _ = child.kill().await;
    }

    let (program, args) = resolve_runtime(app)?;
    let dir = data_dir(app)?;
    let mut command = Command::new(&program);
    command
        .args(args)
        .env("EVA_DATA_DIR", &dir)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start the Eva runtime ({program}): {error}"))?;

    let stdin = child.stdin.take().ok_or("runtime stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("runtime stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("runtime stderr unavailable")?;

    *shared.stdin.lock().await = Some(stdin);
    *shared.child.lock().await = Some(child);
    shared.running.store(true, Ordering::SeqCst);
    shared.set_detail("runtime running");

    tokio::spawn(read_stdout(app.clone(), shared.clone(), stdout));
    tokio::spawn(read_stderr(stderr));
    Ok(())
}

async fn read_stderr(stderr: tokio::process::ChildStderr) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        eprintln!("[eva-runtime] {line}");
    }
}

// Boxed because the reader restarts the runtime on EOF, and the runtime spawns
// a new reader: the future is recursive and needs indirection.
fn read_stdout(
    app: AppHandle,
    shared: Arc<Shared>,
    stdout: tokio::process::ChildStdout,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    if line.trim().is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(&line) {
                        Ok(frame) => route_frame(&app, &shared, frame),
                        Err(error) => {
                            let _ = app.emit(
                                "eva://event",
                                json!({
                                    "type": "runtime.error",
                                    "code": "invalid_frame",
                                    "message": format!("Runtime produced invalid JSON: {error}")
                                }),
                            );
                        }
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    shared.set_detail(format!("runtime stdout error: {error}"));
                    break;
                }
            }
        }

        shared.running.store(false, Ordering::SeqCst);
        *shared.stdin.lock().await = None;
        shared.fail_pending("The Eva runtime stopped");

        if shared.shutting_down.load(Ordering::SeqCst) {
            return;
        }

        let _ = app.emit(
            "eva://event",
            json!({
                "type": "runtime.error",
                "code": "runtime_crashed",
                "message": "The local runtime stopped unexpectedly. Restarting…"
            }),
        );

        for attempt in 1..=MAX_RESTARTS {
            tokio::time::sleep(Duration::from_millis(400 * attempt as u64)).await;
            if shared.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            match spawn_runtime(&app, shared.clone()).await {
                Ok(()) => {
                    shared.restarts.fetch_add(1, Ordering::SeqCst);
                    shared.set_detail("runtime restarted");
                    let _ = app.emit(
                        "eva://event",
                        json!({
                            "type": "runtime.error",
                            "code": "runtime_restarted",
                            "message": "The local runtime was restarted."
                        }),
                    );
                    return;
                }
                Err(error) => {
                    shared.set_detail(error);
                }
            }
        }

        shared.set_detail("runtime failed to restart");
        let _ = app.emit(
            "eva://event",
            json!({
                "type": "runtime.error",
                "code": "runtime_unavailable",
                "message": "The local runtime could not be restarted. Restart Eva Desktop."
            }),
        );
    })
}

fn route_frame(app: &AppHandle, shared: &Shared, frame: Value) {
    if let Some(event) = frame.get("event") {
        let _ = app.emit("eva://event", event.clone());
        return;
    }

    let Some(id) = frame.get("id").and_then(Value::as_u64) else {
        return;
    };

    let sender = shared
        .pending
        .lock()
        .ok()
        .and_then(|mut pending| pending.remove(&id));

    let Some(sender) = sender else {
        return;
    };

    if let Some(error) = frame.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Runtime request failed");
        let hint = error
            .get("data")
            .and_then(|data| data.get("hint"))
            .and_then(Value::as_str);
        let full = match hint {
            Some(hint) => format!("{message} — {hint}"),
            None => message.to_string(),
        };
        let _ = sender.send(Err(full));
    } else {
        let _ = sender.send(Ok(frame.get("result").cloned().unwrap_or(Value::Null)));
    }
}

/// Deliver an `eva://` URL to the right consumer. Authentication callbacks go
/// to the runtime; GitHub App installation callbacks are only a UI notification.
/// URLs are de-duplicated because the single-instance plugin and the deep-link
/// plugin can both report the same cold-start argument.
async fn deliver_deep_link(app: AppHandle, shared: Arc<Shared>, url: tauri::Url) {
    let key = url.to_string();
    if let Ok(mut seen) = shared.seen_deep_links.lock() {
        if !seen.insert(key) {
            return;
        }
    }

    let host = url.host_str().unwrap_or_default();
    let path = url.path();

    if host == "github" && path == "/connected" {
        let installation = url
            .query_pairs()
            .find(|(key, _)| key == "installation_id")
            .map(|(_, value)| value.to_string())
            .unwrap_or_default();
        let _ = app.emit(
            "eva://event",
            json!({ "type": "github.connected", "installationId": installation }),
        );
        return;
    }

    if host != "auth" || path != "/callback" {
        return;
    }

    // A cold start or a runtime restart can race the callback. Wait for the
    // sidecar instead of dropping the authorization code on the floor.
    for _ in 0..120 {
        if shared.running.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    if !shared.running.load(Ordering::SeqCst) {
        let _ = app.emit(
            "eva://event",
            json!({
                "type": "runtime.error",
                "code": "auth_failed",
                "message": "The local runtime did not start in time to complete GitHub sign-in. Try again."
            }),
        );
        return;
    }

    if let Err(error) = rpc(&shared, "auth.complete", json!({ "url": url.to_string() })).await {
        let _ = app.emit(
            "eva://event",
            json!({
                "type": "runtime.error",
                "code": "auth_failed",
                "message": error
            }),
        );
    }
}

async fn rpc(shared: &Arc<Shared>, method: &str, params: Value) -> Result<Value, String> {
    if !shared.running.load(Ordering::SeqCst) {
        return Err("The Eva runtime is not running".to_string());
    }

    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = oneshot::channel();
    shared
        .pending
        .lock()
        .map_err(|_| "runtime state poisoned".to_string())?
        .insert(id, sender);

    let frame = json!({
        "v": PROTOCOL_VERSION,
        "id": id,
        "method": method,
        "params": params,
    });

    let write_result = {
        let mut guard = shared.stdin.lock().await;
        match guard.as_mut() {
            Some(stdin) => {
                let result = async {
                    stdin
                        .write_all(format!("{frame}\n").as_bytes())
                        .await
                        .map_err(|error| error.to_string())?;
                    stdin.flush().await.map_err(|error| error.to_string())
                }
                .await;
                result
            }
            None => Err("The Eva runtime is not accepting requests".to_string()),
        }
    };

    if let Err(error) = write_result {
        if let Ok(mut pending) = shared.pending.lock() {
            pending.remove(&id);
        }
        return Err(error);
    }

    match timeout(RPC_TIMEOUT, receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("The runtime dropped the request".to_string()),
        Err(_) => {
            if let Ok(mut pending) = shared.pending.lock() {
                pending.remove(&id);
            }
            Err(format!("Runtime request '{method}' timed out"))
        }
    }
}

#[tauri::command]
async fn runtime_rpc(state: State<'_, RuntimeState>, request: RpcRequest) -> Result<Value, String> {
    rpc(&state.shared, &request.method, request.params).await
}

#[tauri::command]
async fn runtime_status(state: State<'_, RuntimeState>) -> Result<Value, String> {
    Ok(json!({
        "running": state.shared.running.load(Ordering::SeqCst),
        "restarts": state.shared.restarts.load(Ordering::SeqCst),
        "detail": state.shared.detail(),
    }))
}

fn trigger_voice(app: &AppHandle) {
    let handle = app.clone();
    let shared = app.state::<RuntimeState>().shared.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = rpc(&shared, "voice.toggle", json!({})).await {
            let _ = handle.emit(
                "eva://event",
                json!({"type":"voice.state","state":"error","message":error}),
            );
        }
    });
}

async fn gsettings(args: &[&str]) -> Result<String, String> {
    let output = Command::new("gsettings")
        .args(args)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[tauri::command]
async fn configure_voice_shortcut(
    app: AppHandle,
    shortcut: String,
    enabled: bool,
) -> Result<Value, String> {
    let normalized = shortcut.replace("Ctrl+", "Control+");
    let parsed: Shortcut = normalized
        .parse()
        .map_err(|e| format!("Invalid shortcut: {e}"))?;
    if std::env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .to_uppercase()
        .contains("GNOME")
    {
        // GNOME's compositor owns this binding, so it also works under Wayland.
        const PATH: &str =
            "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/eva-voice/";
        const SCHEMA: &str = "org.gnome.settings-daemon.plugins.media-keys";
        let raw = gsettings(&["get", SCHEMA, "custom-keybindings"]).await?;
        let mut paths: Vec<String> = raw
            .split('\'')
            .filter(|s| s.starts_with('/') && s.ends_with('/'))
            .map(String::from)
            .collect();
        let parts: Vec<&str> = shortcut.split('+').collect();
        let mut binding = String::new();
        for part in &parts[..parts.len().saturating_sub(1)] {
            binding.push_str(match part.to_lowercase().as_str() {
                "ctrl" | "control" => "<Control>",
                "alt" => "<Alt>",
                "shift" => "<Shift>",
                "super" | "meta" => "<Super>",
                _ => return Err("Use Ctrl, Alt, Shift or Super modifiers.".into()),
            });
        }
        let key = parts.last().copied().unwrap_or("Space");
        binding.push_str(if key.eq_ignore_ascii_case("space") {
            "space"
        } else {
            key
        });
        if enabled {
            for existing in paths.iter().filter(|p| p.as_str() != PATH) {
                let schema = format!(
                    "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:{existing}"
                );
                let current = gsettings(&["get", &schema, "binding"]).await?;
                if current.trim_matches('\'').trim_matches('"') == binding {
                    return Err("That shortcut belongs to another custom binding. Choose a different shortcut.".into());
                }
            }
            let executable = std::env::var("APPIMAGE")
                .map(PathBuf::from)
                .unwrap_or(std::env::current_exe().map_err(|e| e.to_string())?);
            let command = format!(
                "{} --voice-toggle",
                serde_json::to_string(&executable.to_string_lossy()).map_err(|e| e.to_string())?
            );
            let schema =
                format!("org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:{PATH}");
            for (name, value) in [
                ("name", "Eva voice".to_string()),
                ("command", command),
                ("binding", binding),
            ] {
                let quoted = serde_json::to_string(&value).map_err(|e| e.to_string())?;
                gsettings(&["set", &schema, name, &quoted]).await?;
            }
            if !paths.iter().any(|p| p == PATH) {
                paths.push(PATH.into());
            }
        } else {
            paths.retain(|p| p != PATH);
        }
        let list = serde_json::to_string(&paths).map_err(|e| e.to_string())?;
        gsettings(&["set", SCHEMA, "custom-keybindings", &list]).await?;
        return Ok(json!({"registered":enabled,"backend":"GNOME","shortcut":shortcut}));
    }
    if std::env::var("XDG_SESSION_TYPE").unwrap_or_default() == "wayland" {
        return Err("On this Wayland desktop, bind your shortcut to: eva-desktop --voice-toggle in system keyboard settings.".into());
    }
    app.global_shortcut()
        .unregister_all()
        .map_err(|e| e.to_string())?;
    if enabled {
        app.global_shortcut()
            .register(parsed)
            .map_err(|e| e.to_string())?;
    }
    Ok(json!({"registered":enabled,"backend":"Global shortcut","shortcut":shortcut}))
}

fn main() {
    tauri::Builder::default()
        // Must be registered first: on Linux the OS launches a second process for
        // eva:// URLs and this forwards the URL to the running instance.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // With the `deep-link` feature the plugin also forwards these, but
            // schemes registered at runtime are not always known to it yet.
            let Some(state) = app.try_state::<RuntimeState>() else {
                return;
            };
            let shared = state.shared.clone();
            for arg in argv {
                if arg == "--voice-toggle" {
                    trigger_voice(app);
                    continue;
                }
                if let Ok(url) = tauri::Url::parse(&arg) {
                    if url.scheme() == "eva" {
                        tauri::async_runtime::spawn(deliver_deep_link(
                            app.clone(),
                            shared.clone(),
                            url,
                        ));
                    }
                }
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        trigger_voice(app);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let shared = Arc::new(Shared::default());
            app.manage(RuntimeState {
                shared: shared.clone(),
            });

            // Development builds and AppImages have no install-time desktop
            // entry, so register `eva://` for this executable now.
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            {
                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("[eva] deep link registration failed: {error}");
                }
            }

            let handle = app.handle().clone();
            let startup_shared = shared.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = spawn_runtime(&handle, startup_shared.clone()).await {
                    startup_shared.set_detail(error.clone());
                    let _ = handle.emit(
                        "eva://event",
                        json!({
                            "type": "runtime.error",
                            "code": "runtime_unavailable",
                            "message": error
                        }),
                    );
                } else {
                    if let Ok(status) = rpc(&startup_shared, "voice.status", json!({})).await {
                        let shortcut = status["config"]["shortcut"]
                            .as_str()
                            .unwrap_or("Ctrl+Space")
                            .to_string();
                        let enabled = status["config"]["enabled"].as_bool().unwrap_or(false);
                        if let Err(error) =
                            configure_voice_shortcut(handle.clone(), shortcut, enabled).await
                        {
                            let _ = handle.emit(
                                "eva://event",
                                json!({"type":"voice.state","state":"error","message":error}),
                            );
                        }
                    }
                    if std::env::args().any(|arg| arg == "--voice-toggle") {
                        trigger_voice(&handle);
                    }
                }
            });

            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let handle = deep_link_handle.clone();
                let state = handle.state::<RuntimeState>();
                let shared = state.shared.clone();
                for url in event.urls() {
                    tauri::async_runtime::spawn(deliver_deep_link(
                        handle.clone(),
                        shared.clone(),
                        url,
                    ));
                }
            });

            // The URL that launched a cold start is not delivered through
            // `on_open_url`; pick it up once the runtime is on its way.
            let current_handle = app.handle().clone();
            let current_shared = shared.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(Some(urls)) = current_handle.deep_link().get_current() {
                    for url in urls {
                        deliver_deep_link(current_handle.clone(), current_shared.clone(), url)
                            .await;
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            runtime_rpc,
            runtime_status,
            configure_voice_shortcut
        ])
        .run(tauri::generate_context!())
        .expect("error while running Eva Desktop");
}
