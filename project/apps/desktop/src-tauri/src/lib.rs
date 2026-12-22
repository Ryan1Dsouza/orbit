mod credentials;
mod pty_host;
mod worker;

use pty_host::{
    PtyOutputEvent, PtyReattachResponse, PtySessionInfo, PtySessionManager, PtySpawnRequest,
};
use serde_json::Value;
use std::sync::Arc;
use tauri::{Emitter, Manager, RunEvent, State};
use worker::{
    DiagnosticEvent, DiscoveryResponse, RunPromptRequest, WorkerManager, WorkerStatusResponse,
};

#[tauri::command]
fn get_worker_status(manager: State<'_, WorkerManager>) -> WorkerStatusResponse {
    manager.status()
}

#[tauri::command]
async fn discover_agents(manager: State<'_, WorkerManager>) -> Result<DiscoveryResponse, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.discover_agents())
        .await
        .map_err(|err| format!("Discovery task failed: {err}"))
}

#[tauri::command]
async fn probe_providers(manager: State<'_, WorkerManager>) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.probe_providers())
        .await
        .map_err(|err| format!("Provider probe task failed: {err}"))?
}

#[tauri::command]
async fn run_prompt(
    manager: State<'_, WorkerManager>,
    request: RunPromptRequest,
) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.run_prompt(request))
        .await
        .map_err(|err| format!("Prompt task failed: {err}"))?
}

#[tauri::command]
async fn cancel_prompt(
    manager: State<'_, WorkerManager>,
    request_id: String,
) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.cancel_prompt(request_id))
        .await
        .map_err(|err| format!("Cancel task failed: {err}"))?
}

#[tauri::command]
async fn worker_call(
    manager: State<'_, WorkerManager>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    let payload = params.unwrap_or_else(|| serde_json::json!({}));
    tauri::async_runtime::spawn_blocking(move || mgr.call_allowlisted(&method, payload))
        .await
        .map_err(|err| format!("Worker call failed: {err}"))?
}

/// Saves the key only after the provider accepts it. The key is never returned or logged.
#[tauri::command]
async fn connect_provider(
    manager: State<'_, WorkerManager>,
    provider: String,
    key: String,
    base_url: Option<String>,
) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let key = key.trim();
        let checked = mgr.check_key(&provider, key, base_url)?;
        if checked.get("ok").and_then(Value::as_bool) == Some(true) {
            credentials::save(&provider, key)?;
            mgr.set_key(&provider, Some(key))?;
        }
        Ok(checked)
    })
    .await
    .map_err(|err| format!("Connect task failed: {err}"))?
}

#[tauri::command]
async fn disconnect_provider(
    manager: State<'_, WorkerManager>,
    provider: String,
) -> Result<Value, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        credentials::remove(&provider)?;
        mgr.set_key(&provider, None)
    })
    .await
    .map_err(|err| format!("Disconnect task failed: {err}"))?
}

#[tauri::command]
async fn restart_worker(manager: State<'_, WorkerManager>) -> Result<WorkerStatusResponse, String> {
    let mgr = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.restart())
        .await
        .map_err(|err| format!("Restart task failed: {err}"))
}

#[tauri::command]
fn get_diagnostics(manager: State<'_, WorkerManager>) -> Vec<DiagnosticEvent> {
    manager.diagnostics()
}

#[tauri::command]
async fn pty_spawn_session(
    pty: State<'_, PtySessionManager>,
    request: PtySpawnRequest,
) -> Result<PtySessionInfo, String> {
    let mgr = pty.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.spawn_session(request))
        .await
        .map_err(|err| format!("PTY spawn task failed: {err}"))?
}

#[tauri::command]
fn pty_list_sessions(pty: State<'_, PtySessionManager>) -> Vec<PtySessionInfo> {
    pty.list_sessions()
}

#[tauri::command]
fn pty_write_input(
    pty: State<'_, PtySessionManager>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    pty.write_user_input(&session_id, &data)
}

#[tauri::command]
fn pty_resize(
    pty: State<'_, PtySessionManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<PtySessionInfo, String> {
    pty.resize(&session_id, cols, rows)
}

#[tauri::command]
fn pty_detach(
    pty: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<PtySessionInfo, String> {
    pty.detach(&session_id)
}

#[tauri::command]
fn pty_reattach(
    pty: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<PtyReattachResponse, String> {
    pty.reattach(&session_id)
}

#[tauri::command]
fn pty_takeover(
    pty: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<PtySessionInfo, String> {
    pty.takeover(&session_id)
}

#[tauri::command]
fn pty_resume(
    pty: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<PtySessionInfo, String> {
    pty.resume(&session_id)
}

#[tauri::command]
fn pty_stop_session(
    pty: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<PtySessionInfo, String> {
    pty.stop_session(&session_id)
}

#[tauri::command]
async fn pick_project_folder(title: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = title
        .unwrap_or_else(|| "Select project folder".to_string())
        .replace('\'', "")
        .replace('"', "");
    tauri::async_runtime::spawn_blocking(move || open_native_folder_dialog(&dialog_title))
        .await
        .map_err(|err| format!("Folder dialog task failed: {err}"))?
}

fn open_native_folder_dialog(title: &str) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; \
             $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
             $d.Description = '{}'; \
             $d.ShowNewFolderButton = $true; \
             if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ [Console]::Out.Write($d.SelectedPath) }}",
            title.replace('\'', "''")
        );
        let output = Command::new("powershell")
            .args(["-NoProfile", "-STA", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|err| format!("Failed to open Windows folder dialog: {err}"))?;
        if !output.status.success() {
            return Err("Native folder picker exited unexpectedly.".to_string());
        }
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if raw.is_empty() {
            return Ok(None);
        }
        let canon = std::fs::canonicalize(&raw)
            .map(|p| {
                let s = p.display().to_string();
                s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
            })
            .unwrap_or(raw);
        return Ok(Some(canon));
    }

    #[cfg(target_os = "macos")]
    {
        let script = format!("POSIX path of (choose folder with prompt \"{}\")", title);
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|err| format!("Failed to open macOS folder dialog: {err}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(if raw.is_empty() { None } else { Some(raw) });
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let output = std::process::Command::new("zenity")
            .args(["--file-selection", "--directory", "--title", title])
            .output()
            .map_err(|err| format!("Failed to open Linux folder dialog: {err}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(if raw.is_empty() { None } else { Some(raw) });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let diag_handle = app.handle().clone();
            let prompt_handle = app.handle().clone();
            let resource_dir = app.path().resource_dir().ok();
            let diag_emitter = Arc::new(move |event: &DiagnosticEvent| {
                let _ = diag_handle.emit("relay://diagnostic", event);
            });
            let prompt_emitter = Arc::new(move |event: &Value| {
                if event.get("__kind").and_then(|v| v.as_str()) == Some("team_event") {
                    if let Some(payload) = event.get("payload") {
                        let _ = prompt_handle.emit("relay://team-event", payload);
                    }
                } else {
                    let _ = prompt_handle.emit("relay://prompt-event", event);
                }
            });
            let manager = WorkerManager::new(resource_dir, Some(diag_emitter), Some(prompt_emitter));
            app.manage(manager);

            let pty_out_handle = app.handle().clone();
            let pty_st_handle = app.handle().clone();
            let pty_out_emitter = Arc::new(move |ev: &PtyOutputEvent| {
                let _ = pty_out_handle.emit("relay://pty-output", ev);
            });
            let pty_st_emitter = Arc::new(move |info: &PtySessionInfo| {
                let _ = pty_st_handle.emit("relay://pty-status", info);
            });
            let pty_manager = PtySessionManager::new(Some(pty_out_emitter), Some(pty_st_emitter));
            app.manage(pty_manager);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_worker_status,
            discover_agents,
            probe_providers,
            run_prompt,
            cancel_prompt,
            worker_call,
            connect_provider,
            disconnect_provider,
            restart_worker,
            get_diagnostics,
            pick_project_folder,
            pty_spawn_session,
            pty_list_sessions,
            pty_write_input,
            pty_resize,
            pty_detach,
            pty_reattach,
            pty_takeover,
            pty_resume,
            pty_stop_session
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(pty) = app_handle.try_state::<PtySessionManager>() {
                pty.shutdown_all();
            }
            if let Some(manager) = app_handle.try_state::<WorkerManager>() {
                manager.shutdown();
            }
        }
    });
}
