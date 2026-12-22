# Relay progress

## Stage 1 — Connect (2026-12-21)

### Scope delivered
- **Node TypeScript stdio worker** (`apps/orchestrator/protocol.ts`, `apps/orchestrator/discovery.ts`, `apps/orchestrator/worker.ts`):
  - JSON-RPC 2.0 over newline-delimited stdio supporting `worker.ping`, `agents.discover`, `worker.shutdown`, and streamed `diagnostic` notifications.
  - Strict allowlist PATH lookup for fixed CLI targets only (`opencode`, `codex`, `agy`, `ollama`, `claude-cli`). Rejects arbitrary/user-supplied commands or extra RPC parameters with `-32602` (`INVALID_PARAMS`).
  - Windows-safe PATH parsing (case-insensitive `PATH`/`PATHEXT`, strips quoted entries, skips relative segments, restricts extensions to `.com`, `.exe`, `.bat`, `.cmd` and requires regular files, avoiding `.js`/`.vbs` or directories).
  - Separate detection of companion desktop/IDE apps (`Claude Desktop`, `Antigravity IDE`) from CLI availability (`claude-cli`, `agy`).
  - No discovered CLIs executed, no credential/config/secret files read, and all `authStatus` and `availabilityStatus` values explicitly reported as `unverified`.
- **Tauri Rust worker host** (`apps/desktop/src-tauri/src/worker.rs`, `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src-tauri/tauri.conf.json`):
  - Manages the Node worker lifecycle from Rust over stdio (`CREATE_NO_WINDOW` on Windows).
  - Exposes Tauri commands `get_worker_status`, `discover_agents`, `restart_worker`, and `get_diagnostics`, and forwards worker/host diagnostic events via `relay://diagnostic`.
  - Handles missing worker script, spawn failures, malformed stdout, stderr capture (truncated), unexpected worker exit, and per-request timeouts (killing hung worker processes so subsequent calls recover cleanly).
  - Stops the worker gracefully on `RunEvent::Exit` with a 500 ms grace period followed by kill/wait, plus `Drop` safety net on `ActiveWorker`.
  - Updated `project/package.json` `"desktop"` script to build `@relay/orchestrator` before launching `tauri dev`.
- **React desktop discovery screen** (`apps/desktop/src/App.tsx`, `apps/desktop/src/types.ts`, `apps/desktop/src/styles.css`, `apps/desktop/main.tsx`, `apps/desktop/tsconfig.json`):
  - Real refresh (`discover_agents`) and worker restart (`restart_worker`) actions with live worker status (state, PID, Node version, protocol version, last scan).
  - Distinct status pills for CLI detection (`Detected` / `Missing`), `Account: Unverified`, and `Availability: Unverified`.
  - Separate section and inline notes distinguishing `Claude Desktop` and `Antigravity IDE` from `Claude CLI` and `agy`.
  - Deduplicated live diagnostic event feed from Rust host and Node worker.
  - Honest empty/error states in browser preview (`!isTauri()`) and on worker failures/timeouts — no synthetic agent data.

### Verification evidence
- **Repo / branch confirmed**: `C:/Users/ryan1/Projects/orbit` on `codex/relay-foundation` (existing Stage 0 changes preserved; only `project/` modified; no commits/resets/pushes).
- **Toolchain observed**: Node `v26.13.1`, pnpm `11.25.0`, Cargo `1.100.1`.
- **`pnpm build`** (from `project/`): passed (`2/2` packages: `@relay/orchestrator` `tsc`, `@relay/desktop` `tsc --noEmit && vite build`).
- **`pnpm test`** (from `project/`, with `--exclude "dist/**"` in `apps/orchestrator/package.json`): passed (`3/3` test files, `12/12` unique tests: `discovery.test.ts` 6, `worker.test.ts` 3, `routing.test.ts` 3).
  - Covers Windows `.cmd`/`.exe` resolution, case-insensitive `PATH`/`PATHEXT`, unsafe `.js`/directory skipping, non-allowlisted name rejection, empty `PATH`, POSIX executable bit check, companion-vs-CLI separation, secret non-leakage, JSON-RPC error codes, and real `dist/worker.js` stdio ping/discover/shutdown exit `0`.
- **`cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`Finished dev profile` in `2.90s`, no warnings; `E0596` match-guard borrow at `worker.rs:250` fixed by moving `worker.is_alive()` inside the `Some(worker)` arm).
- **`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`4 passed; 0 failed` in `0.71s`).
  - `missing_worker_script_reports_clean_error_without_panic`
  - `round_trips_json_rpc_and_stops_worker_on_shutdown`
  - `times_out_hung_worker_kills_it_and_recovers_on_next_call`
  - `handles_worker_crash_and_malformed_stdout_gracefully`
- **Direct stdio worker dry-run** (`node apps/orchestrator/dist/worker.js` with `worker.ping`, `agents.discover`, `worker.shutdown`, exited `0`):
  - Scanned 33 absolute `PATH` entries; no CLIs executed, no secrets read.
  - `opencode`: detected via `.cmd` (`C:\Users\ryan1\AppData\Roaming\npm\opencode.cmd`), auth/availability `unverified`.
  - `codex`: detected via `.cmd` (`C:\Users\ryan1\AppData\Roaming\npm\codex.cmd`), auth/availability `unverified`.
  - `ollama`: detected via `.exe` (`C:\Users\ryan1\AppData\Local\Programs\Ollama\ollama.exe`), auth/availability `unverified`.
  - `agy`: missing on `PATH`; `Antigravity IDE` detected separately (`C:\Users\ryan1\AppData\Local\Programs\Antigravity IDE\bin\antigravity-ide.cmd`).
  - `claude-cli`: missing on `PATH`; `Claude Desktop` detected separately (`C:\Users\ryan1\AppData\Local\Microsoft\WindowsApps\Claude_pzs8sxrjxfjjc`).

### Known limits (intentional for Stage 1)
- **No live GUI window verification** was run in this session (avoided launching a visible desktop window); native compilation, Rust IPC/worker lifecycle, and stdio protocol were verified via `cargo check`, `cargo test`, `pnpm build`, and `pnpm test`.
- **No CLI execution or version checks** are run in Stage 1 (`versionCheck.status` is `"not_run"`), so Relay does not invoke external binaries or verify runtime flags, auth, quota, or model access.
- **Account and availability checks** are intentionally deferred; all agents report `unverified`.
- **Companion app detection** checks well-known Windows/macOS install locations and `WindowsApps` prefixes only. Custom/portable install locations outside those paths will report not detected. Note that WindowsApps `claude-desktop.exe` execution alias is not matched by `statSync` on this machine, so detection fell back cleanly to the `Claude_*` directory entry.
- **Packaged installer bundling** of `apps/orchestrator/dist/worker.js` is not configured yet (`resolve_worker_script` falls back to `resource_dir/orchestrator/worker.js` and exe-sibling paths when ready in Stage 8).
- **Vitest exclusion**: `apps/orchestrator/package.json` now passes `--exclude "dist/**"` so `pnpm test` runs only the 12 unique source tests while leaving Stage 0 `tsconfig.json` untouched.

## Stage 1 independent Windows smoke test

The first native launch exposed a Windows namespaced path mismatch. Normalizing both entry paths fixed startup. The stdio regression test now uses that form. All 12 unique TypeScript tests passed. A native debug run detected OpenCode, Codex and Ollama, plus separate Antigravity IDE and Claude Desktop installations. Refresh preserved the worker. Restart replaced it and completed a fresh scan. After closing the window neither worker remained. No provider authentication or inference was tested. Next is Stage 2, a bounded OpenCode review on synthetic input.

## Stage 2 — Run one real review (2026-12-21)

### Scope delivered
- **Secret redaction** (`apps/orchestrator/redact.ts`): redacts private key blocks, `Bearer`/`Basic` tokens, common API key prefixes (`sk-`, `gsk_`, `gh*_`, `AIza`, `xox*-`, `AKIA`), credential key/value assignments, URL query secrets, and sensitive env values (length ≥ 12) across streamed chunks, errors, and diagnostics.
- **Stage 2 JSON-RPC protocol** (`apps/orchestrator/protocol.ts`):
  - Added strict Zod schemas for `providers.probe`, `prompt.run` (`agent: "opencode"` only, bounded text prompt, safe `sessionId`/`requestId`, bounded `timeoutMs`), `prompt.cancel`, and streamed `prompt_event` notifications (`started`, `session`, `delta`, `tool_blocked`, `error`, `completed`, `cancelled`, `timeout`).
- **Safe OpenCode CLI adapter** (`apps/orchestrator/opencode.ts`):
  - Resolves Windows npm `opencode.cmd` directly to `node_modules\opencode-ai\bin\opencode.exe` (`shell: false`, zero `cmd.exe` shell interpolation; refuses unknown `.cmd` scripts or traversal targets).
  - Probes via documented noninteractive `opencode --version` and `opencode models opencode --verbose` only (no credential reads).
  - Strictly filters selectable models to explicitly free zero-cost `opencode/*-free` IDs (`providerID === "opencode"`, `cost.input === 0`, `cost.output === 0`, `cost.cache.read/write === 0`, `-free` suffix). Excludes `opencode/big-pickle`, paid models, `agentrouter/*`, and `omniroute/*`; no paid default.
  - Runs each prompt with fixed argv (`run --format json --pure --agent relay-text --model <id> --dir <isolatedTempDir> [--session <id>] -- <prompt>`), closed stdin (`stdio: ["ignore", "pipe", "pipe"]`), fresh disposable temp directory with no project files, and deny-all tool/permission config (`opencode.json` + `OPENCODE_CONFIG_CONTENT`).
  - Handles process-tree cleanup (`taskkill /T /F /PID` on Windows) and temp-dir removal on completion, cancel, timeout, or worker shutdown.
  - Reports honest unavailable reasons for Codex CLI (no verified zero-spend route established; credentials not read), Ollama (deferred to Stage 4), Claude Code CLI (separate optional CLI; unavailable in Stage 2), Claude Desktop Free (MCP experiment planned later), and `agy` (missing on PATH; separate from Antigravity IDE).
- **Async Node stdio worker** (`apps/orchestrator/worker.ts`):
  - Preserved existing `path.toNamespacedPath(...)` fix in `isMainModule()`.
  - Added concurrent `handleLineAsync` dispatch in `startStdioWorker()` so `prompt.cancel` executes immediately while `prompt.run` streams, plus `cancelAll()` on shutdown/EOF/signals.
  - Kept synchronous `handleLine` for backward compatibility with Stage 1 tests.
- **Tauri Rust host** (`apps/desktop/src-tauri/src/worker.rs`, `apps/desktop/src-tauri/src/lib.rs`):
  - Forwarded `prompt_event` notifications to `relay://prompt-event`.
  - Added `probe_providers`, `run_prompt`, and `cancel_prompt` IPC commands (`cancel_prompt` never blocks on in-flight `run_prompt`).
  - Fixed `worker.rs:668` pattern-guard borrow using `.map(|worker| worker.is_alive())`.
- **Stage 2 React UI** (`apps/desktop/src/App.tsx`, `apps/desktop/src/types.ts`, `apps/desktop/src/fixtures.ts`, `apps/desktop/src/styles.css`):
  - Did **not** modify, save, discard, or format `apps/desktop/main.tsx` or `apps/desktop/vite.config.ts`.
  - Agent & explicitly-free model selectors, visible destination banner, explicit Send button (no auto-send), synthetic shipping-policy review and follow-up fixture buttons (same session ID), in-memory session history, live incremental text streaming, Cancel, Timeout selector, New session, actionable error display, provider probe status grid, Stage 1 discovery list, and redacted diagnostic log.

### Verification evidence
- **`pnpm build`** (from `project/`): passed (`2/2` packages: `@relay/orchestrator` `tsc`, `@relay/desktop` `tsc --noEmit && vite build`).
- **`pnpm test`** (from `project/`): passed (`4/4` test files, `24/24` unique tests: `discovery.test.ts` 6, `worker.test.ts` 3, `opencode.test.ts` 12, `routing.test.ts` 3).
  - Covers secret redaction, Windows `.cmd` shim resolution and traversal refusal, strict free-model filtering, fixed argv with `--` delimiter, deny-all tool config, NDJSON parsing, live delta streaming + redaction + tool-attempt blocking + temp-dir cleanup, invalid/paid model rejection without spawning, redacted non-zero exit errors, cancellation + child kill, timeout + child kill, and worker RPC rejection of `agent: "codex"` and extra params.
- **`cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`2.63s`, no warnings).
- **`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`5 passed; 0 failed` in `0.55s`), including new `forwards_prompt_events_and_cancels_in_flight_prompt`.
- **Live stdio worker probe & single synthetic shipping review test** (`node apps/orchestrator/dist/worker.js`):
  - `providers.probe`: `opencode` `ready` (`v1.19.6`, direct binary `C:\Users\ryan1\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.exe`), **9 explicitly free models verified** (`deepseek-v4.1-flash-free`, `flint-v1.1-free`, `hy4-flash-free`, `iceman-free`, `mimo-v2.6-flash-free`, `muse-ember-1.1-free`, `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`, `subq-savant-1.4-free`), **1 excluded** (`opencode/big-pickle`, lacks `-free` suffix). `codex` reported `unavailable` (no verified zero-spend route established).
  - Single live synthetic review on `opencode/deepseek-v4.1-flash-free` (`timeoutMs: 60000`): emitted `["started","timeout"]` after `60147 ms`, cleanly killed the OpenCode child process, returned actionable timeout error (`OpenCode timed out after 60s. Child process stopped.`), and worker exited cleanly (`WORKER_EXIT: 0`).
  - One 20s diagnostic capture on `opencode/nemotron-3.5-lightning-free` with `--print-logs --log-level INFO` confirmed OpenCode booted cleanly inside the disposable temp dir, loaded our `opencode.json`, selected `llm.provider=opencode`, `llm.model=nemotron-3.5-lightning-free`, created a session, and began waiting on OpenCode's remote `ai-sdk` inference stream (including an automatic `agent=title` request before completing).

### Known limits (Stage 2)
- **Live free-tier inference latency / completion not yet observed**: On this machine during the test window, both the 60s `opencode/deepseek-v4.1-flash-free` run and the 20s `opencode/nemotron-3.5-lightning-free` diagnostic timed out while waiting for the remote OpenCode free endpoint to stream its first text chunk. Timeout handling, child cleanup, and worker exit were proven end-to-end; completing the live 2-turn synthetic shipping review exchange should be verified interactively when launching the desktop app (or trying another listed free model / 90–120s timeout).
- **OpenCode internal rule & global config loading**: OpenCode v1.19.6 still reads the user's global `~/.config/opencode/` files when booting (emitting a harmless compatibility warning on this machine) and appends one internal `external_directory` allow rule for its own `tool-output` directory after our deny-all config. All tool permissions (`*`, `bash`, `edit`, `write`, `patch`, `read`, `glob`, `grep`, `list`, `webfetch`, `websearch`, `task`, `skill`, `doom_loop`, `external_directory`) are set to `deny` and tools disabled.
- **In-memory session history only**: Turns and `sessionId` clear when Relay closes or restarts (SQLite persistence is Stage 3).
- **Desktop GUI launch left to Codex**: Not launched in this session; `apps/desktop/main.tsx` and `apps/desktop/vite.config.ts` were left untouched.

---

## RELAY-AWAY-BUILD Checklist & Resume Point (2026-12-21)

**Status:** In progress — implementing Stage 2.5 and Stages 3–8 sequentially without stopping for signoff.
**Branch / Path:** `codex/relay-foundation` inside `C:/Users/ryan1/Projects/orbit/project`.
**Safety boundaries:** Preserve `apps/desktop/main.tsx` (untouched), `apps/desktop/vite.config.ts`, `worker.ts` Windows namespaced path fix, and root `README.md`. No commits/push/reset/clean, no external AI calls (OpenCode free quotas previously exhausted — do not retry live), no credential reads, no model downloads, no Playwright or desktop GUI launch.

- [x] **Stage 2.5** — Distinguish discovery, auth, live success, explicit quota, and unknown timeout. Add Ollama loopback streaming chat (`http://127.0.0.1:11434`, installed `qwen3.5:4b`), follow-ups, provider selection, timeout & cancel. Keep Claude Desktop Free assisted handoff/MCP separate from optional Claude Code, Codex, and `agy`.
- [x] **Stage 3** — SQLite durable checkpoints (`node:sqlite` `DatabaseSync`), conversation/session memory, redacted event & action ledger, input revision hashing, and restart recovery (recover pending tests without repeating completed review; stale input invalidates stale evidence).
- [x] **Stage 4** — User-approved zero-spend failover from OpenCode to local Ollama with explicit context preview, visible outage simulation (quota / worker / timeout), bounded retries, duplicate-action prevention, and pause on stale git diff or unresolved/pending side effects.
- [x] **Stage 5** — Trusted deterministic shipping-policy verifier (integer cents per ROADMAP: `(5000,0)=>true`, `(4999,0)=>false`, `(6000,1500)=>false`, `(5000,5000)=>false`, `(9999,4999)=>true`) executed strictly without running arbitrary generated code (safe AST/static/expression parser + sandboxed pattern evaluator), evidence saved against tested revision, bounded correction loop, false-success rejection, and deploy-action approval gate (blocked by default).
- [x] **Stage 6** — Polished responsive React Flow (`@xyflow/react`) workflow canvas tied to actual run state, manual shipping template, editable node config/priority, live timeline, pause/resume/switch controls, diagnostics secondary panel.
- [x] **Stage 7** — Validated natural-language workflow graph drafts (Zod) with bounded-loop/unknown-tool rejection, keyless local Qwen (Ollama) draft adapter, manual template fallback, and optional Gemini Flash / Groq GPT-OSS 120B adapters for later user configuration (no OpenRouter, no live cloud calls).
- [x] **Stage 8** — Local integration wiring, updated setup docs (`README.md`), stage QA checklist, demo walkthrough script, focused offline unit/integration tests, `pnpm build`, `pnpm test`, `cargo check`, `cargo test`, and clear handoff.

**Status:** Complete (all offline checks & builds green; live GUI walkthrough and live Ollama server session deferred until user returns).

### Files added / updated in RELAY-AWAY-BUILD
- **Orchestrator (`project/apps/orchestrator/`)**:
  - `ollama.ts` (new): loopback-only Ollama `/api/tags` probe and `/api/chat` NDJSON streaming runner (`qwen3.5:4b` preferred, `AbortController` cancel/timeout, redaction, rejects non-loopback hosts).
  - `opencode.ts` (updated): added `classifyOpenCodeError` (`explicit_quota`, `auth_error`, `unknown_timeout`, `runtime_error`, `cancelled`, `none`); no live OpenCode retry performed.
  - `store.ts` (new): durable `node:sqlite` (`DatabaseSync`, WAL mode) store for sessions, redacted messages, workflows, checkpoints, idempotency/action ledger, verification evidence (with stale invalidation on revision change), redacted events, and `inspectRecovery`.
  - `verifier.ts` (new): zero-`eval` recursive-descent shipping-policy verifier for all 5 canonical ROADMAP integer-cents fixtures, false-success-claim detection, and `checkActionApproval` deploy/push/destructive gate.
  - `failover.ts` (new): deterministic Stage 4+5 workflow runner with explicit redacted context preview, user failover approval, visible `[SIMULATED]` outages, bounded retries, duplicate-review prevention, stale-git & pending-side-effect pauses, and bounded correction loop.
  - `workflowDraft.ts` (new): strict Zod `WorkflowGraphSchema`, OpenRouter/unknown-tool/unbounded-cycle rejection, keyless manual shipping demo template, keyless local Ollama Qwen draft adapter, and unconfigured Gemini Flash / Groq GPT-OSS 120B specs.
  - `protocol.ts` & `worker.ts` (updated, preserving `path.toNamespacedPath(...)` fix): refined status taxonomy fields, `agent: "opencode" | "ollama"`, and JSON-RPC methods `sessions.{list,get,delete}`, `workflow.{state,run,contextPreview,resolvePending}`, `verifier.check`, `draft.{generate,validate}`, and `events.list`.
  - `stages.test.ts` (new): 7 focused offline test cases covering Stages 2.5, 3, 4, 5, and 7.
- **Tauri Rust host (`project/apps/desktop/src-tauri/src/`)**:
  - `worker.rs` & `lib.rs` (updated): added strictly allowlisted `worker_call` IPC command forwarding Stage 3–7 RPC methods to the Node worker with per-method timeouts.
- **Desktop React UI (`project/apps/desktop/`)**:
  - `package.json`: added `@xyflow/react`.
  - `src/WorkflowCanvas.tsx` (new): interactive React Flow canvas with custom status-coded nodes and animated failover/correction edges.
  - `src/App.tsx`, `src/types.ts`, `src/styles.css` (updated): 5-tab workbench (**Workflow & Recovery**, **Chat & Routes**, **Verify & Gates**, **Draft Graph**, **Diagnostics** secondary).
  - `main.tsx` & `vite.config.ts`: **preserved untouched**.
- **Docs (`project/`)**:
  - `README.md` (updated; root `README.md` left untouched).
  - `docs/QA_CHECKLIST.md` (new): stage QA checklist and 2-minute demo walkthrough.
  - `docs/PROGRESS.md` (updated).

### Verification evidence
- **`pnpm build`** (from `project/`): passed (`2/2` packages in `1.844s`). Note: harmless Vite/Rolldown directive warnings (`"use client"`, `"use no memo"`) from `@xyflow/react` and `react-compiler-runtime`.
- **`pnpm test`** (from `project/`): passed (`5/5` test files, `31/31` unique tests in `3.43s`: `discovery.test.ts` 6, `stages.test.ts` 7, `worker.test.ts` 3, `opencode.test.ts` 12, `routing.test.ts` 3).
- **`cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`33.20s`, no warnings).
- **`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`5 passed; 0 failed` in `0.53s`).
- **Environment check**: `node:sqlite` (`DatabaseSync`) confirmed available on Node `v26.13.1`; local Ollama server was offline at `http://127.0.0.1:11434` during check (`OLLAMA_UP=false`).

### Unverified / deferred items & blockers
- **Live desktop GUI launch & visual QA** deferred until user returns (run `pnpm desktop` from `project/` and follow `docs/QA_CHECKLIST.md`).
- **Live Ollama `qwen3.5:4b` inference**: blocked during away build because Ollama server was not running at `http://127.0.0.1:11434` (verified via mocked NDJSON streaming tests; workflow demo also works end-to-end with clearly labeled `[SIMULATED]` fallback while offline).
- **Live OpenCode free models**: intentionally not retried (previous quota exhaustion / timeout).
- **Gemini Flash & Groq GPT-OSS 120B draft adapters**: configuration contracts only (`not_configured`); no API keys read and no live cloud calls made.
- **Claude Desktop Free MCP**: kept separate from optional Claude Code CLI as a deferred experiment.
- **Workflow `reset` & packaged installer bundling**: deferred to post-demo hardening; UI provides **Reset controls** and **Reconcile pending action**.

**Resume point:** Ready for live desktop QA (`pnpm desktop`) and mentoring iteration using `docs/QA_CHECKLIST.md`.

---

## RELAY-CORE-PASS — Core Runtime, Adapters, Assisted Connectors & Live Ollama Verification (2026-12-21)

### Completed work
1. **Task 1 — Local Ollama (`qwen3.5:4b`) verified live on loopback only**:
   - Started installed Ollama (`C:\Users\ryan1\AppData\Local\Programs\Ollama\ollama.exe serve`) with `OLLAMA_HOST=127.0.0.1:11434` (loopback only, zero downloads).
   - Verified `qwen3.5:4b` (`3.1 GB`) through Relay's real built worker (`apps/orchestrator/dist/worker.js`):
     - `providers.probe`: `ready`, `models: ["qwen3.5:4b"]`.
     - Turn 1 (synthetic shipping fixture): `completed` in `22329 ms` (`29` streamed deltas, `69/611` tok); Qwen identified the missing `discountCents` rule and asked for the approved rule.
     - Turn 2 (same-session follow-up): `completed` in `45602 ms` (`30` streamed deltas, `55/2168` tok); returned valid `totalCents - discountCents >= 5000`.
     - Deterministic zero-`eval` verifier on Turn 2: `passed: true` (`5/5` integer-cents cases). Approval gate blocked `deploy to production` (`human_approval_required`).
     - Live timeout test (`timeoutMs: 1000`): `timeout` (`errorCode: "timeout"`, `1006 ms`).
     - Live cancellation test (`prompt.cancel` mid-stream): `cancelled: true`, run resolved `cancelled` (`804 ms`).
   - **Bug found & fixed**: `worker.ts` previously skipped SQLite persistence for Ollama chat unless `options.store` or `options.dbPath` was passed directly (`RESTART_MESSAGES_COUNT: 0`). Fixed to always use `getStore()` (which honors `RELAY_DB_PATH` / default `%LOCALAPPDATA%\Relay\relay.sqlite`). Re-verified after worker restart: `RESTART_MESSAGES_COUNT: 2`.
2. **Tasks 2–3 — Real Gemini Flash & Groq `openai/gpt-oss-120b` draft adapters + backend-only scoped `.env` loader**:
   - Added `apps/orchestrator/envLoader.ts`: allowlists only `GEMINI_API_KEY` and `GROQ_API_KEY`, loads only the single requested key for backend HTTP requests (never exposed to frontend, logs, child processes, or unrelated keys). `getScopedKeyStatus` returns boolean presence + source only (never value, length, or prefix).
   - Upgraded `apps/orchestrator/workflowDraft.ts`: replaced cloud stubs with official REST adapters:
     - Gemini Flash (`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`, `x-goog-api-key` header)
     - Groq (`https://api.groq.com/openai/v1/chat/completions`, `openai/gpt-oss-120b`, `Authorization: Bearer`)
     - Bounded `AbortController` timeouts, strict Zod/safety validation (rejects OpenRouter, unknown tools, unbounded cycles), and secret redaction on all errors/previews.
   - `project/.env` was **never opened, read, displayed, or copied** into chat, logs, frontend, git, child envs, or tests.
   - **Live Gemini/Groq calls intentionally left pending**: zero-cost/free-tier billing cannot be confirmed without inspecting account billing settings, so no live cloud calls were made. All adapter logic was verified offline with mocked `fetch`.
   - Fixed `stages.test.ts` to always pass `loaderOptions: { env: {}, allowDotEnv: false }` and a throwing mock `fetchFn` so offline tests never read `project/.env` or touch the network.
3. **Task 4 — Live opt-in failover to Ollama + duplicate prevention**:
   - Verified `workflow.run` (`simulatedOutage: "quota_exhausted"`, `userApprovedFailover: true`, `useLiveOllama: true`, `backupModel: "qwen3.5:4b"`): `status: "completed"`, `usedProvider: "ollama"`, `verification.passed: true` (`5/5` integer-cents cases, zero eval).
   - Re-ran the same workflow after **full worker restart** with `requestedAction: "deploy to production"`: `skippedDuplicateReview: true`, `status: "blocked_approval_gate"`.
4. **Tasks 5–7 — Assisted handoff connectors & shared-context multi-agent workflow**:
   - Added `apps/orchestrator/connectors.ts` separating `automated_local` (`ollama-local`), `automated_cli_gated` (`opencode-free`), and `manual_assisted` (`claude-desktop-free` with read-only MCP preview NOT registered globally, `claude-code-cli`, `antigravity-ide` distinct from `agy CLI`, and `codex-cli`).
   - Added `connectors.list`, `connectors.exportHandoff`, and `connectors.ingestResponse` to `worker.ts` and `worker.rs`'s allowlist.
   - Added **Assisted Handoff** tab in `apps/desktop/src/App.tsx` (Copy Brief Markdown, MCP preview, Paste Reply & deterministic verification into SQLite).
   - Live worker verified: `HANDOFF_MODE: manual_assisted`, `MCP_REGISTERED_GLOBALLY: false`, `MANUAL_INGEST: manual_assisted PASSED: true`.
5. **Tasks 8–10 — Recovery, NL validation, UI polish & regressions**:
   - Added `apps/orchestrator/corePass.test.ts` (6 focused tests: scoped `.env` loader, Gemini/Groq mocked REST + redaction, connector separation, assisted handoff + deploy block + paste verification, SQLite Ollama persistence across worker restarts).
   - Preserved `apps/desktop/main.tsx`, `apps/desktop/vite.config.ts`, `worker.ts` `path.toNamespacedPath(...)` fix, and root `README.md`.

### Verification evidence (post-fix)
- **`pnpm build`** (from `project/`): passed (`2/2` packages in `935 ms`).
- **`pnpm test`** (from `project/`): passed (`6/6` test files, `37/37` unique tests in `1.67s`: `discovery.test.ts` 6, `stages.test.ts` 7, `corePass.test.ts` 6, `worker.test.ts` 3, `opencode.test.ts` 12, `routing.test.ts` 3).
- **`cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`2.45s`, no warnings).
- **`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`**: passed (`5 passed; 0 failed` in `0.53s`).
- **Live local Ollama smoke (`smoke-ollama.mjs` & `smoke-core-pass.mjs`, disposable temp SQLite DB)**:
  - `OLLAMA_TURN1: completed` (`46622 ms`), `LIVE_FAILOVER: completed` (`PROVIDER: ollama`, `VERIFIED: true`, `5/5` fixtures).
  - `RESTART_MESSAGES_COUNT: 2`, `RERUN_SKIPPED_DUP: true`, `RERUN_STATUS: blocked_approval_gate`.
  - `DRAFT_TEMPLATE: ready`, `OPENROUTER_REJECTED: true`.

### Implemented vs unverified / remaining manual checks
- **Verified live**: Local Ollama loopback (`qwen3.5:4b`) streaming, follow-up, timeout, cancel, SQLite restart persistence, live opt-in failover, duplicate-review skip, deploy approval gate, manual assisted handoff export/ingest + MCP preview, and NL template/OpenRouter validation.
- **Verified offline only**: Gemini Flash & Groq `openai/gpt-oss-120b` REST adapters (confirm free-tier/zero-cost billing before invoking live from the **Draft Graph** tab); OpenCode live free models (still deferred due to prior quota exhaustion).
- **Manual check pending**: Launch `pnpm desktop` from `project/` and run through `docs/QA_CHECKLIST.md` visually (including the new **Assisted Handoff** tab and **Draft Graph** key-presence badges).
- **Note**: Background loopback Ollama daemon (`127.0.0.1:11434`) was left running so `pnpm desktop` connects immediately without cold-start delay.

---

## RELAY-FULL-QA (2026-12-21)

Full feature-by-feature QA matrix recorded in [QA_RESULTS.md](QA_RESULTS.md).

- **Builds & tests (post-fix)**:
  - `pnpm build`: passed (`2/2` packages).
  - `pnpm test`: passed (`6/6` test files, `38/38` unique tests).
  - `cargo check --locked --features tauri/custom-protocol`: passed (`2.14s`, 0 warnings).
  - `cargo test --locked --features tauri/custom-protocol`: passed (`5/5` in `0.52s`).
- **3 real defects found & fixed** (with regression tests in `corePass.test.ts`):
  1. `failover.ts`: edited workflow graph labels, `maxRetries`, and `maxCorrectionLoops` are now honored at runtime (previously hardcoded).
  2. `failover.ts`: failover & correction `generateFix` calls are now wrapped in `try/catch` with redacted error capture and clean `status: "failed"` checkpoints.
  3. `connectors.ts`: `ingestAssistedResponse` now ensures the parent `workflows` row exists in SQLite before inserting into `action_ledger`, preventing a fresh-DB foreign-key error.
  - Plus minor `App.tsx` cleanup (removed dead `running && false` condition, added **Cloud billing notice** on **Draft Graph** tab) and updated stale expectations in `QA_CHECKLIST.md`.
- **Live vs blocked**: Local Ollama `qwen3.5:4b` verified live (streaming, follow-up, verifier, timeout, cancel, failover, restart recovery, dedup, deploy gate; noted one intermittent `88s` zero-delta CPU thinking turn). Gemini Flash & Groq `openai/gpt-oss-120b` passed offline mocks only (**live blocked** pending user free-tier billing confirmation). OpenCode free tier remains blocked on prior quota/timeout exhaustion. Native `pnpm desktop` visual launch/QA pending user walkthrough.

---

## Live Cloud Draft & OpenCode Model Checks (2026-12-21, after free-tier confirmation)

- **Groq (`openai/gpt-oss-120b`) via Relay worker `draft.generate`**: **PASS (LIVE)** in `1486 ms` (`2046 ms` first call) — `status: "ready"`, `5` nodes, `4` edges, Zod validated.
- **Gemini Flash via Relay worker `draft.generate`**:
  - Initial `gemini-2.5-flash` call returned HTTP `404` (`no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite`).
  - Updated `workflowDraft.ts` and `App.tsx` to **`gemini-3.5-flash-lite`**.
  - Re-tested live via built worker: **PASS (LIVE)** in `2821 ms` — `status: "ready"`, `5` nodes, `6` edges, Zod validated.
- **OpenCode free-model checks** (`opencode/big-pickle`, `mimo-v2.6-flash-free`, `flint-v1.1-free`, `hy4-flash-free` — 25s cap each in isolated temp dirs): all 4 timed out silently (`stdoutLen=0`, `stderr=0`). A `--print-logs` trace on `opencode/big-pickle` confirmed OpenCode v1.19.6 boots and selects `llm.runtime=ai-sdk llm.provider=opencode llm.model=big-pickle`, then hangs waiting on OpenCode's remote inference stream. Left the `-free` allowlist strict and unchanged; keep local Ollama `qwen3.5:4b` (plus live Groq/Gemini draft adapters) as the verified working demo routes.

---

## OpenCode Upgrade to v2.6.6 (2026-12-21)

- Upgraded global OpenCode CLI from `1.19.6` → **`opencode v2.6.6`** (`opencode upgrade --major -m npm`; `1.19.6` was already latest 1.x).
- Updated `apps/orchestrator/opencode.ts` for V2 compatibility while preserving V1 test paths:
  - Added `@opencode\cli\bin\opencode.exe` fallback alongside `opencode-ai\bin\opencode.exe`.
  - Detected V2 (`isOpenCodeV2`) to run `opencode models` (plain lines, V2 removed `--verbose` and `[provider]`) and `opencode run --standalone --archived --format json --agent relay-text --model <id> [--session <id>] -- <prompt>` (V2 removed `--pure`/`--dir`, uses `cwd`).
  - Surfaced V2 `error.type` and `retryAfterMs` cleanly in `parseOpenCodeJsonLine`.
- Live verification through `apps/orchestrator/dist/worker.js`:
  - `providers.probe`: `ready`, `opencode v2.6.6`, direct `@opencode\cli\bin\opencode.exe`, `9` free models, `1` excluded (`opencode/big-pickle`).
  - `prompt.run` on `opencode/deepseek-v4.1-flash-free`: returned cleanly in **`4572 ms`** with `[provider.free-limit] Free usage limit reached. ... (retry after ~71 min)` instead of hanging silently like V1!
- `opencode.test.ts`: passed (`12/12`).

---

## Employee Team System, Dynamic IDE Detection & Calm UI Redesign (2026-12-21)

### Design & skill grounding
- Searched Agent Marketplace and web; applied principles from **`anthropics/skills` → `frontend-design`** (180k–200k+ stars): cohesive calm neutral palette, single mint-emerald accent reserved for primary actions/verified states, generous whitespace, hairline dividers instead of nested box soup, clear typographic hierarchy, and progressive disclosure.

### What was built & fixed
1. **Employee Team Orchestrator** (`apps/orchestrator/teamEngine.ts`):
   - Real unattended **Manager (Brain) → Builder → Reviewer → Tester (zero-`eval` verifier)** loop with per-role primary + ordered fallback chains (`groq`, `gemini`, `ollama`, and opt-in `custom-openai` HTTPS/loopback hook for future **Kaggle T4×2 / Colab / LM Studio** — OpenRouter explicitly disallowed).
   - Automatic failover on quota/timeout/errors (plus visibly labeled `[SIMULATED]` outage selector per role), bounded correction rounds (`maxRounds: 1..3`), approval gates blocking `deploy`/`git push`/destructive commands, full SQLite checkpoint/ledger/evidence persistence, live `team_event` streaming, and `team.cancel`.
2. **Dynamic IDE Detection** (`apps/orchestrator/ideDetector.ts`):
   - Read-only detection of running processes and standard install paths for `Antigravity IDE`, `VS Code`, `Cursor`, `Windsurf`, `Zed`, and `JetBrains IDE` (distinguishes `running` vs `installed` vs `not found`).
3. **Speed & correctness fixes**:
   - `apps/orchestrator/store.ts`: ordered `listEvidence` by `rowid DESC` and updated `inspectRecovery` so the latest non-stale evidence supersedes an earlier pass (fixes the `49/50` failure → **`53/53` green**).
   - `apps/orchestrator/ollama.ts`: added `keep_alive: "10m"` alongside `think: false` for `qwen3.5:4b` (warm Builder call dropped from **`56.6s` → `2.0s–2.7s`, ~21–28× faster!**).
   - `apps/orchestrator/verifier.ts`: strips harmless `//` and `/* ... */` comments inside candidate function bodies before safe zero-`eval` parsing.
   - `apps/orchestrator/worker.ts`, `apps/desktop/src-tauri/src/{worker.rs,lib.rs}`: wired `ide.detect`, `team.{configDefault,run,cancel,history}`, and live `relay://team-event` forwarding.
4. **Calm 3-screen UI redesign** (`apps/desktop/src/{App.tsx,styles.css,types.ts}`):
   - Replaced the cluttered 6-tab developer layout with **Team** (01 IDE & Workspace → 02 Assign Team → 03 Optional Remote Brain), **Run** (Mission Control with live 4-role strip, editorial handoff feed, optional React Flow graph toggle, verification table), and **History** (SQLite runs).
   - Tucked runtime status, CLI discovery, OpenCode note, manual **Assisted Handoff** (Claude Desktop Free / Antigravity IDE / Codex), and event log cleanly inside a slide-over **Diagnostics** drawer.
   - Preserved `apps/desktop/main.tsx`, `apps/desktop/vite.config.ts`, `worker.ts` `path.toNamespacedPath(...)` fix, and root `README.md` untouched.

### Live & automated verification
- **Live 3-agent team smoke test** (`apps/orchestrator/dist/worker.js`, disposable temp SQLite DB):
  - `ide.detect`: `running: ["Antigravity IDE"]`, `installed: ["Antigravity IDE", "VS Code"]`.
  - `team.run`: **`TEAM_STATUS: completed` in `5286 ms`** (`1` round, `0` failovers, `5/5` deterministic fixtures passed, zero eval):
    - `manager`: `groq/openai/gpt-oss-120b` (`1432 ms`)
    - `builder`: `ollama/qwen3.5:4b` (`2036 ms`, `think: false` + `keep_alive: "10m"`)
    - `reviewer`: `gemini/gemini-3.5-flash-lite` (`1725 ms`, `approved`)
    - `tester`: `relay-verifier/deterministic-zero-eval` (`13 ms`, `approved`)
- **Automated offline suites**:
  - `team.test.ts` (new): 3/3 passed (IDE detection, full 2-round correction + simulated Manager failover Groq → Gemini, deploy gate + OpenRouter rejection).
  - `pnpm build` (from `project/`): passed (`2/2` packages in `2.294s`).
  - `pnpm test` (from `project/`): passed (`7/7` test files, `53/53` unique tests in `1.82s`).
  - `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`: passed (`Finished dev profile in 3.92s`, `0` warnings).
  - `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`: passed (`6/6` passed in `0.98s`, including `restores_paused_review_across_native_worker_restart`).
- **OpenCode v2.6.6 `429` root cause note**:
  - Direct `opencode run --archived --format json --model opencode/big-pickle` (`3.1s`) and `opencode/deepseek-v4.1-flash-free` (`2.1s`, default service and `--standalone`) succeed with `cost: 0`. Passing Relay's `OPENCODE_CONFIG_CONTENT` / `opencode.json` deny-all override causes OpenCode's free gateway to return HTTP `429 provider.free-limit` (*"Free models work in OpenCode"*). Relay stays on **Option A** (strict deny-all guard intact) unless the user explicitly approves switching to Option B.
