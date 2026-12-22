use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_SCROLLBACK_BYTES: usize = 128 * 1024;
const MIN_COLS: u16 = 20;
const MAX_COLS: u16 = 300;
const MIN_ROWS: u16 = 5;
const MAX_ROWS: u16 = 120;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PtyControlMode {
    Automated,
    HumanTakeover,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionInfo {
    pub session_id: String,
    pub task_id: String,
    pub project_root: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: String,
    pub role: String,
    pub provider: String,
    pub model_id: String,
    pub executable: String,
    pub pid: Option<u32>,
    pub status: String, // "running" | "takeover" | "stopped" | "exited" | "failed"
    pub control_mode: PtyControlMode,
    pub fence_token: u64,
    pub attached: bool,
    pub is_live: bool,
    pub cols: u16,
    pub rows: u16,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnRequest {
    pub session_id: String,
    pub task_id: String,
    pub project_root: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: String,
    pub role: String,
    pub provider: String,
    pub model_id: String,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputEvent {
    pub session_id: String,
    pub data: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyReattachResponse {
    pub info: PtySessionInfo,
    pub scrollback: String,
    pub is_live: bool,
}

pub type PtyOutputEmitter = Arc<dyn Fn(&PtyOutputEvent) + Send + Sync>;
pub type PtyStatusEmitter = Arc<dyn Fn(&PtySessionInfo) + Send + Sync>;

struct ActivePtySession {
    info: PtySessionInfo,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    scrollback: String,
    output_seq: u64,
}

#[derive(Clone)]
pub struct PtySessionManager {
    sessions: Arc<Mutex<HashMap<String, ActivePtySession>>>,
    fence_seq: Arc<Mutex<u64>>,
    output_emitter: Option<PtyOutputEmitter>,
    status_emitter: Option<PtyStatusEmitter>,
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clamp_cols(cols: Option<u16>) -> u16 {
    cols.unwrap_or(100).clamp(MIN_COLS, MAX_COLS)
}

fn clamp_rows(rows: Option<u16>) -> u16 {
    rows.unwrap_or(28).clamp(MIN_ROWS, MAX_ROWS)
}

fn is_valid_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 96
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == ':' || c == '/')
}

fn strip_windows_prefix(path: &Path) -> String {
    let s = path.display().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

/// Validates that the worktree path exists, is a directory, is canonical, and is not a drive root.
pub fn validate_worktree_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("worktree_path is required.".to_string());
    }
    if trimmed.contains('\0') {
        return Err("Invalid null byte in worktree_path.".to_string());
    }
    let canon = std::fs::canonicalize(trimmed)
        .map_err(|e| format!("Worktree path does not exist or is inaccessible: {e}"))?;
    if !canon.is_dir() {
        return Err("Worktree path must be a directory.".to_string());
    }
    if canon.parent().is_none() {
        return Err("Refusing to spawn PTY in filesystem root.".to_string());
    }
    Ok(canon)
}

/// Redacts common secret tokens/assignments before buffering scrollback or emitting UI events.
pub fn redact_terminal_text(input: &str) -> String {
    let mut out = input.to_string();
    for prefix in ["sk-", "gsk_", "AIza", "ghp_", "AKIA"] {
        let mut search_from = 0usize;
        while let Some(rel_idx) = out[search_from..].find(prefix) {
            let start = search_from + rel_idx;
            let rest = &out[start + prefix.len()..];
            let token_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .count();
            if token_len >= 12 {
                let end = start + prefix.len() + token_len;
                let replacement = format!("{prefix}[REDACTED]");
                out.replace_range(start..end, &replacement);
                search_from = start + replacement.len();
            } else {
                search_from = start + prefix.len();
            }
        }
    }
    if out.contains("BEGIN PRIVATE KEY") || out.contains("BEGIN RSA PRIVATE KEY") {
        return "[REDACTED PRIVATE KEY BLOCK]\n".to_string();
    }
    for kw in ["GROQ_API_KEY=", "GEMINI_API_KEY=", "OPENAI_API_KEY=", "ANTHROPIC_API_KEY=", "CODEX_API_KEY="] {
        let mut search_from = 0usize;
        while let Some(rel_idx) = out[search_from..].find(kw) {
            let start = search_from + rel_idx + kw.len();
            let val_len = out[start..]
                .bytes()
                .take_while(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\''))
                .count();
            if val_len >= 4 {
                out.replace_range(start..start + val_len, "[REDACTED]");
                search_from = start + "[REDACTED]".len();
            } else {
                search_from = start;
            }
        }
    }
    out
}

fn append_bounded_scrollback(buf: &mut String, chunk: &str) {
    buf.push_str(chunk);
    if buf.len() > MAX_SCROLLBACK_BYTES {
        let mut cut = buf.len() - MAX_SCROLLBACK_BYTES;
        while cut < buf.len() && !buf.is_char_boundary(cut) {
            cut += 1;
        }
        buf.drain(0..cut);
    }
}

fn copy_safe_env(cmd: &mut CommandBuilder, provider: &str) {
    cmd.env_clear();
    // Deduplicate case-insensitively so Windows CreateProcessW never sees duplicate keys.
    let allow = [
        "PATH",
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "PATHEXT",
        "LANG",
        "OS",
    ];
    for key in allow {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if provider == "ollama" {
        cmd.env("OLLAMA_HOST", "127.0.0.1:11434");
    }
}

fn resolve_ollama_executable() -> Result<String, String> {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let candidate = PathBuf::from(local)
            .join("Programs")
            .join("Ollama")
            .join("ollama.exe");
        if candidate.is_file() {
            return Ok(candidate.display().to_string());
        }
    }
    #[cfg(windows)]
    {
        if let Ok(out) = std::process::Command::new("where.exe")
            .arg("ollama")
            .output()
        {
            if out.status.success() {
                if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                    let trimmed = first.trim();
                    if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                        return Ok(trimmed.to_string());
                    }
                }
            }
        }
    }
    Err("Ollama executable not found. Install Ollama locally and ensure `ollama serve` runs on 127.0.0.1:11434.".to_string())
}

/// Maps ONLY approved executable adapters with fixed argv — zero shell interpolation of model text.
fn build_approved_command(provider: &str, model_id: &str, worktree: &Path) -> Result<(String, CommandBuilder), String> {
    if !is_valid_id(model_id) {
        return Err(format!("Invalid model identifier: {model_id}"));
    }
    match provider {
        "ollama" => {
            let exe = resolve_ollama_executable()?;
            let mut cmd = CommandBuilder::new(&exe);
            cmd.arg("run");
            cmd.arg(model_id);
            cmd.cwd(strip_windows_prefix(worktree));
            copy_safe_env(&mut cmd, "ollama");
            Ok((exe, cmd))
        }
        "opencode" => Err(
            "Interactive OpenCode PTY is gated: OpenCode CLI currently uses strict deny-all managed execution and honors 429 cooldown. Use the managed Team route instead of spawning an ungated interactive shell."
                .to_string(),
        ),
        "codex" => Err(
            "Codex CLI is gated: zero-cost / non-subscription authorization is unverified. Relay will not read Codex credentials or spawn paid/subscription sessions."
                .to_string(),
        ),
        "claude-code" => Err(
            "Claude Code CLI is gated: billing/free-tier eligibility is unverified. Use Claude Desktop client-initiated MCP (no Claude Code required)."
                .to_string(),
        ),
        other => Err(format!(
            "Unsupported PTY adapter \"{other}\". Only approved Relay adapters are permitted."
        )),
    }
}

fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output();
    }
}

impl PtySessionManager {
    pub fn new(
        output_emitter: Option<PtyOutputEmitter>,
        status_emitter: Option<PtyStatusEmitter>,
    ) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            fence_seq: Arc::new(Mutex::new(0)),
            output_emitter,
            status_emitter,
        }
    }

    fn next_fence(&self) -> u64 {
        let mut g = self.fence_seq.lock().unwrap_or_else(|e| e.into_inner());
        *g += 1;
        *g
    }

    fn emit_status(&self, info: &PtySessionInfo) {
        if let Some(emitter) = &self.status_emitter {
            emitter(info);
        }
    }

    fn spawn_internal(
        &self,
        req: PtySpawnRequest,
        exe_label: String,
        cmd: CommandBuilder,
        canon_wt: PathBuf,
    ) -> Result<PtySessionInfo, String> {
        if !is_valid_id(&req.session_id) {
            return Err("Invalid session_id.".to_string());
        }
        {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&req.session_id) {
                if existing.info.is_live {
                    return Err(format!("Session \"{}\" is already running.", req.session_id));
                }
            }
        }

        let cols = clamp_cols(req.cols);
        let rows = clamp_rows(req.rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to allocate ConPTY: {e}"))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn process in PTY: {e}"))?;
        drop(pair.slave);

        let pid = child.process_id();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

        let now = unix_ms();
        let fence_token = self.next_fence();
        let info = PtySessionInfo {
            session_id: req.session_id.clone(),
            task_id: req.task_id,
            project_root: req.project_root,
            worktree_id: req.worktree_id,
            worktree_path: strip_windows_prefix(&canon_wt),
            role: req.role,
            provider: req.provider,
            model_id: req.model_id,
            executable: exe_label,
            pid,
            status: "running".to_string(),
            control_mode: PtyControlMode::Automated,
            fence_token,
            attached: true,
            is_live: true,
            cols,
            rows,
            exit_code: None,
            error: None,
            created_at: now,
            updated_at: now,
        };

        {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                req.session_id.clone(),
                ActivePtySession {
                    info: info.clone(),
                    master: pair.master,
                    writer,
                    child,
                    scrollback: String::new(),
                    output_seq: 0,
                },
            );
        }
        self.emit_status(&info);

        // Dedicated reader thread streams redacted output into bounded scrollback & Tauri events.
        let sessions_ref = Arc::clone(&self.sessions);
        let out_emitter = self.output_emitter.clone();
        let st_emitter = self.status_emitter.clone();
        let sid = req.session_id;
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let raw = String::from_utf8_lossy(&buf[..n]);
                        // Windows ConPTY emits ESC[6n (cursor position query) and stalls child output
                        // until a reply arrives. Answer once host-side and strip ESC[6n so detached
                        // sessions and tests never deadlock and xterm never double-replies.
                        let needs_dsr_reply = raw.contains("\x1b[6n");
                        let cleaned = if needs_dsr_reply {
                            raw.replace("\x1b[6n", "")
                        } else {
                            raw.into_owned()
                        };
                        let safe = redact_terminal_text(&cleaned);
                        let event = {
                            let mut guard = sessions_ref.lock().unwrap_or_else(|e| e.into_inner());
                            let Some(sess) = guard.get_mut(&sid) else {
                                break;
                            };
                            if needs_dsr_reply {
                                let _ = sess.writer.write_all(b"\x1b[1;1R");
                                let _ = sess.writer.flush();
                            }
                            if safe.is_empty() {
                                continue;
                            }
                            sess.output_seq += 1;
                            sess.info.updated_at = unix_ms();
                            append_bounded_scrollback(&mut sess.scrollback, &safe);
                            PtyOutputEvent {
                                session_id: sid.clone(),
                                data: safe,
                                seq: sess.output_seq,
                            }
                        };
                        if let Some(em) = &out_emitter {
                            em(&event);
                        }
                    }
                    Err(_) => break,
                }
            }

            let exited_info = {
                let mut guard = sessions_ref.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(sess) = guard.get_mut(&sid) {
                    let exit_code = sess
                        .child
                        .try_wait()
                        .ok()
                        .flatten()
                        .map(|s| s.exit_code() as i32);
                    sess.info.is_live = false;
                    sess.info.exit_code = exit_code;
                    if sess.info.status != "stopped" {
                        sess.info.status = if exit_code == Some(0) || exit_code.is_none() {
                            "exited".to_string()
                        } else {
                            "failed".to_string()
                        };
                    }
                    sess.info.updated_at = unix_ms();
                    Some(sess.info.clone())
                } else {
                    None
                }
            };
            if let (Some(info), Some(em)) = (exited_info, st_emitter) {
                em(&info);
            }
        });

        Ok(info)
    }

    pub fn spawn_session(&self, req: PtySpawnRequest) -> Result<PtySessionInfo, String> {
        let canon_wt = validate_worktree_path(&req.worktree_path)?;
        let (exe, cmd) = build_approved_command(&req.provider, &req.model_id, &canon_wt)?;
        self.spawn_internal(req, exe, cmd, canon_wt)
    }

    #[cfg(test)]
    pub fn spawn_test_fixture(
        &self,
        req: PtySpawnRequest,
        script_path: &Path,
    ) -> Result<PtySessionInfo, String> {
        let canon_wt = validate_worktree_path(&req.worktree_path)?;
        let clean_script = strip_windows_prefix(script_path);
        let mut cmd = CommandBuilder::new("node");
        cmd.arg(&clean_script);
        cmd.cwd(strip_windows_prefix(&canon_wt));
        copy_safe_env(&mut cmd, "fixture");
        self.spawn_internal(req, "node".to_string(), cmd, canon_wt)
    }

    pub fn list_sessions(&self) -> Vec<PtySessionInfo> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<PtySessionInfo> = guard.values().map(|s| s.info.clone()).collect();
        list.sort_by_key(|s| std::cmp::Reverse(s.created_at));
        list
    }

    /// Writes user keyboard input ONLY when the owning session is under HumanTakeover.
    pub fn write_user_input(&self, session_id: &str, data: &str) -> Result<(), String> {
        if data.len() > 8192 {
            return Err("Input chunk exceeds 8 KiB limit.".to_string());
        }
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let sess = guard
            .get_mut(session_id)
            .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
        if !sess.info.is_live {
            return Err(format!("Session \"{session_id}\" is not running."));
        }
        if sess.info.control_mode != PtyControlMode::HumanTakeover {
            return Err(format!(
                "Session \"{session_id}\" is under automated control. Click Takeover before sending keyboard input."
            ));
        }
        sess.writer
            .write_all(data.as_bytes())
            .and_then(|_| sess.writer.flush())
            .map_err(|e| format!("Failed writing to PTY: {e}"))?;
        sess.info.updated_at = unix_ms();
        Ok(())
    }

    /// Writes automated input ONLY if the caller holds the current valid fence_token.
    #[allow(dead_code)]
    pub fn write_automated_input(
        &self,
        session_id: &str,
        expected_fence_token: u64,
        data: &str,
    ) -> Result<(), String> {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let sess = guard
            .get_mut(session_id)
            .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
        if !sess.info.is_live {
            return Err(format!("Session \"{session_id}\" is not running."));
        }
        if sess.info.control_mode != PtyControlMode::Automated
            || sess.info.fence_token != expected_fence_token
        {
            return Err("Automated write rejected: writer fenced or under human takeover.".to_string());
        }
        sess.writer
            .write_all(data.as_bytes())
            .and_then(|_| sess.writer.flush())
            .map_err(|e| format!("Failed writing automated input to PTY: {e}"))?;
        sess.info.updated_at = unix_ms();
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<PtySessionInfo, String> {
        let c = clamp_cols(Some(cols));
        let r = clamp_rows(Some(rows));
        let info = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.master
                .resize(PtySize {
                    rows: r,
                    cols: c,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("PTY resize failed: {e}"))?;
            sess.info.cols = c;
            sess.info.rows = r;
            sess.info.updated_at = unix_ms();
            sess.info.clone()
        };
        self.emit_status(&info);
        Ok(info)
    }

    pub fn detach(&self, session_id: &str) -> Result<PtySessionInfo, String> {
        let info = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.info.attached = false;
            sess.info.updated_at = unix_ms();
            sess.info.clone()
        };
        self.emit_status(&info);
        Ok(info)
    }

    pub fn reattach(&self, session_id: &str) -> Result<PtyReattachResponse, String> {
        let (info, scrollback) = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.info.attached = true;
            sess.info.updated_at = unix_ms();
            (sess.info.clone(), sess.scrollback.clone())
        };
        self.emit_status(&info);
        let is_live = info.is_live;
        Ok(PtyReattachResponse {
            info,
            scrollback,
            is_live,
        })
    }

    /// Fences automation and routes user keyboard input strictly to this session.
    pub fn takeover(&self, session_id: &str) -> Result<PtySessionInfo, String> {
        let new_fence = self.next_fence();
        let info = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.info.fence_token = new_fence;
            sess.info.control_mode = PtyControlMode::HumanTakeover;
            if sess.info.is_live {
                sess.info.status = "takeover".to_string();
            }
            sess.info.updated_at = unix_ms();
            sess.info.clone()
        };
        self.emit_status(&info);
        Ok(info)
    }

    /// Returns control to automation (caller reconciles worktree diff via supervised.resume first).
    pub fn resume(&self, session_id: &str) -> Result<PtySessionInfo, String> {
        let new_fence = self.next_fence();
        let info = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.info.fence_token = new_fence;
            sess.info.control_mode = PtyControlMode::Automated;
            if sess.info.is_live {
                sess.info.status = "running".to_string();
            }
            sess.info.updated_at = unix_ms();
            sess.info.clone()
        };
        self.emit_status(&info);
        Ok(info)
    }

    pub fn stop_session(&self, session_id: &str) -> Result<PtySessionInfo, String> {
        let new_fence = self.next_fence();
        let (pid, info) = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get_mut(session_id)
                .ok_or_else(|| format!("Session \"{session_id}\" not found."))?;
            sess.info.fence_token = new_fence;
            sess.info.status = "stopped".to_string();
            sess.info.is_live = false;
            sess.info.updated_at = unix_ms();
            let pid = sess.info.pid;
            let _ = sess.child.kill();
            (pid, sess.info.clone())
        };
        if let Some(p) = pid {
            kill_process_tree(p);
        }
        self.emit_status(&info);
        Ok(info)
    }

    pub fn shutdown_all(&self) {
        let ids: Vec<String> = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .iter()
                .filter(|(_, s)| s.info.is_live)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in ids {
            let _ = self.stop_session(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("relay-pty-test-{label}-{}", unix_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wait_for_scrollback(mgr: &PtySessionManager, sid: &str, needle: &str) -> String {
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        loop {
            if let Ok(r) = mgr.reattach(sid) {
                if r.scrollback.contains(needle) {
                    return r.scrollback;
                }
            }
            if std::time::Instant::now() > deadline {
                return mgr
                    .reattach(sid)
                    .map(|r| r.scrollback)
                    .unwrap_or_default();
            }
            thread::sleep(Duration::from_millis(60));
        }
    }

    #[test]
    fn redacts_secrets_and_rejects_bad_paths_and_gated_adapters() {
        let redacted = redact_terminal_text("token=gsk_1234567890abcdefghijklmnop GEMINI_API_KEY=AIzaSy12345678901234567890");
        assert!(!redacted.contains("1234567890abcdefghij"));
        assert!(redacted.contains("[REDACTED]"));

        assert!(validate_worktree_path("").is_err());
        assert!(validate_worktree_path(r"C:\does-not-exist-relay-xyz").is_err());

        let dir = make_temp_dir("gates");
        assert!(build_approved_command("codex", "codex-exec", &dir).is_err());
        assert!(build_approved_command("claude-code", "sonnet", &dir).is_err());
        assert!(build_approved_command("opencode", "deepseek-free", &dir).is_err());
        assert!(build_approved_command("shell", "bad;rm", &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_concurrent_pty_sessions_isolate_input_takeover_resize_detach_and_stop() {
        let dir_a = make_temp_dir("a");
        let dir_b = make_temp_dir("b");
        let script = dir_a.join("echo-worker.cjs");
        // Safe interactive PTY fixture (echoes cwd, env secret absence, resize, and tagged stdin lines).
        std::fs::write(
            &script,
            r#"
const label = process.argv[2] || 'fixture';
process.stdout.write(`READY cwd=${process.cwd()} secretLeaked=${Boolean(process.env.GROQ_API_KEY)}\n`);
process.stdout.on('resize', () => {
  process.stdout.write(`RESIZED cols=${process.stdout.columns} rows=${process.stdout.rows}\n`);
});
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const clean = String(chunk).replace(/\r/g, '').trim();
  if (clean) process.stdout.write(`ECHO:${clean}\n`);
});
setInterval(() => process.stdout.write(`HEARTBEAT\n`), 350);
"#,
        )
        .unwrap();

        let mgr = PtySessionManager::new(None, None);
        let s_a = mgr
            .spawn_test_fixture(
                PtySpawnRequest {
                    session_id: "sess-a".into(),
                    task_id: "task-a".into(),
                    project_root: Some(dir_a.display().to_string()),
                    worktree_id: Some("wt-a".into()),
                    worktree_path: dir_a.display().to_string(),
                    role: "builder".into(),
                    provider: "fixture".into(),
                    model_id: "echo-a".into(),
                    cols: Some(80),
                    rows: Some(24),
                },
                &script,
            )
            .unwrap();
        let s_b = mgr
            .spawn_test_fixture(
                PtySpawnRequest {
                    session_id: "sess-b".into(),
                    task_id: "task-b".into(),
                    project_root: Some(dir_b.display().to_string()),
                    worktree_id: Some("wt-b".into()),
                    worktree_path: dir_b.display().to_string(),
                    role: "builder".into(),
                    provider: "fixture".into(),
                    model_id: "echo-b".into(),
                    cols: Some(80),
                    rows: Some(24),
                },
                &script,
            )
            .unwrap();

        assert_ne!(s_a.pid, s_b.pid);
        let out_a = wait_for_scrollback(&mgr, "sess-a", "READY");
        let out_b = wait_for_scrollback(&mgr, "sess-b", "READY");
        let info_a = mgr.reattach("sess-a").unwrap().info;
        assert!(
            out_a.contains("secretLeaked=false"),
            "out_a={out_a:?} status={} exit={:?} live={} pid={:?}",
            info_a.status, info_a.exit_code, info_a.is_live, info_a.pid
        );
        assert!(out_b.contains("secretLeaked=false"), "out_b={out_b}");
        assert!(out_a.contains("relay-pty-test-a"));
        assert!(out_b.contains("relay-pty-test-b"));

        // User input blocked before takeover!
        assert!(mgr.write_user_input("sess-a", "SHOULD_BLOCK\n").is_err());

        // Takeover fences automation on sess-a and routes keyboard ONLY to sess-a!
        let old_fence = s_a.fence_token;
        let taken = mgr.takeover("sess-a").unwrap();
        assert_eq!(taken.control_mode, PtyControlMode::HumanTakeover);
        assert!(mgr.write_automated_input("sess-a", old_fence, "STALE_AUTO\n").is_err());
        mgr.write_user_input("sess-a", "ONLY_FOR_A\r\n").unwrap();
        let after_a = wait_for_scrollback(&mgr, "sess-a", "ECHO:ONLY_FOR_A");
        assert!(after_a.contains("ECHO:ONLY_FOR_A"), "after_a={after_a}");
        let check_b = mgr.reattach("sess-b").unwrap().scrollback;
        assert!(!check_b.contains("ONLY_FOR_A"), "input leaked into sess-b!");

        // Resize & detach/reattach preserve live session!
        let resized = mgr.resize("sess-a", 120, 36).unwrap();
        assert_eq!((resized.cols, resized.rows), (120, 36));
        let detached = mgr.detach("sess-a").unwrap();
        assert!(!detached.attached);
        let reattached = mgr.reattach("sess-a").unwrap();
        assert!(reattached.is_live);
        assert!(reattached.info.attached);
        assert!(reattached.scrollback.contains("ECHO:ONLY_FOR_A"));

        // Resume restores automated control with fresh fence token!
        let resumed = mgr.resume("sess-a").unwrap();
        assert_eq!(resumed.control_mode, PtyControlMode::Automated);
        assert!(resumed.fence_token > taken.fence_token);

        // Stop sess-a while sess-b continues running independently!
        let stopped_a = mgr.stop_session("sess-a").unwrap();
        assert_eq!(stopped_a.status, "stopped");
        assert!(!stopped_a.is_live);
        let b_still = mgr.reattach("sess-b").unwrap();
        assert!(b_still.is_live, "sess-b should keep running after sess-a stops!");

        mgr.shutdown_all();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[test]
    #[ignore = "Requires live local Ollama on 127.0.0.1:11434 with qwen3.5:4b"]
    fn two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees() {
        let base = make_temp_dir("ollama-live");
        let wt_a = base.join("wt-a");
        let wt_b = base.join("wt-b");
        std::fs::create_dir_all(&wt_a).unwrap();
        std::fs::create_dir_all(&wt_b).unwrap();

        let mgr = PtySessionManager::new(None, None);
        let s_a = mgr
            .spawn_session(PtySpawnRequest {
                session_id: "live-ol-a".into(),
                task_id: "task-ol-a".into(),
                project_root: Some(wt_a.display().to_string()),
                worktree_id: Some("wt-ol-a".into()),
                worktree_path: wt_a.display().to_string(),
                role: "builder".into(),
                provider: "ollama".into(),
                model_id: "qwen3.5:4b".into(),
                cols: Some(100),
                rows: Some(28),
            })
            .expect("spawn ollama A");
        let s_b = mgr
            .spawn_session(PtySpawnRequest {
                session_id: "live-ol-b".into(),
                task_id: "task-ol-b".into(),
                project_root: Some(wt_b.display().to_string()),
                worktree_id: Some("wt-ol-b".into()),
                worktree_path: wt_b.display().to_string(),
                role: "reviewer".into(),
                provider: "ollama".into(),
                model_id: "qwen3.5:4b".into(),
                cols: Some(100),
                rows: Some(28),
            })
            .expect("spawn ollama B");

        assert_ne!(s_a.pid, s_b.pid);
        println!("SPAWNED_LIVE_OLLAMA: A={:?} B={:?}", s_a.pid, s_b.pid);

        // Wait briefly for interactive prompts to initialize.
        thread::sleep(Duration::from_secs(3));

        // Takeover A ONLY and send distinct prompt to A!
        mgr.takeover("live-ol-a").unwrap();
        assert!(mgr.write_user_input("live-ol-b", "SHOULD_FAIL\r\n").is_err());
        mgr.write_user_input("live-ol-a", "Reply with ONLY the word ALPHA_OK\r\n").unwrap();

        // Takeover B separately and send distinct prompt to B!
        mgr.takeover("live-ol-b").unwrap();
        mgr.write_user_input("live-ol-b", "Reply with ONLY the word BETA_OK\r\n").unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(35);
        let mut out_a = String::new();
        let mut out_b = String::new();
        while std::time::Instant::now() < deadline {
            out_a = mgr.reattach("live-ol-a").unwrap().scrollback;
            out_b = mgr.reattach("live-ol-b").unwrap().scrollback;
            if out_a.contains("ALPHA_OK") && out_b.contains("BETA_OK") {
                break;
            }
            thread::sleep(Duration::from_millis(500));
        }

        // Resize, detach, reattach A while both live!
        let rsz = mgr.resize("live-ol-a", 120, 34).unwrap();
        assert_eq!((rsz.cols, rsz.rows), (120, 34));
        mgr.detach("live-ol-a").unwrap();
        let re_a = mgr.reattach("live-ol-a").unwrap();
        assert!(re_a.is_live);

        // Stop A while B stays alive!
        let st_a = mgr.stop_session("live-ol-a").unwrap();
        assert_eq!(st_a.status, "stopped");
        let still_b = mgr.reattach("live-ol-b").unwrap();
        assert!(still_b.is_live, "Ollama B must remain alive after stopping A!");

        println!(
            "LIVE_OLLAMA_RESULT: alpha={} beta={} alpha_not_in_b={} beta_not_in_a={} a_stopped={} b_still_live={} out_a_len={} out_b_len={}",
            out_a.contains("ALPHA_OK"),
            out_b.contains("BETA_OK"),
            !out_b.contains("ALPHA_OK"),
            !out_a.contains("BETA_OK"),
            st_a.status == "stopped",
            still_b.is_live,
            out_a.len(),
            out_b.len(),
        );
        mgr.shutdown_all();
        let _ = std::fs::remove_dir_all(&base);
    }
}
