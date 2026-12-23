use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_DIAGNOSTICS: usize = 150;
const MAX_STDERR_LINE_CHARS: usize = 400;
const DEFAULT_PING_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_DISCOVER_TIMEOUT: Duration = Duration::from_secs(10);
/// Must outlast the worker's own probe limits: Ollama 2.5s, then two OpenCode commands at 15s each.
const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(45);
const DEFAULT_PROMPT_TIMEOUT_MS: u64 = 60_000;
const DEFAULT_PROMPT_GRACE_MS: u64 = 6_000;
const DEFAULT_CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_GRACE_PERIOD: Duration = Duration::from_millis(500);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEvent {
    pub id: String,
    pub timestamp: String,
    pub level: String,
    pub source: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerStatusResponse {
    pub state: String,
    pub pid: Option<u32>,
    pub node_version: Option<String>,
    pub protocol_version: Option<u64>,
    pub worker_script_path: String,
    pub worker_script_exists: bool,
    pub last_error: Option<String>,
    pub diagnostics: Vec<DiagnosticEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryResponse {
    pub worker: WorkerStatusResponse,
    pub snapshot: Option<Value>,
    pub error: Option<String>,
    pub diagnostics: Vec<DiagnosticEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPromptRequest {
    pub request_id: String,
    pub agent: String,
    pub model_id: String,
    pub prompt: String,
    pub session_id: Option<String>,
    pub timeout_ms: Option<u64>,
}

type DiagnosticEmitter = Arc<dyn Fn(&DiagnosticEvent) + Send + Sync>;
type PromptEventEmitter = Arc<dyn Fn(&Value) + Send + Sync>;

struct DiagnosticStore {
    events: Vec<DiagnosticEvent>,
    seq: u64,
    emitter: Option<DiagnosticEmitter>,
}

impl DiagnosticStore {
    fn new(emitter: Option<DiagnosticEmitter>) -> Self {
        Self {
            events: Vec::new(),
            seq: 0,
            emitter,
        }
    }

    fn push(&mut self, mut event: DiagnosticEvent) {
        if event.id.is_empty() {
            self.seq += 1;
            event.id = format!("host-{}-{}", unix_millis(), self.seq);
        }
        if let Some(emitter) = &self.emitter {
            emitter(&event);
        }
        self.events.push(event);
        if self.events.len() > MAX_DIAGNOSTICS {
            let overflow = self.events.len() - MAX_DIAGNOSTICS;
            self.events.drain(0..overflow);
        }
    }

    fn push_host(&mut self, level: &str, code: &str, message: impl Into<String>) {
        self.seq += 1;
        let event = DiagnosticEvent {
            id: format!("host-{}-{}", unix_millis(), self.seq),
            timestamp: iso_timestamp_utc(),
            level: level.to_string(),
            source: "host".to_string(),
            code: code.to_string(),
            message: message.into(),
            target: None,
        };
        self.push(event);
    }

    fn snapshot(&self) -> Vec<DiagnosticEvent> {
        self.events.clone()
    }
}

enum JsonRpcOutcome {
    Result(Value),
    Error { code: i64, message: String },
}

type PendingMap = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<JsonRpcOutcome, String>>>>>;

struct ActiveWorker {
    child: Child,
    stdin: Option<ChildStdin>,
    pid: u32,
    pending: PendingMap,
    exited: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
}

impl ActiveWorker {
    fn is_alive(&mut self) -> bool {
        if self.exited.load(Ordering::SeqCst) {
            return false;
        }
        match self.child.try_wait() {
            Ok(Some(_)) => {
                self.exited.store(true, Ordering::SeqCst);
                false
            }
            Ok(None) => true,
            Err(_) => {
                self.exited.store(true, Ordering::SeqCst);
                false
            }
        }
    }

    fn stop_gracefully(&mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Some(mut stdin) = self.stdin.take() {
            let shutdown_req = json!({
                "jsonrpc": "2.0",
                "id": 0,
                "method": "worker.shutdown",
                "params": {}
            });
            if let Ok(line) = serde_json::to_string(&shutdown_req) {
                let _ = writeln!(stdin, "{line}");
                let _ = stdin.flush();
            }
            drop(stdin);
        }

        let deadline = Instant::now() + SHUTDOWN_GRACE_PERIOD;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => {
                    self.exited.store(true, Ordering::SeqCst);
                    self.fail_pending("Worker shut down.");
                    return;
                }
                Ok(None) => thread::sleep(Duration::from_millis(25)),
                Err(_) => break,
            }
        }

        self.force_kill();
    }

    fn force_kill(&mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.exited.store(true, Ordering::SeqCst);
        self.fail_pending("Worker process stopped.");
    }

    fn fail_pending(&self, reason: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err(reason.to_string()));
            }
        }
    }
}

impl Drop for ActiveWorker {
    fn drop(&mut self) {
        if !self.exited.load(Ordering::SeqCst) {
            self.force_kill();
        }
    }
}

struct ManagerInner {
    active: Option<ActiveWorker>,
    next_id: u64,
    last_error: Option<String>,
    last_node_version: Option<String>,
    last_protocol_version: Option<u64>,
}

#[derive(Clone)]
pub struct WorkerManager {
    lifecycle: Arc<Mutex<()>>,
    inner: Arc<Mutex<ManagerInner>>,
    diagnostics: Arc<Mutex<DiagnosticStore>>,
    prompt_emitter: Arc<Mutex<Option<PromptEventEmitter>>>,
    node_binary: String,
    worker_script: PathBuf,
    ping_timeout: Duration,
    discover_timeout: Duration,
}

impl WorkerManager {
    pub fn new(
        resource_dir: Option<PathBuf>,
        emitter: Option<DiagnosticEmitter>,
        prompt_emitter: Option<PromptEventEmitter>,
    ) -> Self {
        let node_binary = resolve_node(resource_dir.as_deref());
        let worker_script = resolve_worker_script(resource_dir);
        let mgr = Self::with_config(
            node_binary,
            worker_script,
            emitter,
            DEFAULT_PING_TIMEOUT,
            DEFAULT_DISCOVER_TIMEOUT,
        );
        if let Some(pe) = prompt_emitter {
            mgr.set_prompt_emitter(pe);
        }
        mgr
    }

    pub fn set_prompt_emitter(&self, emitter: PromptEventEmitter) {
        if let Ok(mut slot) = self.prompt_emitter.lock() {
            *slot = Some(emitter);
        }
    }

    pub fn with_config(
        node_binary: String,
        worker_script: PathBuf,
        emitter: Option<DiagnosticEmitter>,
        ping_timeout: Duration,
        discover_timeout: Duration,
    ) -> Self {
        Self {
            lifecycle: Arc::new(Mutex::new(())),
            inner: Arc::new(Mutex::new(ManagerInner {
                active: None,
                next_id: 1,
                last_error: None,
                last_node_version: None,
                last_protocol_version: None,
            })),
            diagnostics: Arc::new(Mutex::new(DiagnosticStore::new(emitter))),
            prompt_emitter: Arc::new(Mutex::new(None)),
            node_binary,
            worker_script,
            ping_timeout,
            discover_timeout,
        }
    }

    pub fn status(&self) -> WorkerStatusResponse {
        let (state, pid, node_version, protocol_version, last_error) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let (state, pid) = match inner.active.as_mut() {
                Some(worker) => {
                    if worker.is_alive() {
                        ("running".to_string(), Some(worker.pid))
                    } else {
                        inner.active.take();
                        if inner.last_error.is_some() {
                            ("error".to_string(), None)
                        } else {
                            ("stopped".to_string(), None)
                        }
                    }
                }
                None => {
                    if inner.last_error.is_some() {
                        ("error".to_string(), None)
                    } else {
                        ("stopped".to_string(), None)
                    }
                }
            };
            (
                state,
                pid,
                inner.last_node_version.clone(),
                inner.last_protocol_version,
                inner.last_error.clone(),
            )
        };

        let diagnostics = self
            .diagnostics
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();

        WorkerStatusResponse {
            state,
            pid,
            node_version,
            protocol_version,
            worker_script_path: self.worker_script.display().to_string(),
            worker_script_exists: self.worker_script.is_file(),
            last_error,
            diagnostics,
        }
    }

    pub fn diagnostics(&self) -> Vec<DiagnosticEvent> {
        self.diagnostics
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot()
    }

    fn push_host_diag(&self, level: &str, code: &str, message: impl Into<String>) {
        if let Ok(mut store) = self.diagnostics.lock() {
            store.push_host(level, code, message);
        }
    }

    #[cfg(test)]
    fn ensure_started(&self) -> Result<u32, String> {
        let _lifecycle = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_started_locked()
    }

    /// Caller must hold `self.lifecycle` so concurrent startups never spawn duplicate workers.
    fn ensure_started_locked(&self) -> Result<u32, String> {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(worker) = inner.active.as_mut() {
                if worker.is_alive() {
                    return Ok(worker.pid);
                }
                inner.active.take();
            }
        }

        if !self.worker_script.is_file() {
            let msg = format!(
                "Node worker script not found at {}. Run `pnpm build` in project/ first.",
                self.worker_script.display()
            );
            {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.last_error = Some(msg.clone());
            }
            self.push_host_diag("error", "worker_script_missing", &msg);
            return Err(msg);
        }

        let mut cmd = Command::new(&self.node_binary);
        cmd.arg(&self.worker_script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(not(test))]
        cmd.envs(crate::credentials::worker_env());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let msg = format!(
                    "Failed to start Node worker ({}): {}",
                    self.node_binary, err
                );
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    inner.last_error = Some(msg.clone());
                }
                self.push_host_diag("error", "worker_spawn_failed", &msg);
                return Err(msg);
            }
        };

        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (Some(stdin), Some(stdout), Some(stderr)) = (stdin, stdout, stderr) else {
            let _ = child.kill();
            let _ = child.wait();
            let msg = "Node worker stdio pipes were unavailable.".to_string();
            {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.last_error = Some(msg.clone());
            }
            self.push_host_diag("error", "worker_stdio_failed", &msg);
            return Err(msg);
        };

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let exited = Arc::new(AtomicBool::new(false));
        let shutting_down = Arc::new(AtomicBool::new(false));

        spawn_stdout_reader(
            stdout,
            Arc::clone(&pending),
            Arc::clone(&self.diagnostics),
            Arc::clone(&self.prompt_emitter),
            Arc::clone(&exited),
            Arc::clone(&shutting_down),
        );
        spawn_stderr_reader(stderr, Arc::clone(&self.diagnostics));

        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.active = Some(ActiveWorker {
                child,
                stdin: Some(stdin),
                pid,
                pending,
                exited,
                shutting_down,
            });
            inner.last_error = None;
        }

        self.push_host_diag(
            "info",
            "worker_started",
            format!(
                "Started Node worker (pid {pid}) from {}.",
                self.worker_script.display()
            ),
        );

        Ok(pid)
    }

    pub fn call_rpc(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        // Hold `lifecycle` only across startup + enqueue/write so concurrent RPCs execute
        // concurrently while waiting on responses, yet never race spawning or shutdown.
        let (worker_pid, id, rx) = {
            let _lifecycle = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
            let pid = self.ensure_started_locked()?;

            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let id = inner.next_id;
            inner.next_id += 1;

            let Some(worker) = inner.active.as_mut() else {
                return Err("Node worker is not running.".to_string());
            };
            if !worker.is_alive() {
                inner.active.take();
                return Err("Node worker exited before request could be sent.".to_string());
            }

            let (tx, rx) = mpsc::channel();
            {
                let mut pending = worker.pending.lock().unwrap_or_else(|e| e.into_inner());
                pending.insert(id, tx);
            }

            let payload = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params
            });
            let encoded = match serde_json::to_string(&payload) {
                Ok(s) => s,
                Err(err) => {
                    if let Ok(mut pending) = worker.pending.lock() {
                        pending.remove(&id);
                    }
                    return Err(format!("Failed to encode JSON-RPC request: {err}"));
                }
            };

            let write_result = if let Some(stdin) = worker.stdin.as_mut() {
                writeln!(stdin, "{encoded}").and_then(|_| stdin.flush())
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "worker stdin closed",
                ))
            };

            if let Err(err) = write_result {
                if let Ok(mut pending) = worker.pending.lock() {
                    pending.remove(&id);
                }
                let msg = format!("Failed to write to Node worker stdin: {err}");
                inner.last_error = Some(msg.clone());
                if let Some(mut dead) = inner.active.take() {
                    dead.force_kill();
                }
                drop(inner);
                self.push_host_diag("error", "worker_write_failed", &msg);
                return Err(msg);
            }

            (pid, id, rx)
        };

        // Wait outside both `lifecycle` and `inner` locks so concurrent RPCs, cancel, and
        // shutdown never block or deadlock.
        match rx.recv_timeout(timeout) {
            Ok(Ok(JsonRpcOutcome::Result(value))) => {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.last_error = None;
                Ok(value)
            }
            Ok(Ok(JsonRpcOutcome::Error { code, message })) => {
                let msg = format!("Worker RPC error ({code}): {message}");
                self.push_host_diag("warn", "worker_rpc_error", &msg);
                Err(msg)
            }
            Ok(Err(reason)) => {
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if inner.active.as_ref().map(|w| w.pid) == Some(worker_pid) {
                        inner.active.take();
                    }
                    inner.last_error = Some(reason.clone());
                }
                self.push_host_diag("error", "worker_disconnected", &reason);
                Err(reason)
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let msg = format!(
                    "Node worker timed out after {} ms waiting for '{method}'. Stopping hung worker.",
                    timeout.as_millis()
                );
                let _lifecycle = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    inner.last_error = Some(msg.clone());
                    // Only kill if this timeout still belongs to the currently active worker PID.
                    if inner.active.as_ref().map(|w| w.pid) == Some(worker_pid) {
                        if let Some(mut hung) = inner.active.take() {
                            if let Ok(mut pending) = hung.pending.lock() {
                                pending.remove(&id);
                            }
                            hung.force_kill();
                        }
                    }
                }
                self.push_host_diag("error", "worker_timeout", &msg);
                Err(msg)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let msg = "Node worker disconnected unexpectedly.".to_string();
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if inner.active.as_ref().map(|w| w.pid) == Some(worker_pid) {
                        inner.active.take();
                    }
                    inner.last_error = Some(msg.clone());
                }
                self.push_host_diag("error", "worker_disconnected", &msg);
                Err(msg)
            }
        }
    }

    pub fn ping(&self) -> Result<Value, String> {
        let result = self.call_rpc("worker.ping", json!({}), self.ping_timeout)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.last_node_version = result
            .get("nodeVersion")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        inner.last_protocol_version = result.get("protocolVersion").and_then(|v| v.as_u64());
        Ok(result)
    }

    pub fn discover_agents(&self) -> DiscoveryResponse {
        // Ensure we have ping metadata on first boot without blocking if already known.
        let need_ping = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_node_version.is_none() || inner.active.is_none()
        };
        if need_ping {
            let _ = self.ping();
        }

        match self.call_rpc("agents.discover", json!({}), self.discover_timeout) {
            Ok(snapshot) => {
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(node_ver) = snapshot.get("nodeVersion").and_then(|v| v.as_str()) {
                        inner.last_node_version = Some(node_ver.to_string());
                    }
                    if let Some(proto) = snapshot.get("protocolVersion").and_then(|v| v.as_u64()) {
                        inner.last_protocol_version = Some(proto);
                    }
                }
                let worker = self.status();
                let diagnostics = worker.diagnostics.clone();
                DiscoveryResponse {
                    worker,
                    snapshot: Some(snapshot),
                    error: None,
                    diagnostics,
                }
            }
            Err(err) => {
                let worker = self.status();
                let diagnostics = worker.diagnostics.clone();
                DiscoveryResponse {
                    worker,
                    snapshot: None,
                    error: Some(err),
                    diagnostics,
                }
            }
        }
    }

    pub fn probe_providers(&self) -> Result<Value, String> {
        let need_ping = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_node_version.is_none() || inner.active.is_none()
        };
        if need_ping {
            let _ = self.ping();
        }
        self.call_rpc("providers.probe", json!({}), DEFAULT_PROBE_TIMEOUT)
    }

    pub fn run_prompt(&self, request: RunPromptRequest) -> Result<Value, String> {
        let timeout_ms = request
            .timeout_ms
            .unwrap_or(DEFAULT_PROMPT_TIMEOUT_MS)
            .clamp(1_000, 180_000);
        let rpc_timeout = Duration::from_millis(timeout_ms + DEFAULT_PROMPT_GRACE_MS);

        let mut params = json!({
            "requestId": request.request_id,
            "agent": request.agent,
            "modelId": request.model_id,
            "prompt": request.prompt,
            "timeoutMs": timeout_ms,
        });
        if let Some(session_id) = request.session_id {
            if !session_id.is_empty() {
                params["sessionId"] = Value::String(session_id);
            }
        }

        self.call_rpc("prompt.run", params, rpc_timeout)
    }

    pub fn cancel_prompt(&self, request_id: String) -> Result<Value, String> {
        let is_running = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .active
                .as_mut()
                .map(|worker| worker.is_alive())
                .unwrap_or(false)
        };
        if !is_running {
            return Ok(json!({ "requestId": request_id, "cancelled": false }));
        }
        self.call_rpc(
            "prompt.cancel",
            json!({ "requestId": request_id }),
            DEFAULT_CANCEL_TIMEOUT,
        )
    }

    /// These two carry an API key, so they are not in the list the page can call.
    pub fn check_key(&self, provider: &str, key: &str, base_url: Option<String>) -> Result<Value, String> {
        self.call_rpc(
            "keys.check",
            json!({ "provider": provider, "key": key, "baseUrl": base_url }),
            Duration::from_secs(20),
        )
    }

    pub fn set_key(&self, provider: &str, key: Option<&str>) -> Result<Value, String> {
        self.call_rpc("keys.set", json!({ "provider": provider, "key": key }), Duration::from_secs(10))
    }

    pub fn call_allowlisted(&self, method: &str, params: Value) -> Result<Value, String> {
        let timeout = match method {
            "sessions.list"
            | "sessions.get"
            | "sessions.delete"
            | "workflow.state"
            | "workflow.contextPreview"
            | "workflow.resolvePending"
            | "connectors.list"
            | "connectors.exportHandoff"
            | "connectors.ingestResponse"
            | "verifier.check"
            | "draft.validate"
            | "ide.detect"
            | "ide.agents"
            | "worktrees.inspect"
            | "worktrees.create"
            | "worktrees.diff"
            | "worktrees.list"
            | "worktrees.apply"
            | "worktrees.remove"
            | "supervised.list"
            | "supervised.upsert"
            | "supervised.reconcileRestart"
            | "supervised.pause"
            | "supervised.takeover"
            | "supervised.resume"
            | "supervised.stop"
            | "cli.adapters"
            | "memory.list"
            | "memory.project.list"
            | "memory.project.save"
            | "memory.project.correct"
            | "memory.project.forget"
            | "router.select"
            | "acp.probe"
            | "acp.cancel"
            | "externalCli.status"
            | "externalCli.cancel"
            | "ide.share.create"
            | "ide.share.list"
            | "ide.share.revoke"
            | "ide.proposals.list"
            | "ide.configPreview"
            | "mcp.info"
            | "mcp.status"
            | "review.share.create"
            | "review.share.list"
            | "review.share.revoke"
            | "review.findings.list"
            | "review.claude.configPreview"
            | "projects.list"
            | "projects.open"
            | "projects.create"
            | "workspace.scan"
            | "workspace.runners"
            | "worktrees.initGit"
            | "workspace.previewPatch"
            | "workspace.applyPatch"
            | "workspace.rollback"
            | "team.configDefault"
            | "team.cancel"
            | "parallel.cancel"
            | "parallel.merge"
            | "team.history"
            | "events.list"
            | "project.list"
            | "project.get"
            | "project.diff"
            | "project.live"
            | "project.needs"
            | "project.getModel"
            | "project.getTool"
            | "project.pause"
            | "project.cancel"
            | "project.answer"
            | "project.changeContract"
            | "employees.save"
            | "employees.remove"
            | "employees.settings"
            | "keys.status"
            | "brain.get"
            | "brain.save" => Duration::from_secs(10),
            // These return once work has been handed to the background; progress arrives as events.
            "project.start" | "project.open" | "project.look" | "project.approve" | "project.resume" | "project.merge" | "project.planRequest" | "project.importPlan" | "employees.list" | "employees.cliStatus" | "agy.status" | "agy.join" | "agy.install" | "agy.login" | "brain.health" => {
                Duration::from_secs(45)
            }
            // Runs the same OpenCode probe as providers.probe.
            "adapters.matrix" => DEFAULT_PROBE_TIMEOUT,
            "employees.discover" => Duration::from_secs(60),
            "brain.test" => Duration::from_secs(190),
            "groq.checkModels" => Duration::from_secs(15),
            "keys.verify" => Duration::from_secs(20),
            "opencode.checkAvailability" => Duration::from_secs(45),
            "workspace.runTests" => Duration::from_secs(65),
            "workspace.applyAndRepair" | "team.recover" | "acp.dispatch" | "externalCli.run" | "workflow.run" | "draft.generate" => Duration::from_secs(90),
            "team.run" | "parallel.run" => Duration::from_secs(240),
            "employees.benchmark" => Duration::from_secs(280),
            _ => return Err(format!("Disallowed worker method: {method}")),
        };
        let need_ping = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_node_version.is_none() || inner.active.is_none()
        };
        if need_ping {
            let _ = self.ping();
        }
        self.call_rpc(method, params, timeout)
    }

    pub fn restart(&self) -> WorkerStatusResponse {
        self.push_host_diag("info", "worker_restarting", "Restarting Node discovery worker.");
        {
            let _lifecycle = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
            self.shutdown_locked();
            if let Err(err) = self.ensure_started_locked() {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.last_error = Some(err);
            }
        }
        if let Err(err) = self.ping() {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.last_error = Some(err);
        }
        self.status()
    }

    pub fn shutdown(&self) {
        let _lifecycle = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        self.shutdown_locked();
    }

    fn shutdown_locked(&self) {
        let active = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.active.take()
        };
        if let Some(mut worker) = active {
            let pid = worker.pid;
            worker.stop_gracefully();
            self.push_host_diag(
                "info",
                "worker_stopped",
                format!("Stopped Node worker (pid {pid})."),
            );
        }
    }
}

fn spawn_stdout_reader(
    stdout: std::process::ChildStdout,
    pending: PendingMap,
    diagnostics: Arc<Mutex<DiagnosticStore>>,
    prompt_emitter: Arc<Mutex<Option<PromptEventEmitter>>>,
    exited: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                        if let Ok(mut store) = diagnostics.lock() {
                            store.push_host(
                                "warn",
                                "worker_malformed_stdout",
                                "Ignored non-JSON output line from Node worker.",
                            );
                        }
                        continue;
                    };

                    if value.get("method").and_then(|v| v.as_str()) == Some("diagnostic") {
                        if let Some(params) = value.get("params") {
                            if let Ok(event) = serde_json::from_value::<DiagnosticEvent>(params.clone()) {
                                if let Ok(mut store) = diagnostics.lock() {
                                    store.push(event);
                                }
                                continue;
                            }
                        }
                    }

                    if value.get("method").and_then(|v| v.as_str()) == Some("prompt_event")
                        || value.get("method").and_then(|v| v.as_str()) == Some("team_event")
                    {
                        if let Some(params) = value.get("params") {
                            if let Ok(slot) = prompt_emitter.lock() {
                                if let Some(emitter) = slot.as_ref() {
                                    let wrapped = if value.get("method").and_then(|v| v.as_str()) == Some("team_event") {
                                        json!({ "__kind": "team_event", "payload": params })
                                    } else {
                                        params.clone()
                                    };
                                    emitter(&wrapped);
                                }
                            }
                            continue;
                        }
                    }

                    if let Some(id) = value.get("id").and_then(|v| v.as_u64()) {
                        let sender = pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&id);
                        if let Some(tx) = sender {
                            if let Some(err_obj) = value.get("error") {
                                let code = err_obj
                                    .get("code")
                                    .and_then(|v| v.as_i64())
                                    .unwrap_or(-32603);
                                let message = err_obj
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Unknown worker error")
                                    .to_string();
                                let _ = tx.send(Ok(JsonRpcOutcome::Error { code, message }));
                            } else {
                                let result = value.get("result").cloned().unwrap_or(Value::Null);
                                let _ = tx.send(Ok(JsonRpcOutcome::Result(result)));
                            }
                        }
                    } else if let Some(err_obj) = value.get("error") {
                        let message = err_obj
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Protocol error");
                        if let Ok(mut store) = diagnostics.lock() {
                            store.push_host("warn", "worker_protocol_error", message.to_string());
                        }
                    }
                }
                Err(err) => {
                    if !shutting_down.load(Ordering::SeqCst) {
                        if let Ok(mut store) = diagnostics.lock() {
                            store.push_host(
                                "error",
                                "worker_stdout_error",
                                format!("Failed reading worker stdout: {err}"),
                            );
                        }
                    }
                    break;
                }
            }
        }

        exited.store(true, Ordering::SeqCst);
        let was_expected = shutting_down.load(Ordering::SeqCst);
        let exit_reason = if was_expected {
            "Node worker closed during shutdown.".to_string()
        } else {
            "Node worker exited unexpectedly.".to_string()
        };

        if let Ok(mut map) = pending.lock() {
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(exit_reason.clone()));
            }
        }

        if !was_expected {
            if let Ok(mut store) = diagnostics.lock() {
                store.push_host("error", "worker_exited", exit_reason);
            }
        }
    });
}

fn spawn_stderr_reader(
    stderr: std::process::ChildStderr,
    diagnostics: Arc<Mutex<DiagnosticStore>>,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let truncated: String = trimmed.chars().take(MAX_STDERR_LINE_CHARS).collect();
                    if let Ok(mut store) = diagnostics.lock() {
                        store.push(DiagnosticEvent {
                            id: String::new(),
                            timestamp: iso_timestamp_utc(),
                            level: "warn".to_string(),
                            source: "worker".to_string(),
                            code: "worker_stderr".to_string(),
                            message: truncated,
                            target: None,
                        });
                    }
                }
                Err(_) => break,
            }
        }
    });
}

/// Windows' long-path prefix is valid for Rust but confuses Node when it appears in a script path.
fn plain_path(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => path,
    }
}

/// The installer carries its own Node, so people do not need to install one. During development the one on PATH is used.
pub fn resolve_node(resource_dir: Option<&Path>) -> String {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    resource_dir
        .map(|dir| dir.join("node").join(name))
        .filter(|node| !cfg!(debug_assertions) && node.is_file())
        .map(|node| plain_path(node).to_string_lossy().into_owned())
        .unwrap_or_else(|| "node".to_string())
}

pub fn resolve_worker_script(resource_dir: Option<PathBuf>) -> PathBuf {
    let manifest_candidate = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("orchestrator")
        .join("dist")
        .join("worker.js");

    // An installed app must never pick up the source folder of the computer it was built on.
    if cfg!(debug_assertions) && manifest_candidate.is_file() {
        return manifest_candidate.canonicalize().unwrap_or(manifest_candidate);
    }

    if let Some(res_dir) = resource_dir {
        let res_candidate = res_dir.join("orchestrator").join("worker.js");
        if res_candidate.is_file() {
            return plain_path(res_candidate);
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let sibling = exe_dir.join("orchestrator").join("worker.js");
            if sibling.is_file() {
                return sibling;
            }
        }
    }

    manifest_candidate
}

fn unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn iso_timestamp_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_millis())
        .unwrap_or(0);

    // Civil date conversion (Howard Hinnant algorithm) — avoids external chrono dependency.
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write_temp_script(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("relay-worker-test-{}-{name}", unix_millis()));
        fs::create_dir_all(&dir).expect("create temp test dir");
        let path = dir.join("worker.js");
        fs::write(&path, body).expect("write temp worker script");
        path
    }

    fn cleanup_temp_script(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn missing_worker_script_reports_clean_error_without_panic() {
        let bogus = std::env::temp_dir().join("relay-definitely-missing-worker-12345.js");
        let mgr = WorkerManager::with_config(
            "node".to_string(),
            bogus,
            None,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        let resp = mgr.discover_agents();
        assert!(resp.snapshot.is_none());
        assert!(resp.error.as_deref().unwrap_or("").contains("not found"));
        assert_eq!(resp.worker.state, "error");
        assert!(!resp.worker.worker_script_exists);
        assert!(resp
            .diagnostics
            .iter()
            .any(|d| d.code == "worker_script_missing"));
    }

    #[test]
    fn restores_paused_review_across_native_worker_restart() {
        let worker = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../orchestrator/dist/worker.js");
        assert!(worker.is_file(), "Build the orchestrator first");
        // Scope the temporary DB to this child without changing the global test environment.
        let script = write_temp_script("restore-review", &format!(
            r#"process.env.RELAY_DB_PATH = require('node:path').join(__dirname, 'qa.sqlite');
import(require('node:url').pathToFileURL({}).href).then(m => m.startStdioWorker());"#,
            json!(worker)
        ));
        let mgr = WorkerManager::with_config(
            "node".to_string(), script.clone(), None,
            Duration::from_secs(5), Duration::from_secs(5),
        );
        let run = mgr.call_allowlisted("workflow.run", json!({
            "workflowId": "native-recovery",
            "simulatedOutage": "timeout",
            "userApprovedFailover": false,
            "useLiveOllama": false
        })).unwrap();
        let before = mgr.status();
        let after = mgr.restart();
        let restored = mgr.call_allowlisted("workflow.state", json!({
            "workflowId": "native-recovery"
        }));
        mgr.shutdown();
        cleanup_temp_script(&script);
        assert!(before.pid.is_some() && after.pid.is_some());
        assert_eq!(mgr.status().state, "stopped");
        let state = restored.unwrap();
        assert_eq!(state["workflow"]["status"], "paused_awaiting_failover_approval");
        assert_eq!(state["latestSteps"][1]["simulated"], true);
        assert_eq!(state["latestSteps"][2]["status"], "paused");
        assert_eq!(state["latestSteps"].as_array().unwrap().len(), run["steps"].as_array().unwrap().len());
    }

    #[test]
    fn concurrent_start_shares_one_worker() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../orchestrator/dist/worker.js");
        let mgr = WorkerManager::with_config("node".into(), path, None, Duration::from_secs(3), Duration::from_secs(5));
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let threads: Vec<_> = (0..4).map(|_| {
            let manager = mgr.clone();
            let ready = barrier.clone();
            std::thread::spawn(move || {
                ready.wait();
                manager.ensure_started().unwrap()
            })
        }).collect();
        let pids: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        mgr.shutdown();
        assert!(pids.iter().all(|pid| *pid == pids[0]), "{pids:?}");
    }
    #[test]
    fn round_trips_json_rpc_and_stops_worker_on_shutdown() {
        let real_worker = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("orchestrator")
            .join("dist")
            .join("worker.js");
        assert!(
            real_worker.is_file(),
            "Expected built worker at {} — run pnpm build first",
            real_worker.display()
        );

        let mgr = WorkerManager::with_config(
            "node".to_string(),
            real_worker,
            None,
            Duration::from_secs(3),
            Duration::from_secs(5),
        );

        let resp = mgr.discover_agents();
        assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
        assert_eq!(resp.worker.state, "running");
        assert!(resp.worker.pid.is_some());

        let snapshot = resp.snapshot.expect("expected discovery snapshot");
        let agents = snapshot
            .get("agents")
            .and_then(|v| v.as_array())
            .expect("agents array");
        assert_eq!(agents.len(), 5);
        for agent in agents {
            assert_eq!(
                agent.get("authStatus").and_then(|v| v.as_str()),
                Some("unverified")
            );
            assert_eq!(
                agent.get("availabilityStatus").and_then(|v| v.as_str()),
                Some("unverified")
            );
        }

        mgr.shutdown();
        let after = mgr.status();
        assert_eq!(after.state, "stopped");
        assert!(after.pid.is_none());
        assert!(after.diagnostics.iter().any(|d| d.code == "worker_stopped"));
    }

    #[test]
    fn times_out_hung_worker_kills_it_and_recovers_on_next_call() {
        let script = write_temp_script(
            "hang",
            r#"
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "worker.ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { status: "ready", protocolVersion: 1, nodeVersion: process.version } }) + "\n");
  } else if (msg.method === "agents.discover") {
    // Intentionally hang without replying to test timeout cleanup.
  } else if (msg.method === "worker.shutdown") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\n");
    process.exit(0);
  }
});
"#,
        );

        let mgr = WorkerManager::with_config(
            "node".to_string(),
            script.clone(),
            None,
            Duration::from_millis(400),
            Duration::from_millis(300),
        );

        let resp = mgr.discover_agents();
        assert!(resp.snapshot.is_none());
        assert!(resp.error.as_deref().unwrap_or("").contains("timed out"));
        assert_eq!(resp.worker.state, "error");
        assert!(resp.worker.pid.is_none());
        assert!(resp.diagnostics.iter().any(|d| d.code == "worker_timeout"));

        // Verify the manager can cleanly restart the worker after timeout.
        let ping_after = mgr.ping();
        assert!(ping_after.is_ok(), "worker should recover after timeout kill");
        mgr.shutdown();
        cleanup_temp_script(&script);
    }

    #[test]
    fn handles_worker_crash_and_malformed_stdout_gracefully() {
        let script = write_temp_script(
            "crash",
            r#"
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "worker.ping") {
    process.stdout.write("not-json-noise\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { status: "ready", protocolVersion: 1, nodeVersion: process.version } }) + "\n");
  } else if (msg.method === "agents.discover") {
    process.exit(42);
  }
});
"#,
        );

        let mgr = WorkerManager::with_config(
            "node".to_string(),
            script.clone(),
            None,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );

        let resp = mgr.discover_agents();
        assert!(resp.snapshot.is_none());
        assert!(resp.error.is_some());
        assert_eq!(resp.worker.state, "error");
        assert!(resp.worker.pid.is_none());
        assert!(resp
            .diagnostics
            .iter()
            .any(|d| d.code == "worker_malformed_stdout"));
        assert!(resp.diagnostics.iter().any(|d| d.code == "worker_exited"));

        mgr.shutdown();
        cleanup_temp_script(&script);
    }

    #[test]
    fn forwards_prompt_events_and_cancels_in_flight_prompt() {
        let script = write_temp_script(
            "stream-cancel",
            r#"
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const timers = new Map();
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "worker.ping") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { status: "ready", protocolVersion: 1, nodeVersion: process.version } }) + "\n");
  } else if (msg.method === "prompt.run") {
    const reqId = msg.params.requestId;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "prompt_event", params: { requestId: reqId, type: "delta", text: "chunk-1 " } }) + "\n");
    const t = setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { requestId: reqId, status: "completed", output: "chunk-1 done" } }) + "\n");
    }, 5000);
    timers.set(reqId, { rpcId: msg.id, timer: t });
  } else if (msg.method === "prompt.cancel") {
    const reqId = msg.params.requestId;
    const active = timers.get(reqId);
    if (active) {
      clearTimeout(active.timer);
      timers.delete(reqId);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "prompt_event", params: { requestId: reqId, type: "cancelled" } }) + "\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: active.rpcId, result: { requestId: reqId, status: "cancelled", output: "chunk-1 " } }) + "\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { requestId: reqId, cancelled: true } }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { requestId: reqId, cancelled: false } }) + "\n");
    }
  } else if (msg.method === "worker.shutdown") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\n");
    process.exit(0);
  }
});
"#,
        );

        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen_clone = Arc::clone(&seen);
        let mgr = WorkerManager::with_config(
            "node".to_string(),
            script.clone(),
            None,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        mgr.set_prompt_emitter(Arc::new(move |ev| {
            if let Ok(mut list) = seen_clone.lock() {
                list.push(ev.clone());
            }
        }));

        let mgr_run = mgr.clone();
        let run_handle = thread::spawn(move || {
            mgr_run.run_prompt(RunPromptRequest {
                request_id: "req-stream-1".to_string(),
                agent: "opencode".to_string(),
                model_id: "opencode/test-free".to_string(),
                prompt: "review".to_string(),
                session_id: None,
                timeout_ms: Some(10_000),
            })
        });

        // Wait until the first streamed delta event arrives.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let has_delta = seen
                .lock()
                .map(|list| list.iter().any(|ev| ev.get("type").and_then(|v| v.as_str()) == Some("delta")))
                .unwrap_or(false);
            if has_delta || Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        let cancel_res = mgr
            .cancel_prompt("req-stream-1".to_string())
            .expect("cancel_prompt should succeed while prompt.run is active");
        assert_eq!(cancel_res.get("cancelled").and_then(|v| v.as_bool()), Some(true));

        let run_res = run_handle
            .join()
            .expect("run thread join")
            .expect("run_prompt should resolve cancelled");
        assert_eq!(run_res.get("status").and_then(|v| v.as_str()), Some("cancelled"));
        assert!(seen
            .lock()
            .unwrap()
            .iter()
            .any(|ev| ev.get("type").and_then(|v| v.as_str()) == Some("cancelled")));

        mgr.shutdown();
        cleanup_temp_script(&script);
    }

    #[test]
    fn concurrent_discover_shares_one_worker_and_restarts_cleanly() {
        let real_worker = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("orchestrator")
            .join("dist")
            .join("worker.js");
        assert!(real_worker.is_file(), "Build the orchestrator first");

        let mgr = WorkerManager::with_config(
            "node".to_string(),
            real_worker,
            None,
            Duration::from_secs(5),
            Duration::from_secs(10),
        );

        let barrier = Arc::new(std::sync::Barrier::new(6));
        let mut handles = Vec::new();
        for _ in 0..6 {
            let m = mgr.clone();
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                m.discover_agents()
            }));
        }

        let results: Vec<DiscoveryResponse> = handles
            .into_iter()
            .map(|h| h.join().expect("thread join"))
            .collect();

        let mut pids = std::collections::HashSet::new();
        for res in &results {
            assert!(res.error.is_none(), "concurrent discover error: {:?}", res.error);
            assert!(res.snapshot.is_some());
            assert_eq!(res.worker.state, "running");
            pids.insert(res.worker.pid.expect("pid present"));
        }
        assert_eq!(pids.len(), 1, "expected exactly 1 shared worker PID, got {:?}", pids);

        let started_count = mgr
            .diagnostics()
            .iter()
            .filter(|d| d.code == "worker_started")
            .count();
        assert_eq!(started_count, 1, "expected worker_started exactly once");

        let before_restart = mgr.status().pid.expect("pid before restart");
        let after_restart = mgr.restart();
        assert_eq!(after_restart.state, "running");
        assert!(after_restart.pid.is_some());
        assert_ne!(after_restart.pid, Some(before_restart));

        mgr.shutdown();
        assert_eq!(mgr.status().state, "stopped");
    }

    #[test]
    fn native_bridge_end_to_end_smoke_with_built_worker() {
        let real_worker = resolve_worker_script(None);
        if !real_worker.is_file() {
            panic!("Built worker missing at {:?} — run pnpm build first", real_worker);
        }

        let tmp = std::env::temp_dir().join(format!("relay-native-smoke-{}", unix_millis()));
        let repo_dir = tmp.join("repo");
        std::fs::create_dir_all(&repo_dir).expect("create repo dir");
        let db_path = tmp.join("isolated.sqlite");
        let wrapper_path = tmp.join("worker-wrapper.mjs");

        // Tiny wrapper isolates RELAY_DB_PATH without modifying production WorkerManager spawn logic.
        let clean_worker_url = format!(
            "file:///{}",
            real_worker
                .to_string_lossy()
                .trim_start_matches(r"\\?\")
                .replace('\\', "/")
        );
        let wrapper_src = format!(
            "process.env.RELAY_DB_PATH = {};\nconst mod = await import({});\nmod.startStdioWorker();\n",
            serde_json::to_string(&db_path.to_string_lossy().to_string()).unwrap(),
            serde_json::to_string(&clean_worker_url).unwrap(),
        );
        std::fs::write(&wrapper_path, wrapper_src).expect("write wrapper");

        // Initialize disposable Git repo with broken fixture + dirty user sentinel.
        let run_git = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&repo_dir)
                .env("GIT_TERMINAL_PROMPT", "0")
                .output()
                .expect("run git");
            assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
        };
        run_git(&["init", "-b", "main"]);
        run_git(&["config", "user.email", "relay-native@example.invalid"]);
        run_git(&["config", "user.name", "Relay Native Smoke"]);
        std::fs::write(repo_dir.join("calc.mjs"), "export function add(a, b) { return 0; }\n").unwrap();
        std::fs::write(
            repo_dir.join("calc.test.mjs"),
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('add(2,3)===5', () => assert.equal(add(2,3), 5));\n",
        ).unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-m", "initial broken calc"]);
        std::fs::write(repo_dir.join("SENTINEL.txt"), "USER_DIRTY_SENTINEL=native-0859\n").unwrap();

        let repo_str = repo_dir.to_string_lossy().to_string();
        let mgr = Arc::new(WorkerManager::with_config(
            "node".to_string(),
            wrapper_path,
            None,
            Duration::from_secs(5),
            Duration::from_secs(15),
        ));

        // 1. Project open + list + git inspect + isolated worktree create.
        let opened = mgr.call_allowlisted("projects.open", json!({ "rootDir": repo_str })).expect("projects.open");
        assert!(opened.pointer("/project/rootPath").is_some());
        let listed = mgr.call_allowlisted("projects.list", json!({})).expect("projects.list");
        let projects = listed.get("projects").and_then(|v| v.as_array()).expect("projects array");
        assert_eq!(projects.len(), 1);

        let inspected = mgr.call_allowlisted("worktrees.inspect", json!({ "repoDir": repo_str })).expect("worktrees.inspect");
        assert_eq!(inspected.get("isGitRepo").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(inspected.get("isDirty").and_then(|v| v.as_bool()), Some(true));
        let base_head = inspected.get("headSha").and_then(|v| v.as_str()).expect("base headSha").to_string();

        let wt = mgr.call_allowlisted("worktrees.create", json!({
            "repoDir": repo_str,
            "taskId": "native-smoke-task",
            "writerId": "builder"
        })).expect("worktrees.create");
        let wt_id = wt.get("id").and_then(|v| v.as_str()).expect("wt id").to_string();
        let wt_path = wt.get("worktreePath").and_then(|v| v.as_str()).expect("wt path").to_string();

        // 2. Team config default & local read-only CLI/IDE status (no OpenCode/external calls!).
        let team_def = mgr.call_allowlisted("team.configDefault", json!({})).expect("team.configDefault");
        assert_eq!(
            team_def.pointer("/config/manager/primary/provider").and_then(|v| v.as_str()),
            Some("ollama")
        );
        let ext_cli = mgr.call_allowlisted("externalCli.status", json!({})).expect("externalCli.status");
        let codex_item = ext_cli
            .get("items")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().find(|x| x.get("id").and_then(|i| i.as_str()) == Some("codex")));
        assert_eq!(codex_item.and_then(|x| x.get("failClosedDefault")).and_then(|v| v.as_bool()), Some(true));

        // 3. Slow loopback cancel test through real Rust bridge (proves concurrent team.cancel!).
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let _accept_handle = thread::spawn(move || {
            if let Ok((_stream, _)) = listener.accept() {
                thread::sleep(Duration::from_millis(800));
            }
        });
        let cancel_run_id = "native-cancel-1";
        let mgr_run = mgr.clone();
        let repo_for_run = repo_str.clone();
        let run_handle = thread::spawn(move || {
            mgr_run.call_allowlisted("team.run", json!({
                "runId": cancel_run_id,
                "goal": "Slow loopback cancel check",
                "projectRoot": repo_for_run,
                "teamConfig": {
                    "manager": { "primary": { "provider": "custom-openai", "modelId": "slow-local" }, "fallbacks": [] },
                    "builder": { "primary": { "provider": "custom-openai", "modelId": "slow-local" }, "fallbacks": [] },
                    "reviewer": { "primary": { "provider": "custom-openai", "modelId": "slow-local" }, "fallbacks": [] },
                    "maxRounds": 1,
                    "customEndpoint": { "baseUrl": format!("http://127.0.0.1:{port}/v1"), "modelId": "slow-local", "label": "Local Slow" }
                },
                "timeoutMsPerCall": 15000
            }))
        });
        thread::sleep(Duration::from_millis(200));
        let cancel_ack = mgr.call_allowlisted("team.cancel", json!({ "runId": cancel_run_id })).expect("team.cancel");
        assert_eq!(cancel_ack.get("cancelled").and_then(|v| v.as_bool()), Some(true));
        let cancel_res = run_handle.join().expect("run thread").expect("team.run result");
        assert_eq!(cancel_res.get("status").and_then(|v| v.as_str()), Some("cancelled"));

        // 4. Patch preview -> stale rejection -> approved partial (RED) -> approved fix (GREEN) inside worktree.
        let scan = mgr.call_allowlisted("workspace.scan", json!({ "rootDir": wt_path })).expect("workspace.scan");
        let calc_sha = scan
            .get("files")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().find(|f| f.get("relPath").and_then(|s| s.as_str()) == Some("calc.mjs")))
            .and_then(|f| f.get("sha256"))
            .and_then(|v| v.as_str())
            .expect("calc.mjs sha256")
            .to_string();

        let red_test = mgr.call_allowlisted("workspace.runTests", json!({
            "rootDir": wt_path,
            "commandId": "node-test",
            "workflowId": "native-smoke-wf"
        })).expect("workspace.runTests RED");
        assert_eq!(red_test.get("passed").and_then(|v| v.as_bool()), Some(false));

        let stale_apply = mgr.call_allowlisted("workspace.applyPatch", json!({
            "rootDir": wt_path,
            "humanApproved": true,
            "edits": [{ "relPath": "calc.mjs", "expectedSha256": "deadbeefstale", "newContent": "export function add(a,b){return a+b;}\n" }]
        })).expect("stale apply");
        assert_eq!(stale_apply.get("status").and_then(|v| v.as_str()), Some("paused_stale"));

        let unapproved_apply = mgr.call_allowlisted("workspace.applyPatch", json!({
            "rootDir": wt_path,
            "humanApproved": false,
            "edits": [{ "relPath": "calc.mjs", "expectedSha256": calc_sha, "newContent": "export function add(a,b){return a+b;}\n" }]
        })).expect("unapproved apply");
        assert_eq!(unapproved_apply.get("status").and_then(|v| v.as_str()), Some("paused_approval_required"));

        let preview = mgr.call_allowlisted("workspace.previewPatch", json!({
            "rootDir": wt_path,
            "edits": [{ "relPath": "calc.mjs", "expectedSha256": calc_sha, "newContent": "export function add(a,b){return a+b;}\n" }]
        })).expect("previewPatch");
        assert_eq!(preview.get("staleCount").and_then(|v| v.as_u64()), Some(0));

        let ok_apply = mgr.call_allowlisted("workspace.applyPatch", json!({
            "rootDir": wt_path,
            "humanApproved": true,
            "edits": [{ "relPath": "calc.mjs", "expectedSha256": calc_sha, "newContent": "export function add(a,b){return a+b;}\n" }]
        })).expect("approved apply");
        assert_eq!(ok_apply.get("status").and_then(|v| v.as_str()), Some("applied"));

        let green_test = mgr.call_allowlisted("workspace.runTests", json!({
            "rootDir": wt_path,
            "commandId": "node-test",
            "workflowId": "native-smoke-wf"
        })).expect("workspace.runTests GREEN");
        assert_eq!(green_test.get("passed").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(green_test.get("exitCode").and_then(|v| v.as_i64()), Some(0));

        // Main repo MUST remain untouched before explicit merge approval!
        let main_before_merge = std::fs::read_to_string(repo_dir.join("calc.mjs")).unwrap();
        assert!(main_before_merge.contains("return 0"), "main modified before merge approval!");

        // 5. Merge gates through Rust bridge: unapproved rejected, stale base rejected, explicit approval succeeds.
        let merge_unapproved = mgr.call_allowlisted("worktrees.apply", json!({
            "repoDir": repo_str,
            "sourceWorktreePath": wt_path,
            "changedFiles": ["calc.mjs"],
            "expectedBaseHeadSha": base_head,
            "humanApproved": false
        })).expect("merge unapproved");
        assert_eq!(merge_unapproved.get("status").and_then(|v| v.as_str()), Some("paused_approval_required"));

        let merge_stale = mgr.call_allowlisted("worktrees.apply", json!({
            "repoDir": repo_str,
            "sourceWorktreePath": wt_path,
            "changedFiles": ["calc.mjs"],
            "expectedBaseHeadSha": "0000000000000000000000000000000000000000",
            "humanApproved": true
        })).expect("merge stale");
        assert_eq!(merge_stale.get("status").and_then(|v| v.as_str()), Some("paused_stale_base"));

        let merge_ok = mgr.call_allowlisted("worktrees.apply", json!({
            "repoDir": repo_str,
            "sourceWorktreePath": wt_path,
            "changedFiles": ["calc.mjs"],
            "expectedBaseHeadSha": base_head,
            "humanApproved": true
        })).expect("merge ok");
        assert_eq!(merge_ok.get("status").and_then(|v| v.as_str()), Some("applied"));
        assert!(std::fs::read_to_string(repo_dir.join("calc.mjs")).unwrap().contains("a+b"));
        assert_eq!(
            std::fs::read_to_string(repo_dir.join("SENTINEL.txt")).unwrap().trim(),
            "USER_DIRTY_SENTINEL=native-0859"
        );

        // 6. Save memory + running/stopped sessions -> REAL Rust worker restart -> reconcile & History check.
        mgr.call_allowlisted("memory.project.save", json!({
            "projectRoot": repo_str,
            "topicKey": "exports",
            "kind": "convention",
            "content": "Always export pure functions using ESM.",
            "provenance": "human_approved"
        })).expect("memory.project.save");
        mgr.call_allowlisted("supervised.upsert", json!({
            "id": "sess-live-before-restart",
            "taskId": "native-smoke-task",
            "projectRoot": repo_str,
            "role": "builder",
            "provider": "ollama",
            "modelId": "qwen3.5:4b",
            "worktreeId": wt_id,
            "status": "running",
            "hasWriterLock": true,
            "outputLog": "running before restart"
        })).expect("upsert running");
        mgr.call_allowlisted("supervised.upsert", json!({
            "id": "sess-stopped-before-restart",
            "taskId": "native-smoke-task",
            "projectRoot": repo_str,
            "role": "builder",
            "provider": "ollama",
            "modelId": "qwen3.5:4b",
            "worktreeId": wt_id,
            "status": "stopped",
            "hasWriterLock": false,
            "outputLog": "user clicked stop"
        })).expect("upsert stopped");

        let pid_before = mgr.status().pid.expect("pid before restart");
        let after_restart = mgr.restart();
        assert_eq!(after_restart.state, "running");
        assert_ne!(after_restart.pid, Some(pid_before));

        let reconciled = mgr.call_allowlisted("supervised.reconcileRestart", json!({
            "projectRoot": repo_str,
            "liveSessionIds": []
        })).expect("reconcileRestart");
        assert!(
            reconciled.get("deadNeedsRelaunch").and_then(|v| v.as_array()).unwrap()
                .iter().any(|x| x.as_str() == Some("sess-live-before-restart"))
        );
        assert!(
            reconciled.get("preservedStopped").and_then(|v| v.as_array()).unwrap()
                .iter().any(|x| x.as_str() == Some("sess-stopped-before-restart"))
        );

        let mem_after = mgr.call_allowlisted("memory.project.list", json!({ "projectRoot": repo_str })).expect("memory list after restart");
        assert_eq!(mem_after.get("entries").and_then(|v| v.as_array()).map(|a| a.len()), Some(1));

        let hist_after = mgr.call_allowlisted("team.history", json!({ "projectRoot": repo_str })).expect("team.history after restart");
        let runs = hist_after.get("runs").and_then(|v| v.as_array()).expect("runs array");
        assert!(runs.iter().any(|r| r.get("id").and_then(|v| v.as_str()) == Some(cancel_run_id) && r.get("status").and_then(|v| v.as_str()) == Some("cancelled")));

        mgr.shutdown();
        assert_eq!(mgr.status().state, "stopped");
        let _ = std::fs::remove_dir_all(format!("{}.relay-worktrees", repo_dir.display()));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
