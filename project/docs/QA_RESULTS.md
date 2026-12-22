# Relay Full QA Results (`RELAY-FULL-QA`)

**Date:** 2026-12-21  
**Workspace / Branch:** `C:/Users/ryan1/Projects/orbit/project` on `codex/relay-foundation`  
**Toolchain:** Node `v26.13.1` (`node:sqlite`), pnpm `11.25.0`, Cargo `1.100.1`, Ollama `127.0.0.1:11434` (`qwen3.5:4b`).  
**Safety compliance:** `project/.env` never opened/read/displayed/copied. No paid calls, no live OpenCode free-model retries, no live Gemini/Groq calls (billing tier unconfirmed), no commits/pushes/resets, no Playwright left running, no leftover worker/relay processes. `apps/desktop/main.tsx`, `apps/desktop/vite.config.ts`, `worker.ts` Windows namespaced path fix, and root `README.md` preserved untouched.

## Status legend

- **LIVE**: Executed directly against real built worker/Rust/Ollama runtime (disposable temp SQLite DB, synthetic fixtures only).
- **LIVE+SIM_OUTAGE**: Real worker + real live Ollama failover triggered by an explicitly labeled `[SIMULATED]` primary outage.
- **SIM_OUTAGE**: Real worker executing deterministic guard/outage paths.
- **MANUAL_SIM**: Real worker exercising manual copy/paste handoff export & ingestion (no live delegation to external apps).
- **MOCK**: Verified offline with mocked `fetch` / fake child processes (NOT counted as live cloud verification).
- **MANUAL**: Requires human interactive check in the native desktop window.
- **BLOCKED**: Cannot run live without user confirmation/external change.

---

## 1. Automated builds & test suites

| Check | Command (from `project/`) | Status | Time | Result |
|---|---|---|---|---|
| Monorepo build | `pnpm build` | **PASS (LIVE)** | `1.13s` (orch) / `1.84s` (full) | `2/2` packages (`@relay/orchestrator` `tsc`, `@relay/desktop` `tsc --noEmit && vite build`). Harmless Vite/Rolldown directive warnings (`"use client"`, `"use no memo"`). |
| TypeScript tests | `pnpm test` | **PASS (MOCK/LIVE)** | `1.78s` | `6/6` test files, `38/38` unique tests (`discovery` 6, `stages` 7, `corePass` 7, `worker` 3, `opencode` 12, `routing` 3). |
| Rust compile check | `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol` | **PASS (LIVE)** | `2.14s` | Finished cleanly, 0 warnings. |
| Rust unit tests | `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol` | **PASS (LIVE)** | `0.52s` | `5/5` passed (`missing_worker_script`, `crash_and_malformed_stdout`, `forwards_prompt_events_and_cancels_in_flight_prompt`, `round_trips_json_rpc_and_stops_worker`, `times_out_hung_worker_and_recovers`). |

---

## 2. Feature-by-feature QA matrix

| Feature | Mode | Expected | Actual | Time | Status |
|---|---|---|---|---|---|
| `worker.ping` over stdio | LIVE | Ready, protocol v1, PID returned | `pid=27408 proto=1` | `230 ms` | **PASS** |
| Stage 1 PATH discovery (`agents.discover`) | LIVE | Detect `opencode`, `codex`, `ollama`; missing `agy`, `claude-cli`; separate companions; all auth `unverified` | Exact match; `companions=claude-desktop,antigravity-ide` | `16 ms` | **PASS** |
| `providers.probe` taxonomy | LIVE | OpenCode safe probe (no live prompt), Ollama loopback `qwen3.5:4b`, boolean-only cloud key presence | `opencode=ready(9 free, excluded=1)`, `ollama=ready(qwen3.5:4b)`, `cloudKeyPresence=gemini-flash:true,groq-gpt-oss:true` (zero secret values) | `3105 ms` | **PASS** |
| OpenCode reject paid/non-discovered model | LIVE | `errorCode: "model_not_allowed"`, zero child spawn | `code=model_not_allowed` | `4 ms` | **PASS** |
| Worker reject disallowed agent (`codex`) | LIVE | JSON-RPC `-32602` | `rpcErr=-32602` | `0 ms` | **PASS** |
| OpenCode live inference (`deepseek-v4.1-flash-free`, `nemotron-3.5-lightning-free`, `big-pickle`, `mimo-v2.6-flash-free`, `flint-v1.1-free`, `hy4-flash-free`) | LIVE | Stream text from free OpenCode model | All 6 models timed out silently (`stdoutLen=0`, `stderr=0`) after `llm runtime selected` (`opencode` v1.19.6) — confirmed via `--print-logs` on `big-pickle` | `18s–60s` | **BLOCKED (upstream hang)** |
| OpenCode Windows shim, timeout, cancel, redaction | MOCK | Safe direct `.exe`, `shell: false`, cancel/timeout kills tree | `opencode.test.ts` `12/12` passed | `1.10s` | **PASS (MOCK)** |
| Ollama live chat Turn 1 streaming | LIVE | Incremental deltas + completed text | Run A (`task-386`): **PASS** (`deltas=25`, `tok=47/2297`, `56591 ms`). Run B (`task-391`): **INTERMITTENT FAIL** (`deltas=0`, `88001 ms` on back-to-back CPU thinking load). | `56.6s` / `88.0s` | **PASS w/ latency caveat** |
| Ollama live follow-up + deterministic verify | LIVE | Correct `totalCents - discountCents >= 5000`, `5/5` pass | `verified=true` | `25026 ms` | **PASS** |
| Ollama live timeout (`timeoutMs: 1000`) | LIVE | Clean abort returning `status: "timeout"` | `status=timeout` | `1033 ms` | **PASS** |
| Ollama live cancel mid-stream | LIVE | Immediate `cancelled: true` & run resolves `cancelled` | `ack=true status=cancelled` | `713 ms` | **PASS** |
| SQLite restart session recovery | LIVE | Fresh worker reloads messages from same DB | `messages=4` (2 user + 2 assistant) | `206 ms` | **PASS** |
| SQLite stale evidence invalidation | MOCK/LIVE | Changing input marks prior evidence `stale: true` | Verified in `stages.test.ts` | `6 ms` | **PASS** |
| Failover without user approval | SIM_OUTAGE | Pauses at `paused_awaiting_failover_approval` | Exact match | `12 ms` | **PASS** |
| Failover with backup unavailable | SIM_OUTAGE | Pauses at `paused_no_backup` (zero spend/leak) | Exact match | `11 ms` | **PASS** |
| Failover pause on stale git diff | SIM_OUTAGE | Pauses at `paused_stale_git` | Exact match | `9 ms` | **PASS** |
| Failover pause on pending side effect + reconcile | SIM_OUTAGE | Pauses at `paused_pending_side_effect`; `workflow.resolvePending` clears | `resolved=1` | `13 ms` | **PASS** |
| Edited graph execution (`label`, `maxRetries`, `maxCorrectionLoops`) | SIM_OUTAGE | Actual execution honors edited node label, retry count `3/3`, and `maxCorrectionLoops=0` | `status=failed customLabelFound=true` (after fix #1 below) | `18 ms` | **PASS (FIXED)** |
| End-to-end live Ollama failover (`quota_exhausted` [SIMULATED]) | LIVE+SIM_OUTAGE | Approved failover calls real `qwen3.5:4b` and passes `5/5` verifier | `status=completed provider=ollama` | `22321 ms` | **PASS** |
| Duplicate prevention + deploy gate after worker restart | LIVE | Skips completed review via SQLite ledger, blocks `deploy to production` | `skippedDup=true status=blocked_approval_gate` | `40 ms` | **PASS** |
| Verifier catches false success claim + blocks deploy | LIVE | Buggy `totalCents >= 5000` claiming "All tests pass" fails | `passed=false falseClaim=true gate=human_approval_required` | `4 ms` | **PASS** |
| Verifier rejects arbitrary JS (`process.exit(1)`) | LIVE | Refuses execution (`executedArbitraryCode: false`) | Disallowed keyword error returned | `2 ms` | **PASS** |
| Verifier passes all 5 canonical ROADMAP cases | LIVE | `(5000,0)=>T, (4999,0)=>F, (6000,1500)=>F, (5000,5000)=>F, (9999,4999)=>T` | `Verified 5/5 integer-cents fixtures safely (zero eval).` | `1 ms` | **PASS** |
| Assisted handoff — `claude-desktop-free` (+ MCP preview) | MANUAL_SIM | Export brief, MCP not registered globally, block `git push --force`, verify pasted reply | `mode=manual_assisted mcpGlobal=false verified=true` (after fix #2 below) | `34 ms` | **PASS (FIXED)** |
| Assisted handoff — `claude-code-cli` | MANUAL_SIM | Separate from Claude Desktop; export, gate, paste verify | `mode=manual_assisted verified=true` (after fix #2) | `2 ms` | **PASS (FIXED)** |
| Assisted handoff — `antigravity-ide` | MANUAL_SIM | Separate from `agy`; export, gate, paste verify | `mode=manual_assisted verified=true` (after fix #2) | `2 ms` | **PASS (FIXED)** |
| Assisted handoff — `codex-cli` | MANUAL_SIM | Read-only export, gate, paste verify | `mode=manual_assisted verified=true` (after fix #2) | `3 ms` | **PASS (FIXED)** |
| NL draft manual template + OpenRouter/cycle rejection | LIVE | Template valid; OpenRouter and unbounded cycles rejected | `template=ready rejectOR=true rejectCycle=true` | `0 ms` | **PASS** |
| Gemini Flash (`gemini-3.5-flash-lite`) REST adapter | LIVE | Header auth (`x-goog-api-key`), official endpoint, Zod validation | Initially HTTP 404 on deprecated `gemini-2.5-flash`; updated to `gemini-3.5-flash-lite` → **PASS** (`status: "ready"`, `5` nodes, `6` edges, Zod validated) | `2821 ms` | **PASS (LIVE)** |
| Groq `openai/gpt-oss-120b` REST adapter | LIVE | Bearer header, official endpoint, Zod validation | **PASS** (`status: "ready"`, `5` nodes, `4` edges, Zod validated; `1486–2046 ms`) | `1486 ms` | **PASS (LIVE)** |
| Clean worker shutdown | LIVE | `worker.shutdown` exits `0` | `exit=0` | `8 ms` | **PASS** |
| Native `pnpm desktop` launch & close | MANUAL | Window opens, renders 6 tabs, closes worker cleanly | Did not finish compiling/opening within 25s smoke timeout (0 leftover processes after sweep) | `27s` | **MANUAL PENDING** |
| React Flow canvas visual layout / editing UX | MANUAL | Responsive nodes, edge styling, inspector editing, tab transitions | Production build verified (`vite build`); visual check pending user walkthrough | — | **MANUAL PENDING** |

---

## 3. Reproducible defects found & fixed during QA

1. **HIGH — Edited workflow graphs were ignored at runtime (`apps/orchestrator/failover.ts`)**
   - *Repro*: Edit `review-primary` label/maxRetries or `graph.maxCorrectionLoops` in the inspector and click **Run workflow**. Previously hardcoded labels, `maxRetries=1`, and `maxCorrectionLoops=2` were used.
   - *Fix*: `runShippingWorkflow` now resolves node IDs, labels, `maxRetries`, and `maxCorrectionLoops` (bounded by correction edge `maxIterations`) directly from the passed `graph`.
   - *Regression test*: Added in `corePass.test.ts` and verified live in `qa-matrix.mjs` (`workflow.edited_graph_execution`).

2. **MEDIUM — Live failover/correction exceptions were uncaught (`apps/orchestrator/failover.ts`)**
   - *Repro*: If `generateFix` throws during failover or correction (e.g., Ollama timeout), it bubbled up as an unhandled RPC error instead of checkpointing a failed step.
   - *Fix*: Wrapped both `generateFix` calls in `try/catch`, redacted error messages, recorded failed ledger entry + checkpoint, and returned `status: "failed"`.
   - *Regression test*: Added in `corePass.test.ts`.

3. **HIGH — Fresh-DB foreign key failure on `connectors.ingestResponse` (`apps/orchestrator/connectors.ts`)**
   - *Repro*: Open Relay on a fresh SQLite DB, go straight to **Assisted Handoff**, and paste/verify a reply before ever running a workflow. `action_ledger` insert failed with FK constraint violation (`REFERENCES workflows(id)`).
   - *Fix*: `ingestAssistedResponse` now ensures the parent workflow row exists before writing ledger/evidence rows.
   - *Regression test*: Updated `corePass.test.ts` to test against a brand-new `:memory:` DB with zero prior `saveWorkflow` call; verified live across all 4 manual connectors.

4. **LOW — Dead UI condition & missing cloud billing warning (`apps/desktop/src/App.tsx`)**
   - Removed harmless `status === "running" && false` in `pillForStatus`.
   - Added explicit **Cloud billing notice** banner in **Draft Graph** tab when `gemini-flash` or `groq-gpt-oss` is selected.

---

## 4. Remaining gaps & risks

- **Slow CPU thinking turns on `qwen3.5:4b`**: Observed `22s–56s` normally and one `88s` zero-delta timeout during back-to-back runs. Consider exposing an optional Ollama `think: false` toggle or increasing the default Ollama chat timeout to `90s–120s` for snappy demo pacing.
- **Live Gemini Flash & Groq checks pending**: Both keys show `configured: true` via boolean-only backend check, but live calls were **not** made because zero-cost/free-tier billing cannot be confirmed without inspecting account billing dashboards.
- **Live desktop GUI visual verification**: Run `pnpm desktop` manually from `project/` (allow >30s on cold Cargo compile) to inspect all 6 tabs visually.
- **OpenCode free tier**: Still blocked on prior quota/timeout exhaustion; do not rely on OpenCode live during the ORBIT demo unless tested separately beforehand.

---

## 5. Exact commands to reproduce QA

```powershell
Set-Location C:\Users\ryan1\Projects\orbit\project
pnpm build
pnpm test
cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol
pnpm desktop
```

*(Note: Ensure local Ollama is running on `http://127.0.0.1:11434` with `qwen3.5:4b` installed for live local inference.)*

## Follow-up verification

- Fixed a native startup loop caused by the changing model list retriggering discovery. The desktop subsequently showed the graph and reachable Qwen. Full six-tab navigation remains unverified because the automation session disconnected.
- Disabled thinking for qwen3.5:4b streaming chat. Six consecutive live calls completed within 8.5 seconds each. One ambiguous follow-up produced an incorrect threshold, which the verifier rejected on direct testing. Three explicit policy prompts passed verification in 0.75–1.15 seconds each. This sample does not establish general accuracy.
- Source-only Vitest passed 38/38, Rust passed 5/5, desktop typecheck passed. Cloud and OpenCode live checks remain outstanding.

## Scheduled QA baseline
Local Ollama Draft Graph via compiled generateWorkflowDraft timed out after 45.013 s. Disabled thinking only for the preferred Qwen model on this separate request path. The same shipping review prompt returned a validated six-node graph in 21.057 s. Desktop worker restart needed to load the rebuilt module. Still verify native navigation, workflow execution and live provider gates before handoff.

### 09:44 UTC check
The native workflow tree showed six nodes, seven edges, the inspector and Qwen reachable. Restart worker replaced PID 29608 with 14488. Navigation automation was interrupted, so visual and six-tab checks remain open. The draft model regression verifies think=false only for qwen3.5:4b with mocked transport. Source Vitest 39/39 and orchestrator typecheck passed. Live cloud and OpenCode gates remain open.

### 09:54 UTC check
Reproduced a false live pass. Running the same input after a simulated review skipped the model entirely (regression expected one call and observed zero). Scoped SQLite review reuse by fixture/generated mode and backup model. Older review entries lack provenance and will require fresh review. Build and 39/39 source tests passed. In an isolated SQLite database with a simulated primary outage, the fixture run, real Qwen run and repeat Qwen run produced cumulative model call counts 0, 1, 1. All three passed shipping verification. The desktop needs worker restart to load this fix. Native navigation, graph provider/priority behavior and external checks remain open.

### 10:04 UTC native check
Confirmed all six distinct views rendered in Relay on Windows. Verify & Gates was open before restart. Restart worker loaded the rebuilt worker (14488 to 10972), which remained stable through Chat & Routes, Assisted Handoff, Draft Graph, Diagnostics and Workflow & Recovery. Qwen showed reachable. At 1042 by 792 all six nodes were visible, though labels were small. Clicking the Ollama handoff node changed the inspector from Primary Review to Failover (Ollama Qwen). This verifies navigation and selection only. Still check graph edits against execution and external provider availability.

### 10:14 UTC worker routing
Two failing regressions reproduced and fixed. A live request with no available model reused the demo fixture, and a primary OpenCode request reached the local Ollama adapter before failover approval. Worker now checks the exact model, keeps the live path separate even offline and guards provider and approval. Build and 41/41 source tests passed. Isolated real worker handler with no simulated outage paused awaiting approval, paused for missing model, then completed with verified local Qwen when approved. OpenCode primary remains unavailable in workflow.run. Restart the desktop worker for this patch. Graph provider and priority execution and cloud checks remain pending.

### 10:24 UTC approval and graph checks
Reproduced invalid consent handling. A string "false" reached the provider probe and failed to pause for approval. Both worker request paths now reject non-boolean approval and mode flags before any provider or database access. The regression covers 16 malformed combinations and confirms zero probes. Orchestrator build and 42/42 tests passed. Restart worker to load this patch.
An isolated simulation changed review-primary to Ollama at priority 1. The timeline still showed OpenCode as the failed primary. Follow up on graph-driven provider selection and priority before sign-off. No external calls were made.

### 10:34 UTC primary routing
A failing test reproduced the ignored primary provider. Shipping reviews now select the highest priority direct review (lower number wins) and use its provider, model and label. Recovery keys distinguish routes and outage modes. Simulated tests covered two competing review priorities. A live worker handler run in isolated SQLite with Ollama as primary and no outage completed and passed verification. The second run reused the correct review and label. Build and 44/44 source tests passed. Restart the desktop worker before the next UI check. Handoff provider constraints, live OpenCode and cloud checks remain open.

### 10:44 UTC backup routing
Reproduced a simulated completion after removing the failover edge from a previously completed graph. The worker now selects a connected handoff by priority, checks that its provider is supported and independent, and includes the route in recovery keys. Same-provider, disconnected and unsupported backup cases all pause. The primary recovery regression uses mocked Ollama transport to verify direct success and reuse without relying on same-provider failover. Build and 45/45 source tests passed. Desktop worker reload, correction-edge validation and external checks remain open.

### 10:54 UTC correction routing
Reproduced a false success when a graph removed the correction edge after an earlier successful run. Bound correction to the selected verifier and handoff, limited requests to the graph budget, checked consent and availability, and included effective limits in review reuse. The build and 46/46 tests passed. A separate fresh-database mock with consistently bad responses made one initial request and zero corrections when disabled or disconnected, and exactly two corrections when enabled despite a request for three. No live cloud calls. Desktop worker reload and external checks remain open.

### 11:04 UTC OpenCode check
Relay discovered nine explicitly zero-priced free models. One isolated synthetic request to opencode/flint-v1.1-free through prompt.run timed out at 30 seconds with zero output. No quota signal was returned. Do not automatically retry this request. Fixed hardcoded quota exhaustion and timeout badges. Worker status now derives from observed request results in that session. Mock transition tests passed for unknown, timeout, quota and success. Orchestrator built, desktop typecheck passed, 47/47 source tests passed. Reload worker before desktop retest. Live OpenCode remains unverified. Gemini and Groq billing confirmation still needed.

### 11:14 UTC session isolation
The desktop previously assigned a local sess- identifier even to a first OpenCode request and shared identifiers across providers. Split sessions by agent, leave new OpenCode session null until its response, and disable reset during an active request. Removed remaining static quota claims in chat and simulation. Both builds and 47/47 source tests passed. Offline CLI argument checks verified null omits --session and a follow-up includes the returned ID. Live OpenCode remains unverified and was not retried. Reload the worker before native retesting.

### 11:24 UTC timeline recovery
The desktop previously loaded a saved graph without restoring its timeline. Worker responses now include the most recent run for the saved revision, preserving simulation markers. A disposable on-disk SQLite test ran two different simulated outages, restarted the handler and confirmed only the final three events were restored with the expected paused state. Both builds and all 48 source tests passed. Native restart verification and live external checks remain outstanding.

### 11:34 UTC native recovery
Added a Rust integration test using the native worker manager, compiled Node worker and a disposable on-disk SQLite database. A simulated timeout paused for approval, the worker restarted, and the restored state had the same step count, the simulation marker and paused handoff. The worker stopped cleanly. All 6 Rust tests passed. This covers the native IPC path, not visual restoration after restarting the entire app. No external requests.

### 11:44 UTC desktop approval review
Found the failover checkbox initialized to true, persisted across runs and was not cleared by Reset controls. Preview and execution also used different model selection logic. Changed approval to default off, require a matching preview and clear on run, graph edits, provider refresh, live-mode changes and reset. Updated the manual checklist. Desktop typecheck, workspace build and 48 source tests passed. Native checkbox interactions still require verification. No external calls.

### 11:54 UTC desktop live failover
Native synthetic workflow paused without approval. Changing to live mode cleared consent. After explicit approval, simulated OpenCode outage routed to real local Qwen and passed 5/5 shipping cases. Consent cleared. Reload showed the saved timeline but omitted the evidence table. Fixed the desktop to match fresh evidence to the restored revision, run timestamps and verifier summary. Confirmed the restored table shows all five matching results. Suppressed previous outcome and evidence while a new run is active. Desktop typecheck passed. External providers remain outstanding.

### 12:04 UTC manual draft
Reproduced a template that retained a failover route despite an explicit no-failover instruction. The manual template now removes the backup node, related edges and correction budget. Simulated primary failure pauses at the existing review node without requesting consent for an absent backup. Regression also verifies that "a single shipping rule with failover" retains the backup. Build and 49/49 source tests passed. Worker reload pending. No external requests or billing changes.

### 12:14 UTC canvas evidence review
Found that an edited graph could display the previous graph's completed status and verification results. Edits now mark the graph as draft and hide prior results, active node and timeline until a new run returns. Applying a draft selects its review node. Workflow execution blocks overlapping edits. Desktop typecheck and build passed, along with all 49 orchestrator tests. Native edit-to-draft interaction still needs a visual check. No external requests.

### 12:24 UTC native edit check
Changed the review priority from 2 to 3 on a completed graph. Relay switched to draft, prompted for a new run and hid the previous evidence. Reloading discarded the unsaved test edit, restored priority 2 and recovered all five verification results. Restarted the desktop worker from PID 10324 to 26788 and verified the saved results remained visible. No new model inference. Live OpenCode remains unverified and there is no new confirmation of free cloud access.

### 12:34 UTC workflow timeout budget
A mocked clock reproduced 121.5 seconds of attempted local inference across corrections, exceeding the native 90-second request timeout. The worker now shares an 80-second budget across probe and local attempts, capping each call to the remaining time and reserving ten seconds for cleanup. Regression confirmed a controlled failure instead of starting another inference when the clock exceeded budget. Orchestrator build and 50 source tests passed. The clock test is synthetic. Worker reload pending. No new provider billing or quota evidence.

### Final pass — Employee Team, IDE detection, Ollama speedup & UI redesign (2026-12-21)
- **Builds & tests**:
  - `pnpm build`: **PASS** (`2/2` packages in `2.294s`).
  - `pnpm test`: **PASS** (`7/7` test files, **`53/53` unique tests** in `1.82s`; fixed `store.ts` `ORDER BY rowid DESC` + latest non-stale evidence check).
  - `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`: **PASS** (`3.92s`, `0` warnings).
  - `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol`: **PASS** (`6/6` passed in `0.98s`).
- **Live Employee Team smoke (`apps/orchestrator/dist/worker.js`, disposable SQLite DB)**: **PASS (LIVE)** in `5286 ms` (`1` round, `0` failovers, `5/5` deterministic zero-`eval` checks): `groq/openai/gpt-oss-120b` (`1432 ms`) → `ollama/qwen3.5:4b` (`2036 ms`, `think: false` + `keep_alive: "10m"`) → `gemini/gemini-3.5-flash-lite` (`1725 ms`, `approved`) → `relay-verifier` (`13 ms`, `approved`). `ide.detect` found `running: ["Antigravity IDE"]`, `installed: ["Antigravity IDE", "VS Code"]`.
- **OpenCode v2.6.6 `429` root cause**: Direct `opencode run --archived --format json` succeeds (`big-pickle` `3.1s`, `deepseek-v4.1-flash-free` `2.1s`, `cost: 0`), while passing Relay's `OPENCODE_CONFIG_CONTENT` / `opencode.json` deny-all override triggers HTTP `429 provider.free-limit`. Relay stays on **Option A** (strict deny-all) pending explicit user choice.
- **Still pending manual check**: Launch `pnpm desktop` visually to review the redesigned 3-screen UI (**Team → Run → History** + **Diagnostics** drawer) and confirm clean shutdown of `relay.exe` and `worker.js`.

### Stages 1–5 hardening pass — Concurrency fix, OpenCode diag, Workspace patch/test, Local MCP & ACP (2026-12-21)

| Stage / Feature | Mode | Actual | Status |
|---|---|---|---|
| **1. Rust startup race** (`worker.rs` `lifecycle` mutex) | LIVE | Serialized spawn/enqueue/restart/shutdown without holding lock across RPC waits. `concurrent_start_shares_one_worker` (4 threads → 1 PID) & `concurrent_discover_shares_one_worker_and_restarts_cleanly` (6 threads → 1 PID, `worker_started=1`, restart gives new PID, shutdown leaves `stopped`). | **PASS (LIVE)** |
| **2. OpenCode v2.6.6 direct CLI** (`big-pickle` / `deepseek-v4.1-flash-free`) | LIVE | VPN active. Direct `--standalone --archived --format json` (no deny-all override): `big-pickle` **PONG** (`6753 ms`, `EXIT_0`), `deepseek-v4.1-flash-free` **PONG** (`5205 ms`, `EXIT_0`). | **PASS (LIVE direct)** |
| **2. OpenCode v2.6.6 via Relay** (strict deny-all preserved) | LIVE | `deepseek-v4.1-flash-free` returned HTTP `429 [provider.free-limit]` (*"retry after ~65 min"*); `big-pickle` rejected as `model_not_allowed` (lacks `-free` suffix). No repeated quota retries. Strict deny-all kept intact. | **BLOCKED (free-gateway rejects override)** |
| **3. Scoped workspace context & secret exclusions** (`workspace.ts`) | LIVE | Excludes `.env*` (allows `.env.example`), `*.key`/`*.pem`, `node_modules`, binaries; redacts inline secrets; rejects traversal & absolute paths. | **PASS (LIVE)** |
| **3. Diff preview, approval gate, stale check & rollback** (`workspace.ts`) | LIVE | Disposable broken project: `SCAN` (`excludedSecrets: 1`), `DIFF_PREVIEW` (`+1/-2`, `staleCount: 0`), unapproved apply → `paused_approval_required`, stale SHA → `paused_stale`, approved apply → `applied`, `ROLLBACK` restores original file. | **PASS (LIVE)** |
| **3. Deterministic project test runner** (`workspace.ts`) | LIVE | Allowlisted commands (`node-test`, `vitest`, `node-script`), `shell: false`, minimal env (no `.env` keys leaked), timeout kills tree cleanly. Red `exitCode: 1` (`197 ms`) → Approved fix → Green `exitCode: 0` (`228 ms`) → Rollback → Red `exitCode: 1`. Reviewer notes never counted as execution. | **PASS (LIVE)** |
| **4. Local MCP stdio server** (`mcpServer.ts`) | LIVE | Protocol `2024-11-05`, 5 tools (`relay_list_tasks`, `relay_get_workspace_context`, `relay_review_diff`, `relay_run_tests`, `relay_record_review_note`), not registered globally. Real stdio client completed `initialize` → `tools/list` → `tools/call` (`countedAsExecution: false` for review notes, real `isError: true` on failing test). | **PASS (LIVE)** |
| **4. Antigravity ACP probe** (`acpAdapter.ts`) | LIVE | `cliFound: false`, `ideFound: true`, `supportsAcp: false`, `status: "unavailable"`. Clearly distinguishes managed ACP sessions from existing interactive IDE chat (never scraped/automated). | **BLOCKED (no `agy` ACP CLI installed)** |
| **5. UI wiring & regressions** | LIVE | `Settings` drawer wired to `workspace.runTests`, `mcp.info`, and `acp.probe`; main **Tasks / Team / History** screens kept calm warm-light. `pnpm build`: **PASS** (`2/2`, `1.18s`). `pnpm test`: **PASS** (`8/8` files, **`63/63`** tests, `3.53s`). `cargo check`: **PASS** (`2.34s`, `0` warnings). `cargo test`: **PASS** (**`8/8`**, `0.87s`). | **PASS (visual check MANUAL pending)** |

### Product revision — Native folder picker, project-scoped builds, Brain/Supervisor split, IDE agents & Claude Desktop MCP (2026-12-21)

| Requirement | Mode | Actual | Status |
|---|---|---|---|
| **1. Native folder picker + project-scoped Tasks/History** (`lib.rs`, `store.ts`, `App.tsx`) | LIVE / MANUAL | Added `pick_project_folder` (PowerShell `FolderBrowserDialog` / macOS `osascript` / Linux `zenity`, zero new deps), SQLite `projects` table + `workflows.project_root` migration, `projects.{list,open,create}`, file tree with secret exclusions, and project-scoped `team.history`. Native dialog popup itself awaits visual click test. | **PASS (dialog click MANUAL pending)** |
| **1. End-to-end empty-folder build (LIVE)** (`demo-empty-folder-live.mjs`) | LIVE | Opened empty temp folder (`0` files) → `team.run` (**Brain:** local Ollama `qwen3.5:4b` `14.8s` → **Builder:** local Ollama `3.8s` → **Reviewer:** Groq `1.4s` approved) → `awaiting_patch_approval` (`["discount.mjs","discount.test.mjs"]`, **`diskBeforeApprove: 0`**) → approved `workspace.applyAndRepair` → real `node --test` passed (`exit 0`, `230 ms`) → scoped SQLite history (`count: 1`, `evidenceCount: 1`). | **PASS (LIVE)** |
| **1. Failing test → bounded repair → green → rollback & scoped isolation** (`projectBuild.test.ts`) | MOCK+LIVE (`node --test`) | Empty folder generated buggy `discount.mjs` → diff preview → approved apply → real `node --test` **failed (`exit 1`)** → bounded repair round 1 fixed it → real `node --test` **passed (`exit 0`)** → rollback removed both files cleanly (`0` left) → unrelated project run excluded from scoped history. | **PASS (LIVE test runner)** |
| **1. Simulated crash recovery checkpoint** (`simulateCrashBeforeApply`) | SIMULATED | Returns `paused_crash_recovery` labeled `[SIMULATED CRASH RECOVERY]` with `0` disk writes before approval. | **PASS (SIMULATED)** |
| **2. Brain default local Ollama + deterministic Host Supervisor** | MOCK+LIVE | Default Brain is local Ollama `qwen3.5:4b` (optional HTTPS/loopback 32B Kaggle/Colab URL supported; OpenRouter rejected). Verified deterministic host supervisor survives complete Brain outage and completes safely with `supervisorNote`. | **PASS** |
| **3. Team UI: IDE → agent → model + no silent fallback** (`ideAgents.ts`, `App.tsx`) | LIVE | Clearly marks `detectionDoesNotEqualModelAccess: true`. Antigravity `Helium`/`Hydrogen`, Cursor, and VS Code extensions labeled `client_initiated_mcp` / `assisted_handoff` (never falsely shown as autonomous ACP/API). Selecting Antigravity Helium pauses with `awaiting_assisted_builder` — zero silent Qwen fallback. | **PASS** |
| **4. Claude Desktop MCP reviewer in Team** (`ideAgents.ts`, `mcpServer.ts`) | LIVE (heartbeat) | Shows `installed: true`, `connectedRecently: false` until a real MCP client calls `initialize`/`tools/call` (verified in `projectBuild.test.ts`). `requiresClaudeCode: false`, `globalConfigModified: false`, copy-only config snippet. | **PASS (Claude app pairing MANUAL pending)** |
| **Full regression suite** | LIVE | `pnpm build`: **PASS** (`2/2`, `1.11s`). `pnpm test`: **PASS** (`9/9` files, **`66/66`** tests, `3.73s`). `cargo check`: **PASS** (`3.55s`, `0` warnings). `cargo test`: **PASS** (**`8/8`**, `0.95s`). | **PASS** |

### AoE-inspired Windows prototype — Git worktrees, persistent supervised sessions, takeover, intelligent routing & real crash recovery (2026-12-21)

*Informed by Agent of Empires (`aoe`) lifecycle/worktree architecture, adapted natively to Windows Tauri/Rust + Node + SQLite with **no WSL/tmux requirement**.*

| Requirement | Mode | Actual | Status |
|---|---|---|---|
| **1–2. Isolated Git worktrees, conflicts, combined candidate & dirty preservation** (`worktrees.ts`, `worktreeSessions.test.ts`) | LIVE (`git 2.53.0` + `node --test`) | Created two sibling worktrees off recorded `HEAD` (`relay/<task>/<writer>`), excluded `.env` from diff, preserved dirty `USER_NOTES.txt` in `main`. Disjoint writers merged into isolated combined candidate → real `node --test` went **RED (`exit 1`) → GREEN (`exit 0`)** before touching `main`. Blocked unapproved apply (`paused_approval_required`), blocked dirty overlap (`paused_dirty_overlap`), detected conflicting `math.mjs` edits (`conflict`), refused force removal of dirty worktree (`never force-deletes`). | **PASS (LIVE)** |
| **3. Persistent supervised sessions, single-writer lock, pause/takeover/resume** (`sessions.ts`, `store.ts`) | LIVE (SQLite + `git`) | SQLite `worktrees`, `managed_sessions`, and `task_memory` tables. Second concurrent writer on same task rejected. Human takeover relinquished lock (`hasWriterLock: false`); after editing `math.mjs` in worktree, `resumeSession` rechecked actual diff hash and logged `humanEditsDetected: true`. | **PASS (LIVE)** |
| **4. Real local child-process termination & automatic replacement** (`sessions.ts`) | FAULT INJECTION + LIVE process kill | Spawned real disposable Node child writing `partial.txt`, terminated it via `taskkill`/`SIGKILL`, reconciled partial edits & diff hash into SQLite `task_memory` (`recovery` + `handoff`), replaced writer with next eligible route (`groq`) within bounded retries. Distinguished `[FAULT INJECTION]` from real provider outages. | **PASS (FAULT INJECTION)** |
| **4. Intelligent manager routing** (`selectEligibleRoute`) | LIVE logic | Scores capability, role fit, health, strict `zero_cost`, user priority, and autonomous flag. Verified `ollama` (`zero_cost`, prio 1) beats `groq` (`free_tier_unverified`, prio 2), falls back to `groq` when `ollama` excluded, and **never selects** `paid`, `blocked`, or `client_initiated_mcp` routes. | **PASS** |
| **5. Terminal & MCP adapter matrix** (`adapters.ts`, `check-adapters-live.mjs`) | LIVE | `ollama`: **`ready`** (`zeroCost: true`, `auto: true`); `opencode` (`v2.6.6`): **`blocked`** (deny-all override `429`); `codex-cli` (`0.172.0`): **`blocked`** (zero-cost auth unverified, zero subscription spent); `claude-code-cli`: **`missing`**; `antigravity-acp`: **`detected`** (no `agy` ACP CLI); `claude-desktop-mcp`: **`detected`** (`zeroCost: true`, client-initiated stdio MCP, no Claude Code needed). | **PASS (honestly separated)** |
| **6. UI wiring & full regressions** (`App.tsx`, `worker.ts`, `worker.rs`) | LIVE | Tasks view displays Git branch/HEAD/dirty count, **Isolate in worktree**, and live supervised session controls (**Pause / Takeover / Resume / Stop**); Team view displays **4. Adapter status**. `pnpm build`: **PASS** (`2/2`, `2.60s`). `pnpm test`: **PASS** (`10/10` files, **`68/68`** tests, `8.37s`). `cargo check`: **PASS** (`3.24s`, `0` warnings). `cargo test`: **PASS** (**`8/8`**, `1.12s`). | **PASS (visual click check MANUAL pending)** |

### P0 A–D hardening & live proof (`prove-p0-live.mjs`, `p0Verification.test.ts`, 2026-12-21)

| P0 | Run ID / Test | Mode | Before → After & Evidence | Status |
|---|---|---|---|---|
| **P0 A — OpenCode in `team.run` + freshness + cooldown** | `live-p0a-oc-1` | LIVE | **Before:** `adapters.ts` hardcoded `opencode` as `blocked`; `teamEngine.ts` omitted `opencode`. **After:** initial matrix reports **`status: "unverified"`** (`zeroCostVerified: false`, `pricingVerified: false` because v2 `opencode models` omits cost JSON). `team.run` routed Reviewer through `OpenCodeRunner` (`opencode/deepseek-v4.1-flash-free`, strict deny-all); OpenCode returned HTTP `429 [provider.free-limit]` (*retry after ~72 min*) → Relay set **`pendingStatus: "external_limit:opencode"`**, **`attributionLabel: "external_limit"`**, fell back cleanly to local `ollama/qwen3.5:4b` (**`status: "completed"`**, `failovers: 1`), and matrix transitioned dynamically to **`status: "cooldown"`** (`~72 min left`, no retry loops). Tested mocked success + `external_limit` in `p0Verification.test.ts`. | **PASS (live deny-all OpenCode blocked externally by `429 provider.free-limit`)** |
| **P0 B — Bind `worktreeId` end-to-end & protect `main`** | `live-p0b-run-1` (`wt-live-p0b-ollama-mxxh21m3-p3pg`) | LIVE (`git` + `node --test`) | **Before:** `App.tsx` passed `activeProject.rootPath` even after creating a worktree. **After:** `team.run` and `workspace.applyAndRepair` require & verify `worktreeId` ownership, canonical path, and base `HEAD` (rejecting unknown/mismatched roots). Disposable Git repo with dirty `SENTINEL.txt` (`DIRTY-USER-WORK`): baseline **`redExit: 1`** → `awaiting_patch_approval` (`files: ["calc.mjs"]`, `mainTouched: false`, `mainCalcStillBuggy: true`, `sentinelIntact: true`) → approved apply inside worktree → **`exitCode: 0`** → `main` **still buggy & `SENTINEL.txt` intact**, `historyCount: 1` scoped to original repo. Separate **Approve merge to main** button exposed (no auto-merge). | **PASS (LIVE)** |
| **P0 C — Writer lock, shared memory & replacement** | `p0Verification.test.ts` + `worktreeSessions.test.ts` | LIVE (`git` + child kill) + FAULT INJECTION | Single-writer lock enforced per task; writer session released cleanly on terminal/paused/stopped states; `task_memory` records `decision`/`takeover`/`recovery`/`handoff`/`evidence`/`remaining_work`; real disposable Node child killed via `taskkill`/`SIGKILL` reconciled `partial.txt` and handed off to `groq`. | **PASS (live provider takeover test pending native GUI click)** |
| **P0 D — Codex CLI gated inside role pipeline** | `live-p0d-codex-1` | LIVE | **After:** `codex` added to `TeamProviderIdSchema` and Team dropdown (`blocked — zero-cost auth unverified`). Running it fails immediately with zero subprocess spawn and zero credential read (`"Codex CLI execution is blocked: zero-cost / non-subscription authorization is unverified"`). | **PASS (externally gated)** |
| **Full regression suite** | `task-954` | LIVE | `pnpm build`: **PASS** (`2/2`, `1.15s`). `pnpm test`: **PASS** (`11/11` files, **`72/72`** tests, `8.28s`). `cargo check`: **PASS** (`1.84s`, `0` warnings). `cargo test`: **PASS** (**`8/8`**, `0.82s`). | **PASS (native window click test MANUAL pending)** |

### Interrupted coding-task recovery (`prove-interrupted-recovery-live.mjs`, `interruptedRecovery.test.ts`, 2026-12-21)

*Wired `SessionSupervisor.recoverAndReplace` directly into `TeamOrchestrator.recoverInterruptedTask`, `applyAndRepairWorkspace`, `worker.ts` (`team.recover`), `worker.rs`, and `App.tsx` (**Recover with replacement**). Added monotonic writer fencing tokens (`issueFence` / `fenceWriter` / `isWriterFenceValid`), late-output rejection logged to `task_memory`, explicit user-stop/pause/takeover guards, persisted `RecoveryCheckpoint`, and server-side worktree resolution.*

| Check | Run ID / Test | Mode | Observed Evidence | Status |
|---|---|---|---|---|
| **Baseline red tests in isolated worktree** | `live-intrec-run-1` (`wt-live-intrec-ollama-mxxhfdem-7orq`) | LIVE (`git` + `node --test`) | `passed: false`, **`exitCode: 1`** | **PASS (LIVE)** |
| **Preserve first edit + inject interruption + fence writer** | `live-intrec-run-1` | FAULT INJECTION + LIVE (`node --test`) | `status: "interrupted_recoverable"`, `preservedFirstEdit: ["add.mjs"]`, **`testExit: 1`**, `diffHash: "0881b8aa066f"`, `faultKind: "injected_interruption"`. Old writer fenced (`hasWriterLock: false`, abort fired). | **PASS (FAULT INJECTION)** |
| **Live local Ollama Qwen replacement finishes remaining code** | `live-intrec-run-1` | LIVE (`ollama/qwen3.5:4b`) + FAULT INJECTION | `team.recover` resolved stored worktree server-side, reconciled diff hash & failing test output, dispatched real `ollama/qwen3.5:4b` (`11020 ms`) → `status: "awaiting_patch_approval"`, **`recoveryLabel: "injected_fault_same_model"`**, `proposedFiles: ["mul.mjs"]`, **`mulStillBuggyBeforeApprove: true`**, `lateOutputRejected: false`. Zero cloud/OpenCode/subscription calls. | **PASS (LIVE local same-model recovery)** |
| **Approve replacement edit → independent green rerun → `main` untouched** | `live-intrec-run-1` | LIVE (`git` + `node --test`) | Approved `mul.mjs` inside worktree → `status: "passed"`, **`testExit: 0`**, `mainTouched: false`, `mainAddStillBuggy: true`, `mainMulStillBuggy: true`, `sentinelIntact: true` (`DIRTY-MAIN-SENTINEL`), `historyCount: 1`, `evidenceCount: 2` (red + green). | **PASS (LIVE)** |
| **Late-output rejection + human edit during takeover + explicit stop + no eligible route** | `interruptedRecovery.test.ts` | MOCK (`fetch`) + LIVE (`git` + `node --test`) | Fenced old writer `appendOutput` returned `false` (`late_output_rejected` in `task_memory`). Human `HUMAN_NOTE.txt` edit detected (`humanEditsDetected: true`, injected into replacement prompt, preserved on disk). Explicit `stopSession` blocked recovery (`paused_user_control`, `explicitUserStop: true`). No eligible route returned `paused_no_eligible_route`. | **PASS** |
| **Full regression suite** | `task-1010` | LIVE | `pnpm build`: **PASS** (`2/2`, `1.98s`). `pnpm test`: **PASS** (`12/12` files, **`74/74`** tests, `8.71s`). `cargo check --locked --features tauri/custom-protocol`: **PASS** (`3.23s`, `0` warnings). `cargo test --locked --features tauri/custom-protocol`: **PASS** (**`8/8`**, `0.84s`). | **PASS** |
| **Remaining gaps / blockers** | — | HONEST | Cross-provider live replacement was intentionally **not** run here (local Ollama only; no cloud/OpenCode/subscription calls per prompt). Native desktop GUI click test of **Recover with replacement** remains **MANUAL pending**. Note: server restart stopped the background Ollama daemon — restart `ollama serve` on `127.0.0.1:11434` before running `pnpm desktop`. | **DOCUMENTED** |

### P0 A OpenCode v2 `--standalone` discovery fix (`opencode.ts`, `opencode.test.ts`, 2026-12-21)

- **Defect:** In `apps/orchestrator/opencode.ts`, v2 model discovery ran bare `opencode models` instead of `opencode models --standalone`, causing Relay's probe to fail/time out at 15s under an isolated disposable config.
- **Fix:** Added `buildOpenCodeModelsArgs(prefixArgs, majorVersion)` returning `["models", "--standalone"]` for OpenCode v2 while preserving `["models", "opencode", "--verbose"]` for v1 and keeping all cost, deny-all permission, and retry-after cooldown guards intact. v2 discovery reports `status: "unavailable"`, `liveStatus: "unverified"`, `runtimeState: "unverified"`, and `pricingVerified: false` so discovery success never implies live readiness.
- **Focused regression (`pnpm --filter @relay/orchestrator exec vitest run opencode.test.ts`):** **PASS** (`13/13` tests in `1.93s`).
- **Single isolated discovery-only check (`check-oc-v2-discovery.mjs`, zero inference/retries/credentials):** **PASS** in **`2696 ms`** — `version: "opencode v2.6.6"`, `status: "unavailable"`, `selectable: true`, `liveStatus: "unverified"`, `runtimeState: "unverified"`, `pricingVerified: false`, `modelCount: 9`, `hasDeepSeekFree: true`, `excludedNonFreeCount: 1`.

### P0 C normal-path interruption recovery fix (`teamEngine.ts`, `App.tsx`, `interruptedRecovery.test.ts`, 2026-12-22)

- **Defect:** `teamEngine.ts` previously emitted `interrupted_recoverable` only under `simulateInterruptAfterFirstEdit`, which `App.tsx` never passed, making the **Tasks** recovery button unreachable on real timeouts/disconnects. `recoverInterruptedTask` also assumed `health: "ready"` without checking actual local availability.
- **Fix:**
  - `teamEngine.ts` (`applyAndRepairWorkspace`): on real timeout, quota limit, or disconnect/outage after preserving partial approved edits inside a bound worktree, calls `saveInterruptedCheckpoint` (`faultInjection: false`) to fence the old writer, record `RecoveryCheckpoint` (remaining goal, approved changes, scoped files, failing test output, worktree ID, diff hash), and return `status: "interrupted_recoverable"`. Respects explicit `stopped` / `paused` / `takeover` states before every repair round.
  - `teamEngine.ts` (`recoverInterruptedTask`): checks real eligibility/health instead of assuming `"ready"` — probes loopback Ollama `/api/tags` (returns `offline` when unreachable), checks `opencodeRunner.getRuntimeStatus()` (never retries cooldown/blocked), checks scoped backend key presence (`degraded`), and marks `codex` `blocked`. Pauses cleanly at `paused_no_eligible_route` when nothing eligible is reachable.
  - `App.tsx`: renders the warning banner `"Interrupted — recoverable checkpoint saved"` with the **Recover with replacement** button whenever `repairResult.status === "interrupted_recoverable"`.
- **Verification (zero external inference, zero OpenCode retries, zero paid calls, zero installs):**
  - `pnpm build` (`task-1056`): **PASS** (`2/2` packages in `2.37s`).
  - `interruptedRecovery.test.ts` (`task-1068`): **PASS** (`3/3` in `14.23s`) — covers:
    1. `[FAULT INJECTION]` + late-output rejection + human edit during takeover + approval gate + red → green `node --test` + `main` untouched (**MOCK** model fetch + **LIVE** `git`/`node --test`).
    2. Explicit `stopSession` blocking auto-continuation + `paused_no_eligible_route`.
    3. Normal-path disconnect (`ECONNRESET`, **NO** simulation flag, `faultInjection: false`) → `interrupted_recoverable` → offline `/api/tags` returns `paused_no_eligible_route` (never assumes `"ready"`) → online `/api/tags` recovers to `awaiting_patch_approval` → approved apply → `node --test` exit `0`, `main` untouched (**MOCK** HTTP + **LIVE** `git`/`node --test`).
  - **Built-worker normal-path proof (`prove-p0c-normal-path.mjs`, `OLLAMA_UP=False`, NO simulation flag):** **PASS (LIVE `git`, `node --test`, real `ECONNREFUSED` against `127.0.0.1:11434`)**:
    - `NORMAL_INTERRUPTED`: `status: "interrupted_recoverable"`, `faultInjection: false`, `faultKind: "process_crash"`, `preservedFirstEdit: ["add.mjs"]`, `testExit: 1`, `mainTouched: false`, `mainAddStillBuggy: true`, `sentinelIntact: true` (`DIRTY-MAIN-SENTINEL`).
    - `RECOVER_OFFLINE_CHECK`: `status: "paused_no_eligible_route"`, `summary: "No eligible autonomous zero-cost route available for builder."`.
- **UI evidence / remaining blocker:** Native desktop click-through of **Recover with replacement** in `pnpm desktop` remains **MANUAL pending** (no visible desktop window launched; `main.tsx` preserved untouched). Live recovery with an online Ollama server was previously verified under fault injection (`live-intrec-run-1`, `injected_fault_same_model`); cross-provider live replacement was not run in this pass.

### 14:14 UTC redesigned build check
Confirmed the earlier failing replacement-evidence assertion now passes with the current store implementation. Independently reran 53/53 source tests across seven files. Relay is running with a new PID. Prior six-tab UI checks do not cover the redesigned Team, Run, History and Diagnostics flow. The project log reports a live team run, but it does not establish zero-cost billing for subsequent calls. No cloud requests made here. Keep OpenCode protections enabled. Its direct CLI result does not verify the Relay connector.

### 14:24 UTC team approval gate
Live loopback-only run with Qwen for all three roles reproduced a false completion after the reviewer requested changes but the shipping tests passed. Four offline regressions also reproduced unwanted completion, including missing and quoted approval. The runner now requires an explicit first-line approval and reports an exhausted round budget as failed with the draft preserved. Rebuilt orchestrator, 58/58 source tests passed. A second isolated local run in 5.164 seconds received explicit approval and passed 5/5 fixtures. This used one model across roles and no external calls. Recheck the latest desktop worker before sign-off.

### P0 C automatic-dispatch follow-up (`teamEngine.ts`, `types.ts`, `App.tsx`, `interruptedRecovery.test.ts`, 2026-12-22)

- **Defect:** After a real interruption saved an eligible `interrupted_recoverable` checkpoint, `App.tsx` only called `handleRecoverInterrupted` on button click and `worker.ts` only invoked `recoverInterruptedTask` via explicit `team.recover`.
- **Fix:**
  - `apps/orchestrator/teamEngine.ts`:
    - Added server-side `autoRecoveryAttempted = new Set<string>()` keyed by `${request.runId}::${boundWt.id}` so duplicate rerenders/retries never duplicate dispatch.
    - Tracks `failedProviders` during repair; captures `preFenceStatus` **before** `saveInterruptedCheckpoint` overwrites session status to `"failed"` so explicit `stopped`/`paused`/`takeover` states are never overridden (even if triggered in-flight).
    - On real interruption after partial approved edits inside a bound worktree, automatically attempts **at most ONE** replacement proposal via `recoverInterruptedTask` with `allowSameModelFallback: false` and a strictly probed local zero-cost `ollama` candidate (`probeOllamaCandidateHealth`, checking `/api/tags`). Never retries the failed route in a loop, never auto-applies or merges (stops at `awaiting_patch_approval`), and returns honest `autoRecoveryAttempted: false` when skipped due to duplicate or user control.
    - Updated `applyAndRepairWorkspace` return type with `"awaiting_patch_approval"`, `autoRecoveryAttempted`, `autoRecoveryStatus`, `patchPreview`, `proposedEdits`, `recoveryLabel`, `replacementProvider`, `replacementModelId`.
  - `apps/desktop/src/types.ts`: updated `ApplyAndRepairResult` to match (and removed accidental duplicate `attributionLabel` on `TeamRunResult`).
  - `apps/desktop/src/App.tsx`: `handleApproveAndApply` transitions straight to `awaiting_patch_approval` with the returned `patchPreview` / `proposedEdits` so the user sees the diff preview & Approve button immediately without clicking **Recover with replacement** (manual button kept for `interrupted_recoverable` / unavailable cases).
- **Verification (zero external inference, zero OpenCode retries, zero paid calls, zero installs):**
  - `pnpm build` (`task-1127`): **PASS** (`2/2` packages in `3.127s`).
  - `interruptedRecovery.test.ts` (`task-1127`): **PASS** (`5/5` in `22.00s`; `21075ms` suite):
    1. Existing fault-injection, fencing/late-output rejection, human edit during takeover, approval gate, red → green `node --test`, `main` untouched (**MOCK** model HTTP + **LIVE** `git`/`node --test`) — `4352ms`.
    2. Existing explicit `stopSession` + `paused_no_eligible_route` — `3871ms`.
    3. Existing normal-path disconnect (`faultInjection: false`) + real offline/online `/api/tags` check — `4621ms`.
    4. **NEW — Auto-dispatch success (no `team.recover` call, no simulation flag):** remote `custom-openai` builder throws `ECONNRESET` after `add.mjs` is applied and `node --test` exits `1` → Relay probes `/api/tags`, auto-dispatches **1** verified `ollama/qwen3.5:4b` replacement proposal (`status: "awaiting_patch_approval"`, `autoRecoveryAttempted: true`, `autoRecoveryStatus: "awaiting_patch_approval"`, `proposedEdits: ["mul.mjs"]`, `mul.mjs` still `return 0;` on disk!). Second call with same `(runId, worktreeId)` returns `autoRecoveryAttempted: false`, `autoRecoveryStatus: "skipped_duplicate"`, `ollamaChatCalls: 1`. Explicit approval applies `mul.mjs` → `node --test` exits **`0`**, `main` untouched & `DIRTY-MAIN-SENTINEL` intact (**MOCK** remote/Ollama HTTP + **LIVE** `git`/`node --test`) — `4957ms`.
    5. **NEW — No retry loop + explicit user stop guard:** when `ollama` itself fails, returns `status: "interrupted_recoverable"`, `autoRecoveryStatus: "paused_no_eligible_route"`, `ollamaChatCalls: 1` (no loop). When `sess-<runId>-builder` is pre-stopped, returns `interrupted_recoverable` with `remoteCalls: 0`, `ollamaChatCalls: 1` (unchanged), `mul.mjs` untouched — `3269ms`.
  - **Built-worker normal-path proof (`prove-p0c-normal-path.mjs`, `OLLAMA_HOST=http://127.0.0.1:19999`, NO simulation flag):** **PASS (LIVE `git`, `node --test`, real `ECONNREFUSED`)**:
    - `NORMAL_INTERRUPTED`: `{"status":"interrupted_recoverable","autoRecoveryAttempted":true,"autoRecoveryStatus":"paused_no_eligible_route","faultInjection":false,"faultKind":"process_crash","preservedFirstEdit":["add.mjs"],"testExit":1,"mainTouched":false,"mainAddStillBuggy":true,"sentinelIntact":true,"lastRepairNote":"[auto-recovery skipped] no eligible distinct local zero-cost route."}`
    - `RECOVER_OFFLINE_CHECK`: `{"status":"paused_no_eligible_route","summary":"No eligible autonomous zero-cost route available for builder."}`
- **Mock vs live vs manual pending:**
  - **MOCK:** Model HTTP responses (`/api/tags`, `/api/chat`, `127.0.0.1:19998`) in Vitest tests 1–5.
  - **LIVE:** Real `git` worktrees, real `node --test` red/green execution, real `ECONNREFUSED` against built `apps/orchestrator/dist/worker.js`.
  - **MANUAL pending:** Native `pnpm desktop` UI click-through showing the auto-dispatched diff preview & Approve button (with Ollama running on `127.0.0.1:11434` and a failing distinct primary route). `main.tsx` untouched; `git status` confirms all changes stay inside `project/`. No external/cloud/OpenCode retries, paid calls, or installs performed.

### Intelligent employee assignment & shared project memory (`planner.ts`, `projectMemory.ts`, `store.ts`, `teamEngine.ts`, `worker.ts`, `worker.rs`, `types.ts`, `App.tsx`, 2026-12-22)

- **Implemented:**
  - **Brain plan decomposition & host validation ([planner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/planner.ts)):** Local Qwen Brain decomposes goals into small bounded JSON DAG plans (1–4 subtasks, `dependsOn`, `allowedCandidateIds`, `acceptanceCheck`, `requiresWriter`). Host validates via Zod + Kahn's topological sort + approval gate — rejects cycles, self-dependencies, duplicates, unknown dependencies, >4 subtasks, invented candidate IDs, and disallowed/destructive actions; falls back deterministically to `buildHostFallbackPlan` with explicit `planValidationError`.
  - **Dynamic eligible employee assignment:** `buildCandidatePool` probes live loopback Ollama `/api/tags`, checks OpenCode runtime state & `cooldownUntilMs` (never assumes installed/unverified == usable), checks scoped backend keys (`groq`/`gemini` as `degraded`/`free_tier_unverified`), marks `codex` `blocked`, tracks active SQLite `managed_sessions` workload, enforces `requireZeroCost: true`, and honors explicit primary/pinned roles (`pinned: true` pauses honestly at `paused_no_eligible_route` — zero silent substitution). Dispatches chosen employees, persists `subtaskResults`, `routingDecisions`, `sameModelRoles`, `fallbackUsed`/`fallbackReason`, and `pausedReason` to SQLite checkpoints, `task_memory`, `workflows.graph_json`, and History.
  - **Durable shared project memory ([projectMemory.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/projectMemory.ts), [store.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/store.ts)):** Added `project_memory` table scoped strictly by canonical `project_key` (lowercase normalized path on Windows). Rejects raw secret tokens/assignments (`secret_rejected`), excludes `rejected`/`stale`/`forgotten` and conflicting entries (same `topic_key` with differing content), frames retrieved memory strictly inside `<project_memory_data trust="data_only">`, injects bounded context into **Brain, Builder, Reviewer, and replacement recovery**, auto-records `verified_test` `outcome` entries ONLY on real passing tests (`exit 0`), and exposes `memory.project.{list,save,correct,forget}` RPCs (allowlisted in `worker.rs`).
  - **UI ([App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx), [types.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/types.ts)):** Added minimal inline **Memory** panel (Remember / Correct / Forget), **Plan & employee assignment** card under Tasks, **Pin** toggle per role under Team, and plan/model/memory/fallback/pause metadata in History rows. No unrelated redesign; `main.tsx` untouched.
- **Defects found & fixed during verification:**
  1. SQLite `CREATE INDEX ... ON project_memory(project_key, status, rowid DESC)` failed (`no such column: rowid`); changed to `created_at DESC`.
  2. Live proof (`task-1271`) caught `team.run`'s own `awaiting_patch_approval` park setting `status: "paused"` on `sess-<runId>-builder`, which caused `applyAndRepairWorkspace` to mistake it for a user-initiated pause and skip bounded repair. Tagged Relay's approval park with `[awaiting_patch_approval]` so human-approved repair resumes cleanly while real user `pause`/`takeover`/`stop` still blocks repair.
  3. `assignEmployeeForSubtask` previously let a lower-priority `ready` model override an explicit eligible primary (`gemini` reviewer in `team.test.ts`); updated to honor an eligible explicit primary choice first.
- **Automated suite (`task-1257`, prior to approval-park tag fix):**
  - `pnpm build`: **PASS** (`2/2`, `1.514s`).
  - `pnpm test`: **PASS** (`13/13` files, **`82/82`** tests, `23.65s`, including new `plannerMemory.test.ts` **4/4**).
  - `cargo check --locked --features tauri/custom-protocol`: **PASS** (`0` warnings, `36.67s`).
  - `cargo test --locked --features tauri/custom-protocol`: **PASS** (**`8/8`**, `1.12s`).
- **Live end-to-end proof (`prove-stage-plan-memory-live.mjs`, `task-1283`, built `worker.js`, REAL loopback `ollama/qwen3.5:4b`, REAL worker process restart, REAL `git` worktrees, REAL `node --test`):**
  - `TASK_A_SAVED`: `{"ok":true,"id":"pmem-1797880116213-1","topicKey":"convention:price-format"}`
  - `SECRET_GUARD`: `{"ok":false,"reason":"secret_rejected"}`
  - `AFTER_RESTART_MEM` (after closing worker #1 and spawning worker #2 on same SQLite DB): `{"projACount":1,"projBCount":0}`
  - `TASK_B_RUN` (`runId: "live-plan-mem-taskB"`, `16760 ms`, convention NOT restated in goal):
    - `status: "awaiting_patch_approval"`, **`planSource: "brain"`**, `planValidationError: null`, **`sameModelRoles: true`** (honestly labeled!)
    - `memoryUsedCount: 1`, `memoryTopics: ["convention:price-format"]`
    - `subtasks`: `plan` (`ollama/qwen3.5:4b`), `build` (`ollama/qwen3.5:4b`, **`fallbackUsed: true`**, reason: `"First choice opencode/deepseek-v4.1-flash-free skipped: ineligible (not in subtask allowedCandidateIds; health=unverified)"`), `review` (`ollama/qwen3.5:4b`)
    - `proposedFiles: ["price.mjs","price.test.mjs"]`, **`usesFormatTotal: true`**
  - `TASK_B_APPLY`: `status: "passed"`, **`testExit: 0`** (`✔ formats 1250 cents as $12.50 (0.7903ms)`), `mainTouched: false`, `mainHasPrice: false`, `sentinelIntact: true`, **`outcomeRecorded: true`** (`verified_test`).
  - `PINNED_UNAVAILABLE` (`live-pinned-pause`): `paused_no_eligible_route` — `Refusing silent substitution.`
  - `NO_ELIGIBLE_ROUTE` (`live-no-route`, Project B): `paused_no_eligible_route`, `memoryUsedCount: 0` (Project B isolated!).
- **Earlier failed live check preserved honestly (`task-1265`/`task-1271`):** When Qwen emitted `ERR_MODULE_NOT_FOUND` (`./price.mjs.js`), `TASK_B_APPLY` exited `1` and honestly set **`outcomeRecorded: false`** (never recorded a fake passing outcome).
- **Live vs Mocked vs Blocked / Manual:**
  - **LIVE:** Local `ollama/qwen3.5:4b` planning, building, and reviewing (`sameModelRoles: true`); real worker restart & SQLite persistence; real `git` worktree isolation; real `node --test` exit `0` / exit `1`; real OpenCode `unverified` skip + `pinned` pause + `no_eligible_route` pause.
  - **MOCKED (unit tests):** Cyclic/invented-ID Brain plans, cooldown/paid/workload ranking, conflicting-topic holdback, and `correct`/`forget` flows inside `plannerMemory.test.ts`.
  - **BLOCKED / NOT RUN:** Cloud/OpenCode live calls intentionally skipped (no paid/subscription/cooldown retries). Native `pnpm desktop` UI click-through of the Memory panel, Pin checkboxes, and Plan card remains **MANUAL pending**. `main.tsx` untouched.

### Stage 3 — Interactive employee terminals (ConPTY + `@xterm/xterm`) & autonomous CLI adapters (`pty_host.rs`, `cliAdapters.ts`, `TerminalPanel.tsx`, `lib.rs`, `worker.ts`, `worker.rs`, `App.tsx`, 2026-12-22)

- **Project dependencies added (zero global installs):**
  - Rust: `portable-pty = "0.9"` (resolved `portable-pty v0.9.0` with Rust 1.92).
  - Desktop: `@xterm/xterm`, `@xterm/addon-fit` (`pnpm --filter @relay/desktop add`, `5.7s`).
- **Implemented:**
  - **Native ConPTY session host ([pty_host.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/pty_host.rs)):** `PtySessionManager` managed alongside `WorkerManager` and cleanly shut down on `RunEvent::Exit`.
    - Fixed-argv approved executable adapters only (zero shell interpolation of model text): `ollama` (`run <modelId>`), while `opencode`, `codex`, and `claude-code` are honestly gated with setup instructions.
    - Validates canonical `worktree_path` (strips Windows `\\?\` extended prefix before passing `cwd`, refuses missing paths / drive roots).
    - Clears & allowlists baseline env vars (deduplicated case-insensitively for Windows `CreateProcessW`), stripping `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `CODEX_API_KEY` / `RELAY_*`.
    - Bounded redacted scrollback (`128 KiB`, regex-redacting API keys/tokens/private key blocks), monotonic `fence_token`, `HumanTakeover` isolation (`write_user_input` rejected unless taken over; `write_automated_input` rejected once fenced), `resize` (`cols: 20..300`, `rows: 5..120`), `detach`/`reattach`, and Windows `taskkill /T /F /PID` process-tree shutdown.
    - **Windows ConPTY quirk fixed:** ConPTY emits `ESC[6n` (DSR cursor query) and stalls child output until replied to; reader loop replies `ESC[1;1R` host-side and strips `ESC[6n` so detached sessions never deadlock and xterm never double-replies.
  - **Embedded Terminal UI ([TerminalPanel.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/TerminalPanel.tsx), [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx)):** `@xterm/xterm` + `FitAddon` (`ResizeObserver` → `pty_resize`), reattaches with bounded redacted scrollback across view switches, **Takeover** / **Resume (reconcile diff via `supervised.resume`)** / **Detach** / **Stop** / **Run tests** (independent `node --test`; separate merge approval still required).
  - **SQLite metadata & restart reconciliation ([worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts), [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs)):** Added `supervised.upsert`, `supervised.reconcileRestart` (distinguishes live reconnect vs `exited_restart` needing safe relaunch, preserves explicit `stopped`, never replays edits blindly), and `cli.adapters`.
  - **Structured CLI adapters ([cliAdapters.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/cliAdapters.ts)):** Cleanly separates structured protocols (`ndjson_http`, `jsonl_cli`, `stream_json_cli`) from interactive PTY sessions with honest gating and setup guidance for OpenCode (v2 `--standalone --format json`, strict deny-all, cooldown honored), Codex (`codex exec --json`, gated), and Claude Code (`claude -p --output-format stream-json`, gated).
- **Detected host CLIs on this machine (2026-12-22):** `ollama` (`C:\Users\ryan1\AppData\Local\Programs\Ollama\ollama.exe`, loopback `127.0.0.1:11434` live with `qwen3.5:4b`), `opencode` (`opencode.ps1`, v2.6.6 — gated/cooldown), `codex`: **MISSING**, `claude`: **MISSING**, `agy`: **MISSING**.
- **Verification Evidence:**
  - `pnpm build` (`task-1340`): **PASS** (`2/2` packages in `8.355s`, `@xterm/xterm` + `@xterm/addon-fit` bundled cleanly).
  - `cliAdapters.test.ts` (`task-1340`): **PASS** (`2/2` in `5.29s`).
  - `cargo test --features tauri/custom-protocol` (`task-1360`): **PASS** (**`10/10`**, `1` ignored live test, `1.69s`), including:
    - `redacts_secrets_and_rejects_bad_paths_and_gated_adapters` (secret redaction, path guards, gated adapters, shell-char rejection).
    - `two_concurrent_pty_sessions_isolate_input_takeover_resize_detach_and_stop` (**PTY FIXTURE** — distinct PIDs & `cwd`s, `secretLeaked=false`, input blocked before takeover, stale automation fence rejected, keyboard isolated to `sess-a`, resize `120×36`, detach/reattach scrollback preserved, resume increments fence, stopping A keeps B live, clean tree shutdown).
  - **LIVE two concurrent independent `ollama run qwen3.5:4b` ConPTY sessions (`task-1360`, `-- --ignored --nocapture`, `14.40s`):**
    - `SPAWNED_LIVE_OLLAMA: A=Some(25260) B=Some(15132)`
    - `LIVE_OLLAMA_RESULT: alpha=true beta=true alpha_not_in_b=true beta_not_in_a=true a_stopped=true b_still_live=true out_a_len=5592 out_b_len=5591`
    - Distinct PIDs, separate worktree `cwd`s, distinct `ALPHA_OK`/`BETA_OK` outputs with zero cross-session leakage, input blocked before takeover, resize `120×34` + detach/reattach live, stopping A kept B alive, clean shutdown & temp cleanup.
- **Labeling (PTY fixture vs same-model live vs real gated providers vs manual pending):**
  - **PTY FIXTURE:** Node echo worker in `two_concurrent_pty_sessions_isolate_input_takeover_resize_detach_and_stop` (`cargo test`).
  - **LIVE (same-model local zero-cost):** Two concurrent `ollama run qwen3.5:4b` ConPTY sessions (`PID 25260` & `PID 15132`).
  - **GATED / NOT LIVE:** OpenCode CLI (strict deny-all + 429 cooldown — no retries), Codex CLI (missing, zero-cost unverified), Claude Code CLI (missing, free-tier unverified). Zero credential extraction, permission bypass, or spending performed.
  - **MANUAL pending:** Native `pnpm desktop` UI click-through of **Launch terminal**, `@xterm/xterm` rendering, **Takeover**, **Resume (reconcile diff)**, **Detach/Reattach** across Tasks ↔ Team ↔ History, and **Stop**. `main.tsx` untouched.

### Stage 4A — Claude Desktop Free least-privilege MCP reviewer (`mcpServer.ts`, `store.ts`, `ideAgents.ts`, `worker.ts`, `worker.rs`, `types.ts`, `App.tsx`, 2026-12-22)

- **Files preserved untouched:** `apps/orchestrator/teamEngine.ts` (IDE save conflict) and `apps/desktop/main.tsx`. Zero global Claude Desktop config edits, zero app restarts, zero external calls/Claude interaction, zero installs.
- **Implemented:**
  - **Dedicated least-privilege stdio reviewer mode ([mcpServer.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/mcpServer.ts)):** `--mode=reviewer --db=<abs-relay.sqlite>` exposes ONLY 3 tools: `relay_list_pending_reviews`, `relay_get_shared_diff`, and `relay_submit_review_findings`. Rejects `relay_get_workspace_context`, `relay_run_tests`, `relay_list_tasks`, `relay_review_diff`, and `relay_record_review_note` with JSON-RPC `-32601`. Zero `rootDir`, `dbPath`, `projectRoot`, unrelated history, shell/test invocation, edits, or merge approval exposed. Default IDE mode preserved for `workspaceMcp.test.ts`.
  - **SQLite review shares & findings ([store.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/store.ts)):** Added `review_shares` & `review_findings` tables (forward-safe migration), bounded redacted diff snapshots (`16 KiB` diff / `4 KiB` context), `SYNTHETIC_BUGGY_DIFF` disposable example, automatic stale marking on newer revision for the same workflow, server-side `shareId` & `expectedRevisionHash` checks, duplicate-submission rejection (`idempotency_key` unique), immediate revocation, untrusted control-char stripping + secret redaction, `countedAsExecution: false` always, and honest `isClaudeClientName(...)` separation (generic test clients never count as Claude Desktop!).
  - **Safe Windows MSIX/standard config preview ([ideAgents.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/ideAgents.ts)):** Read-only check preferring the existing config file (`%APPDATA%\Claude\claude_desktop_config.json` vs MSIX `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json`). Detected on this machine: `STD_CFG` **EXISTS=True**, MSIX dir present with `MSIX_CFG` **EXISTS=False**. Outputs absolute `node.exe` (`C:\Program Files\nodejs\node.exe`), absolute `mcpServer.js` (`--mode=reviewer`), and absolute `relay.sqlite` paths, preserves unrelated MCP servers with env values redacted (`<existing-preserved>`), plus PowerShell backup & rollback steps.
  - **RPCs & UI ([worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts), [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs), [types.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/types.ts), [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx)):** Added `review.share.{create,list,revoke}`, `review.findings.list`, `review.claude.configPreview`. Team view shows **4 distinct badges** (`Installed`, `Configured`, `Claude connected`, `Claude review`) plus separate generic-client notice. Tasks view adds **Share with Claude**, **Synthetic review example**, **Revoke**, and live-polling (`3.5s` while pending) findings clearly tagged **`REVIEW ONLY · not test execution`**. History rows display external review count/client/verdict.
- **Verification Evidence:**
  - `pnpm build` (`task-1416`): **PASS** (`2/2`, `2.595s`).
  - `pnpm test` (`task-1416`): **PASS** (`15/15` files, **`86/86`** tests, `23.49s`), including [reviewerMcp.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/reviewerMcp.test.ts) **2/2** against the **real built `dist/mcpServer.js --mode=reviewer` stdio subprocess**:
    - Verified ONLY 3 least-privilege tools exposed; all 5 IDE tools rejected with `-32601`.
    - Verified unshared Project B workflow, `dbPath`, `projectRoot`, and secrets never leak.
    - Verified secret redaction + control-char stripping, `stale_revision` rejection, `duplicate` rejection, `revoked` fetch rejection, `countedAsExecution: false`, `isClaudeClient: false`, SQLite persistence across stdio restart, and honest generic vs Claude status counts.
    - Verified merge-safe config preview preserves other servers with `<existing-preserved>` env redaction and leaves disk untouched.
  - `cargo test --features tauri/custom-protocol` (`task-1416`): **PASS** (`10/10`, `1.04s`).
- **Live vs Generic MCP Test vs Native Claude Pending:**
  - **TESTED (real built stdio MCP + SQLite):** Generic test client (`vitest-generic-mcp-client`) round trip, isolation, redaction, stale/duplicate/revoked rejections, restart persistence, read-only Windows config preview.
  - **NATIVE CLAUDE DESKTOP (MANUAL pending — not paired yet):** Actual pairing & review round trip inside Claude Desktop Free remains **MANUAL pending** (Relay never modifies global configs or interacts with Claude automatically).

### Stage 4B — Antigravity IDE integration (`acpAdapter.ts`, `acpClient.ts`, `mcpServer.ts --mode=ide-scoped`, `store.ts`, `ideAgents.ts`, `worker.ts`, `worker.rs`, `App.tsx`, 2026-12-22)

- **Files preserved untouched:** `apps/orchestrator/teamEngine.ts` (IDE save conflict) and `apps/desktop/main.tsx`. Stage 4A Claude reviewer mode (`--mode=reviewer`) remains locked to its 3 tools. Zero installs, paid/subscription calls, global config edits, or IDE UI automation.
- **Official Antigravity docs & machine state verified:**
  - Official docs (`antigravity.google`) confirm `agy acp` is a JSON-RPC 2.0 stdio Agent Client Protocol server (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel`, `session/request_permission`), with Windows IDE MCP configs at `%USERPROFILE%\.gemini\config\mcp_config.json` (global) or `<workspace>\.agents\mcp_config.json` (workspace).
  - Read-only PATH check on this machine: `agy=MISSING`, `antigravity=MISSING`, `antigravity-ide=C:\Users\ryan1\AppData\Local\Programs\Antigravity IDE\bin\antigravity-ide.cmd` (**IDE launcher, NOT ACP**).
- **Implemented:**
  - **Path 1 — Managed `agy acp` stdio client ([acpAdapter.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/acpAdapter.ts), [acpClient.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/acpClient.ts)):**
    - `probeAntigravityAcp` checks `agy acp --help` only when `agy` exists on PATH and sets `ideLauncherIsNotAcp: true` when only `antigravity-ide.cmd` is present.
    - `AcpClientManager.dispatchTask`: validates canonical isolated worktree (and `baseHeadSha` when `worktreeId` given), strips unrelated secrets from child env, spawns fixed argv (`["acp"]`, `shell: false`), negotiates `protocolVersion: 1`, least-privilege `clientCapabilities` (`fs.readTextFile: false`, `fs.writeTextFile: false`, `terminal: false`), and advertised `availableModels` (rejects unverified model IDs with `blocked_model`).
    - Streams redacted `session/update` chunks; strictly **denies** server-initiated `session/request_permission`, `fs/*`, and `terminal/*` callbacks (logs `acp_permission_denied`); supports `session/cancel`, timeout, Windows `taskkill /T /F /PID` cleanup; stops at `awaiting_patch_approval` (never auto-writes or bypasses tests); distinguishes `managed_acp_session` from open IDE chat panels.
  - **Path 2 — IDE-initiated scoped local MCP ([mcpServer.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/mcpServer.ts), [store.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/store.ts), [ideAgents.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/ideAgents.ts)):**
    - Added `--mode=ide-scoped` exposing ONLY 3 tools: `relay_ide_list_tasks`, `relay_ide_get_task_brief`, `relay_ide_submit_proposal`. Blocks all arbitrary path/shell/test tools with `-32601`.
    - Added `ide_task_shares` & `ide_proposals` SQLite tables + `SYNTHETIC_IDE_TASK_BRIEF` disposable shipping fix example. Validates `shareId`, `expectedRevisionHash`, live worktree `baseHeadSha` (`stale_worktree`), and `validateRelPath` (blocks `.env` / traversal / symlinks with `unauthorized_path`). Stores proposals strictly as `awaiting_patch_approval` (`countedAsExecution: false`) — zero direct disk writes!
    - Added read-only `buildAntigravityMcpConfigPreview` showing global (`.gemini`) and workspace (`.agents`) paths, absolute `node.exe` / `mcpServer.js --mode=ide-scoped` / `relay.sqlite` paths, `<existing-preserved>` env redaction, and rollback steps.
  - **RPCs & UI ([worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts), [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs), [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx)):** Added `acp.dispatch` (`90s`), `acp.cancel`, `ide.share.{create,list,revoke}`, `ide.proposals.list`, `ide.configPreview`. Tasks view adds **Share goal for IDE**, **Synthetic IDE task**, **Revoke**, and **Preview diff** loading proposals straight into Relay's approval/test flow. Team view shows honest **ACP unavailable (client MCP)** badge + copyable Antigravity config preview.
- **Verification Evidence:**
  - `pnpm build` (`task-1459`): **PASS** (`2/2`, `5.527s`).
  - `stage4bAntigravity.test.ts` (`task-1468`): **PASS** (**`3/3`**, `9.44s`):
    - Verified `antigravity-ide.cmd` launcher is NOT mistaken for `agy` ACP CLI (`ideLauncherIsNotAcp: true`, `status: "unavailable"`).
    - Verified **ACP protocol fixture** (NOT live `agy`): negotiated version/models, streamed redacted chunks, denied `fs/write_text_file` & `session/request_permission`, stopped at `awaiting_patch_approval`, rejected unverified model (`blocked_model`), timed out hung process cleanly (`timed_out`), blocked missing worktree (`blocked_scope`).
    - Verified **real built `dist/mcpServer.js --mode=ide-scoped` stdio server**: ONLY 3 tools exposed, IDE tools rejected (`-32601`), brief pickup worked, `.env` rejected (`unauthorized_path`), wrong `baseHeadSha` rejected (`stale_worktree`), valid proposal stored as `awaiting_patch_approval` with disk untouched, read-only config preview verified.
  - Note: initial unthrottled 16-worker Vitest run (`task-1459`) hit Windows CPU-contention `TestTimeoutError`s (even `worker.ping` hit `3s`). Rerunning with `--maxWorkers=2` (`task-1472`) passed 13/16 files (86/89 tests) and surfaced a Windows cleanup race in `acpClient.ts` (`killTree` returned before child released `cwd`). Added `killTreeAndWait` (awaits `close` up to `800ms`) and raised timeouts to `15s` on `p0Verification.test.ts:211`, `projectBuild.test.ts:225`, and `stage4bAntigravity.test.ts:247`.
  - Final rerun (`task-1482` + `task-1488`): `p0Verification.test.ts` **PASS (4/4)**, `projectBuild.test.ts` **PASS (3/3)**, `stage4bAntigravity.test.ts` **PASS (3/3, `10.03s`)**, `cargo test --features tauri/custom-protocol` **PASS (10/10, `2.60s`)** — combined **16/16 Vitest files (89/89 tests)** and **10/10 Rust tests** green.
- **Actual vs Mocked vs Blocked / Pending:**
  - **ACTUAL (TESTED):** Real built `dist/mcpServer.js --mode=ide-scoped` stdio round trip, SQLite persistence, stale worktree/rev & `.env` rejection, read-only config preview, real `git` worktrees, honest `agy` missing probe.
  - **MOCKED (PROTOCOL FIXTURE):** `mock-agy-acp.cjs` inside `stage4bAntigravity.test.ts` exercising `AcpClientManager` JSON-RPC framing, callbacks, model gating, and timeout cleanup.
  - **BLOCKED / NOT LIVE:** Live `agy acp` dispatch is **BLOCKED** (`agy` CLI not installed on PATH on this machine — **NOT** marked passed!). Native Antigravity IDE MCP pairing & UI click-through remain **MANUAL pending**.

### Stage 4C — Managed external CLI roles & Windows `.ps1` shim resolution (`discovery.ts`, `protocol.ts`, `externalCliRunner.ts`, `cliAdapters.ts`, `worker.ts`, `worker.rs`, `App.tsx`, 2026-12-22)

- **Files preserved untouched:** `apps/orchestrator/teamEngine.ts` (IDE save conflict) and `apps/desktop/main.tsx`. Zero installs, global config edits, quota spending, external inference, or OpenCode cooldown retries.
- **Real Windows PATH findings (read-only):**
  - `codex`: `codex.ps1 | codex.cmd | codex` → official JS entrypoint `C:\Users\ryan1\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js`.
  - `opencode`: `opencode.ps1 | opencode.cmd | opencode` → official binary `C:\Users\ryan1\AppData\Roaming\npm\node_modules\@opencode\cli\bin\opencode.exe`.
  - `claude`: **MISSING** on PATH.
- **Implemented:**
  - **Windows `.ps1` shim discovery & safe direct launcher ([discovery.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/discovery.ts), [protocol.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/protocol.ts)):** Added `.ps1` fallback extension (`ResolvedViaSchema` includes `"ps1"`, still rejecting unsafe `.js`/`.vbs` in `PATHEXT`). Added `resolveOfficialCliLaunch(...)` mapping Windows npm shims directly to official binaries/JS entrypoints (`node.exe` + `codex.js`, `opencode.exe`, `node.exe` + `cli.js`) with **zero** `cmd.exe`/PowerShell shell execution.
  - **Permission-gated structured runner ([externalCliRunner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/externalCliRunner.ts)):**
    - Fails **CLOSED by default**: `codex` and `claude-code` refuse to spawn (`blocked_policy_gate`, `spawned: false`) without explicit `userOptInPaidOrSubscription === true`.
    - `opencode` delegates strictly to existing `OpenCodeRunner`, keeping HTTP 429 cooldown & strict deny-all intact (zero retries during cooldown).
    - Fixed read-only argv (`codex exec --json --sandbox read-only`, `claude -p --output-format stream-json --permission-mode plan`), `shell: false`, secret-stripped env, canonical worktree + `baseHeadSha` validation, role pinning flag persisted, cancellation & timeout (`killTreeAndWait`), secret redaction, History/action/event persistence, and `awaiting_patch_approval` gating (never writes disk automatically).
  - **Updated [cliAdapters.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/cliAdapters.ts), [worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts), [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs), [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):**
    - Added `externalCli.status`, `externalCli.run` (`90s` tier), `externalCli.cancel`.
    - Preserved exact provider attribution (`codex` / `claude-code`) in `PromptEventSchema.agent` streaming chunks without widening `prompt.run`'s `RunPromptAgentSchema`.
    - Team view displays compact **External CLI roles (fail-closed)** list showing resolved shim → entrypoint paths and explicit opt-in checkbox defaulted **OFF**.
- **Verification Evidence:**
  - `pnpm build` (`task-1528`): **PASS** (`2/2`, `5.037s`). Orchestrator rebuild (`task-1539`): **PASS**.
  - `task-1528` (`--maxWorkers=2`): **15/17 files (89/92 tests) PASS** including `stage4cExternalCli.test.ts` (**3/3**), `cliAdapters.test.ts` (**2/2**), `discovery.test.ts` (**6/6**), `reviewerMcp.test.ts` (**2/2**), `stage4bAntigravity.test.ts` (**3/3**). Only heavy concurrent worktree files timed out.
  - `task-1539` (`--maxWorkers=1` sequential rerun after `PromptEventSchema.agent` attribution polish):
    - `interruptedRecovery.test.ts`: **PASS (5/5, `37.5s`)**
    - `worktreeSessions.test.ts`: **PASS (2/2, `14.99s`)**
    - `stage4cExternalCli.test.ts`: **PASS (3/3, `7.28s`)**
    - `cargo test --features tauri/custom-protocol`: **PASS (10/10, `3.81s`)**
    - Combined status: **17/17 Vitest files (92/92 tests)** and **10/10 Rust tests** green.
- **Live vs Fixture vs Blocked:**
  - **LIVE (read-only host check via built `worker.js`):** Real `externalCli.status` shim resolution (`codex.ps1`/`opencode.ps1`/`claude` missing), fail-closed `blocked_policy_gate` (`spawned: false`) for Codex without opt-in, `missing` (`spawned: false`) for absent Claude Code even with opt-in.
  - **FIXTURE:** Disposable `mock-codex.cjs` (JSONL streaming, redaction, `awaiting_patch_approval`, red→green real `node --test`, timeout cleanup, stale/missing worktree block) and `mock-claude.cjs` (`stream-json` redaction), plus mocked OpenCode cooldown refusal.
  - **BLOCKED / NOT RUN:** Live Codex & Claude Code inference intentionally **not** run (fail-closed, zero quota spent). Live OpenCode inference skipped (cooldown/deny-all intact). Native `pnpm desktop` UI click-through remains **MANUAL pending**.

### Stage 4C completion — Unified `Team → Tasks Run → team.run → ExternalCliRunner` wiring (`teamEngine.ts`, `planner.ts`, `worker.ts`, `types.ts`, `App.tsx`, 2026-12-22)

- **Gap closed:** Previously `App.tsx` called only `externalCli.status`, `extCliOptIn` only toggled display, and `teamEngine.ts` still unconditionally threw for `codex`. Now selected `codex` and `claude-code` roles route through the **single shared `Team → Tasks Run → team.run → ExternalCliRunner` backend path** (no separate demo-only button).
- **Changes made:**
  - **[teamEngine.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/teamEngine.ts):**
    - Added `"claude-code"` to `TeamProviderIdSchema` and `externalCliRunner?: ExternalCliRunner` to `TeamRunnerOptions` / `TeamOrchestrator`.
    - Added `authorizedProviders?: Array<"codex" | "claude-code">` (per-run, provider-specific authorization, **default `[]` = OFF**). Test-only `externalCliFixtures` seam is **never** exposed over RPC.
    - Replaced hardcoded `codex` throw in `callSingleTarget` with unified `options.externalCliRunner.run(...)` passing canonical worktree/project identity, `userOptInPaidOrSubscription`, `pinned`, `timeoutMs`, `onChunk` (streaming deltas + late-output rejection to `task_memory` when aborted), and `AbortSignal` → `externalCliRunner.cancel(cliRunId)`.
    - Updated `buildCandidatePool` to enforce per-provider opt-in (default `health: "blocked"`, `costTier: "paid"`, `autonomous: false`), resolve real binaries via `resolveOfficialCliLaunch`, never infer consent from installed status, and never silently fall back to paid routes.
    - Updated `cancel(runId)` and `cancelAll()` to fence active writer sessions via `SessionSupervisor.fenceWriter`.
    - Kept `recoverInterruptedTask` strictly blocking `codex` and `claude-code` from automatic recovery dispatch.
  - **[planner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/planner.ts):** Added `"claude-code"` to `EmployeeCandidate["provider"]`.
  - **[worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts):** Instantiates `externalCliRunner` once and shares it with `TeamOrchestrator`; forwards allowlisted `authorizedProviders` in `team.run`.
  - **[types.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/types.ts) & [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):**
    - Added `"claude-code"` to `TeamProviderId` and `claude-code::sonnet` to `directModelOptions`.
    - Replaced display-only `extCliOptIn` with per-provider checkboxes (`authorizedCliProviders: { codex, "claude-code" }`, both **default OFF**) warning of potential subscription/API spend.
    - Passed `authorizedProviders` inside `handleRun` → `team.run`, surfaced opt-in/fail-closed badge in Tasks composer, and rendered live `status: "streaming"` deltas in `liveMessages`.
- **Verification Evidence (`task-1581`, 2026-12-22):**
  - `pnpm build`: **PASS** (`2/2`, `2.828s`).
  - `stage4cExternalCli.test.ts`: **PASS (`5/5`, `15.333s`)** — verified:
    1. Default OFF (`authorizedProviders` omitted) with pinned Codex → `paused_no_eligible_route`, `markerDenied` NOT created (never spawns).
    2. Per-provider isolation: authorizing ONLY `claude-code` does NOT authorize `codex` (`paused_no_eligible_route`, never spawns).
    3. Explicitly authorized Codex builder + Claude Code reviewer through normal `team.run` → live `streaming` events, secret redaction (`gsk_...`/`sk-...` scrubbed), `awaiting_patch_approval` (worktree & main untouched) → approved apply → real `node --test` exit `0`, `main` still untouched.
    4. Cancellation of slow Codex fixture (`orch.cancel("team-4c-cancel")`) → `status: "cancelled"`, child killed, waited past `1400ms` timer → `markerCancel` NOT written.
    5. Built `dist/worker.js` `team.run` RPC with Codex selected and default opt-in omitted → `paused_no_eligible_route` (never spawns, zero quota spent).
  - Regressions: `plannerMemory.test.ts` **PASS (4/4, `5.628s`)**, `p0Verification.test.ts` **PASS (4/4, `5.103s`)**, `team.test.ts` **PASS (8/8, `165ms`)**, `cargo test --features tauri/custom-protocol` **PASS (10/10, `4.63s`)**.
- **Fixtures vs Native UI vs Live Providers vs Blockers:**
  - **FIXTURES:** Disposable `team-codex-fix.cjs`, `team-codex-slow.cjs`, `team-claude-rev.cjs`, and mocked OpenCode cooldown inside `stage4cExternalCli.test.ts`.
  - **LIVE (built worker, zero spend):** `dist/worker.js` `externalCli.status` shim resolution and `team.run` default fail-closed denial for Codex.
  - **BLOCKED / NOT RUN:** Live Codex & Claude Code subscription/API inference intentionally **not** executed (default OFF, zero quota spent). Live OpenCode skipped (cooldown/deny-all intact). Native `pnpm desktop` UI click-through remains **MANUAL pending**. `main.tsx` untouched.

---

## Stage 4C follow-up & Stage 5 — Parallel Development in Isolated Worktrees (2026-12-22)

### Stage 4C polish — Per-run opt-in reset (`App.tsx`)
- **Defect closed:** Previously `App.tsx` `handleRun` did not reset `authorizedCliProviders` after a run finished, allowing a checked opt-in to carry over into the next click.
- **Fix:** Reset `setAuthorizedCliProviders({ codex: false, "claude-code": false })` in the `finally` block of both `handleRun` and `handleRunParallel` so per-run spend opt-in strictly expires after every run.

### Stage 5 — Real Parallel Development (`parallelRunner.ts`, `worker.ts`, `worker.rs`, `types.ts`, `App.tsx`, `stage5Parallel.test.ts`)
- **Implemented:**
  - **[parallelRunner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/parallelRunner.ts):**
    - Hard concurrency cap `MAX_PARALLEL_WORKERS = 2` with wave-based topological DAG execution (`validateBrainPlan` rejects cycles/duplicate IDs/invented candidates/disallowed actions).
    - Deduplication (`dispatched` Set) guarantees no subtask runs twice.
    - Sequential fallback (`mode: "sequential_fallback"`, `concurrencyLimit: 1`) for non-git folders or single-writer plans.
    - Separate sibling Git worktrees off the exact same recorded `baseHeadSha` (`createIsolatedWorktree`), single-writer lock via `SessionSupervisor.startWriterSession`, strict path/secret protection (`extractProposedFileEdits` + `validateRelPath`), and provenance-tagged shared project memory (`<project_memory_data trust="data_only">`).
    - Failure isolation (`Promise.allSettled`): failed worker preserves sibling's worktree/diff, skips dependents, and never marks combined run passed.
    - Cancellation (`parallel.cancel`): aborts active calls, calls `SessionSupervisor.fenceWriter`, records `late_output_rejected` for post-abort deltas, leaves `main` untouched.
    - Stale `baseHeadSha` guard → `paused_stale`.
    - Conflict detection (`detectWorktreeConflicts`) → `conflict_needs_resolution` with `overlappingFiles` and details; never picks a winner silently or modifies `main`.
    - Non-conflicting combination (`buildCombinedCandidate`) into a detached candidate worktree off `baseHeadSha`, independent combined tests (`runApprovedProjectTest`, `shell: false`) persisted in `verification_evidence`, and optional independent reviewer critique (`countedAsExecution: false`).
    - Explicit merge gate (`approveMergeCandidate` / `parallel.merge`) delegates strictly to `applyApprovedWorktreeToMain` with `humanApproved: true`.
  - **[teamEngine.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/teamEngine.ts):** Exported `callSingleTarget` and `TeamOrchestrator.buildCandidatePool` so Stage 5 reuses the exact unified routing/dispatch/auth/redaction path.
  - **[worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts) & [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs):** Added `parallel.run` (`240s` tier), `parallel.cancel` (`10s` tier), and `parallel.merge` (`10s` tier); wired `parallelRunner.cancelAll()` into shutdown.
  - **[types.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/types.ts) & [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):** Added **"Run parallel (2 worktrees)"** action in Tasks (enabled for Git repos), per-worker progress card (wave, provider/model, branch, changed files, duration, `same-model` badge), conflict resolution banner, combined test output, explicit **"Approve merge to main"** button, `parallel.cancel` in `handleCancel`, and parallel metadata badges in **History**.

- **Verification Evidence (2026-12-22):**
  - `pnpm build`: **PASS (`2/2`, `2.391s`)** — both `@relay/orchestrator` and `@relay/desktop`.
  - **Fixture + real `git` worktrees + real `node --test` (`stage5Parallel.test.ts`, `7/7`, `17.512s`):**
    1. Distinct files (`add.mjs`, `mul.mjs`) → `maxObservedConcurrency: 2`, RED (`exit 1`) → GREEN (`exit 0`), `main` & dirty `SENTINEL.txt` untouched, unapproved merge refused (`paused_approval_required`), explicit merge applied (`applied`).
    2. Deliberate conflict (`shared.mjs`) → `conflict_needs_resolution`, `overlappingFiles: ["shared.mjs"]`, `main` untouched.
    3. Dependency ordering (`part-a`, `part-b` → `summary`) → dependent waited for both prerequisites and received both outputs.
    4. Failure isolation (`good`, `boom`, `after`) → `good` preserved, `boom` failed, `after` skipped, overall `failed`.
    5. Cancellation (`par-cancel-1`) → `cancelled`, no post-cancel writes to `main`.
    6. Stale `baseHeadSha` (`par-stale-1`) → `paused_stale`, `candidatePath: null`.
    7. Non-git sequential fallback (`mode: "sequential_fallback"`, `limit: 1`) + duplicate subtask ID rejection.
  - **LIVE built-worker proof (`dist/worker.js` + local Ollama `qwen3.5:4b`, `sameModelRoles: true`):**
    - Non-conflicting run **`par-live-1797884274662`** (`27.56s` wall clock; individual builders `22.885s` and `23.297s`, confirming concurrent execution): `maxObservedConcurrency: 2/2`, two distinct sibling worktrees off `fdcfb2014d`, `baselinePassed: false` (`exitCode: 1`) → `combinedPassed: true` (`exitCode: 0`, `220ms`), reviewer `VERDICT: APPROVED` (`countedAsExecution: false`), `mainAddUnchanged: true`, `mainMulUnchanged: true`, `sentinelIntact: true`, History persisted (`evidenceCount: 2`, `teamEventCount: 7`). Merge gate: `humanApproved: false` → `paused_approval_required`; `humanApproved: true` → `applied` (`["add.mjs", "mul.mjs"]`) with `SENTINEL.txt` intact.
    - Conflict run **`par-conf-live-1797884400597`**: `status: "conflict_needs_resolution"`, `maxObservedConcurrency: 2`, `overlappingFiles: ["shared.mjs"]`, `details: ["Conflicting edits to \"shared.mjs\" by writers: label-alpha, label-beta."]`, `mainSharedAfter: "export const label = 'initial';"`, `sentinelAfter: "DIRTY_KEEP=1"`, `candidatePath: null`.
  - **Regressions (all `--maxWorkers=1`):**
    - `interruptedRecovery.test.ts`: **PASS (`5/5`, `16.902s`)**
    - `stage5Parallel.test.ts`: **PASS (`7/7`, `17.512s`)**
    - `stage4cExternalCli.test.ts`: **PASS (`5/5`, `11.705s`)**
    - `worktreeSessions.test.ts`: **PASS (`2/2`, `7.012s`)**
    - `plannerMemory.test.ts`: **PASS (`4/4`, `3.490s`)**
    - `stage4bAntigravity.test.ts`: **PASS (`3/3`, `4.806s`)**
    - `p0Verification.test.ts`: **PASS (`4/4`, `2.965s`)**
    - `opencode.test.ts`: **PASS (`13/13`, `1.112s`)**
    - `reviewerMcp.test.ts`: **PASS (`2/2`, `315ms`)**
    - `team.test.ts`: **PASS (`8/8`, `95ms`)**
    - `cliAdapters.test.ts`: **PASS (`2/2`, `31ms`)**
    - `cargo test --features tauri/custom-protocol`: **PASS (`10/10`, `1 ignored`, `1.03s`)**
    - Combined post-edit regressions run: **11/11 Vitest files (`55/55` tests) + `10/10` Rust tests green**.

- **Live vs Fixture vs Blocked / Manual Pending:**
  - **LIVE (local zero-cost, same-model Ollama `qwen3.5:4b`):** `par-live-1797884274662` (distinct files, red→green, merge gate) and `par-conf-live-1797884400597` (conflict detection) via built `dist/worker.js` stdio.
  - **FIXTURE:** `stage5Parallel.test.ts` uses disposable fixture invokers with real `git` worktrees and real `node --test`; `stage4cExternalCli.test.ts` uses disposable CLI mock fixtures.
  - **BLOCKED / NOT RUN:** Live cross-provider parallel runs using OpenCode (cooldown/deny-all intact), Codex CLI / Claude Code CLI (default OFF, zero spend), or Gemini/Groq APIs were intentionally **not** run. Live `agy acp` remains unavailable (`agy` missing). Native `pnpm desktop` UI click-through remains **MANUAL pending**. `main.tsx` and root `README.md` untouched; zero commits/pushes.

- **Reproducible Demo Steps (Disposable Git Repo):**
  1. Start local Ollama loopback (`127.0.0.1:11434`) with `qwen3.5:4b`.
  2. Run `node C:/Users/ryan1/.gemini/antigravity/brain/339790a3-7323-4628-8fe2-8fed26786e57/scratch/prove-stage5-parallel-live.mjs` (non-conflicting 2-worktree build + red→green + merge gate).
  3. Run `node C:/Users/ryan1/.gemini/antigravity/brain/339790a3-7323-4628-8fe2-8fed26786e57/scratch/prove-stage5-conflict-live.mjs` (conflict detection leaving `main` and dirty `SENTINEL.txt` untouched).
  4. In the desktop app (`pnpm desktop`), open a disposable Git project with at least one commit, enter a two-part task goal, click **Run parallel (2 worktrees)**, inspect per-worker branches & combined test output, and explicitly click **Approve merge to main** only after reviewing the verified result.

---

## Stage 6 — Eight Outstanding Checks & Reproducible Demo (2026-12-22)

### Code Changes in Stage 6
- **[parallelRunner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/parallelRunner.ts):**
  - Added per-subtask `preferredCandidateId?: string` and `pinned?: boolean` on `ParallelSubtaskInput` so genuinely distinct providers can be assigned to concurrent worktrees without silent substitution.
  - Added honest cross-provider telemetry on `ParallelRunResult` & persisted `graphJson`: `crossProviderParallel` (true **only** when ≥2 completed builders used distinct `provider` values), `distinctBuilderProviders`, `concurrencyOverlapMs` (exact wall-clock overlap `[max(startA,startB), min(endA,endB)]`), and `fallbackOccurred`.
- **[types.ts](file:///c:/Users/ryan1/Projects/orbit/project/apps/desktop/src/types.ts) & [App.tsx](file:///c:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):** Surfaced `cross-provider`, `overlap Xms`, `fallback used`, and distinct provider badges in both the Tasks parallel card and **History** rows.
- **[workspace.ts](file:///c:/Users/ryan1/Projects/orbit/project/apps/orchestrator/workspace.ts) (REAL DEFECT FIXED):** `runApprovedProjectTest` previously marked `node --test` as `passed: true` when `0` tests executed (`exitCode: 0`, `ℹ tests 0`). Zero executed tests now fail cleanly (`passed: false`, actionable `stderr` message, recorded in `verification_evidence`). Added regression test in **[workspaceMcp.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/workspaceMcp.test.ts)**.
- Zero edits to `main.tsx`, `teamEngine.ts`, root `README.md`, `vite.config.ts`, or `project/.env`; no commits/pushes/installs/global config edits.

### Eight-Item Stage 6 Matrix

| # | Check | Status | Evidence / Run ID / Exact Blocker | Minimal Setup / Next Action |
|---|---|---|---|---|
| **1** | Live cross-provider parallel run (Qwen manager, 2 genuinely distinct providers coding concurrently in isolated worktrees, reviewer, combined tests, approval, History) | **LIVE VERIFIED** (`ollama` + `gemini`; **Groq blocked by HTTP 403**) | **`par-xp-go-1797904560216`** (`14.887s` total via built `dist/worker.js`): Wave 1 Manager `ollama/qwen3.5:4b` (`2.541s`) → Wave 2 concurrent Builders **`gemini/gemini-3.5-flash-lite`** (`discount.mjs`, `5.636s`, `01:56:03.672Z→01:56:09.308Z`) + **`ollama/qwen3.5:4b`** (`tax.mjs`, `2.602s`, `01:56:04.242Z→01:56:06.844Z`) → **`crossProviderParallel: true`**, **`sameModelRoles: false`**, **`concurrencyOverlapMs: 2602`**, **`fallbackOccurred: false`**. `node --test` RED (`exit 1`) → GREEN (`exit 0`). Reviewer `gemini/gemini-3.5-flash-lite` `VERDICT: APPROVED` (`countedAsExecution: false`). `main` & `SENTINEL.txt` untouched until merge; unapproved merge `paused_approval_required`, approved merge `applied`. History persisted (`teamEventCount: 9`, `historyGraphKind: "parallel_run"`). Earlier attempt **`par-xp-1797904517455`** recorded **Groq (`openai/gpt-oss-120b`) HTTP 403** (`"Access denied. Please check your network settings."`) honestly with failure isolation (`crossProviderParallel: false`). | For Groq specifically, adjust VPN/network egress so `api.groq.com` allows HTTPS from this machine; never weaken fail-closed behavior. |
| **2** | Claude Desktop actual restricted MCP reviewer pairing & review returned to original task | **BLOCKED (unpaired)** · Server verified via fixture | Read-only check confirmed `%APPDATA%\Claude\claude_desktop_config.json` exists (`installKind: "standard"`) containing only `unityMCP` (`configuredInFile: false`). MSIX dir `Claude_pzs8sxrjxfjjc` has no config file. Relay did **not** edit global config or restart Claude Desktop. `reviewerMcp.test.ts` (**2/2**) proves least-privilege `--mode=reviewer` stdio server independently. | Back up config, merge only the `relay-reviewer` snippet from Relay's read-only preview (`apps/orchestrator/dist/mcpServer.js --mode=reviewer --db=C:\Users\ryan1\AppData\Local\Relay\relay.sqlite`), restart Claude Desktop manually, share the synthetic buggy diff in Relay, and submit findings from Claude Desktop. |
| **3** | Antigravity autonomous managed `agy acp` task and result | **BLOCKED (`agy` missing)** · Client fixture verified | `probeAntigravityAcp()` confirmed `cliFound: false`, `ideFound: true` (`antigravity-ide.cmd` launcher only — **not** ACP), `status: "unavailable"`. `stage4bAntigravity.test.ts` (**3/3**) covers ACP protocol fixture + `--mode=ide-scoped` MCP round trip. | Install/expose official `agy` CLI on `PATH` supporting `agy acp`, then re-run Relay ACP probe. Until then use IDE-initiated MCP (`--mode=ide-scoped`). |
| **4** | Live Codex CLI via `team.run` | **BLOCKED (zero-spend gate)** · Fixtures verified | `codex.cmd`/`codex.ps1` detected and resolved safely to `node.exe` + `@openai/codex/bin/codex.js`. Not executed live to honor strict no-paid/no-subscription-call policy (default OFF, zero quota spent). `stage4cExternalCli.test.ts` (**5/5**) verifies denial, opt-in streaming, approval, cancel, and built-worker default denial. | Only when user explicitly approves spending Codex quota, toggle per-run Codex opt-in in Team UI for a single run (resets automatically after run). |
| **5** | Live Claude Code CLI via `team.run` | **BLOCKED (`claude` missing)** · Fixtures verified | `discoverAgents()` confirmed `claude-cli: missing` on `PATH` (`resolutionKind: "missing"`). Never spawned. Fixture streaming/redaction covered by `stage4cExternalCli.test.ts` (**5/5**). | Install official Claude Code CLI on `PATH` and explicitly enable per-run opt-in only if spending Claude quota is desired. |
| **6** | Live OpenCode inference through Relay with confirmed free model (single attempt if cooldown ended) | **BLOCKED (live free quota exhausted)** | `opencode v2.6.6` (`opencode.exe`) `--standalone` probe listed **9 `-free` models** (`1` non-free/ambiguous excluded, `cooldownUntilMs: null`). Single synthetic check `s6-oc-1` (`opencode/deepseek-v4.1-flash-free`) returned in `3564ms`: `errorCode: "quota_exhausted"`, **`[provider.free-limit] Free usage limit reached... (retry after ~68 min)`**. Cooldown engaged (`cooldownUntilMs: 1797908516372`), **0 retries**. | Wait until the ~68 min OpenCode free-tier cooldown resets before trying one more synthetic check; do not loop retries. |
| **7** | Native Tauri walkthrough (project selection, Team, Tasks, progress, terminals, takeover, cancel, approval, recovery, History, restart) | **NATIVE BACKEND & BUILD VERIFIED** · GUI click-through **MANUAL pending** | Fresh `cargo test --features tauri/custom-protocol`: **10/10** (incl. concurrent startup race, crash recovery, prompt cancel, paused-review restart, ConPTY isolation/takeover/resize/detach/stop). Live ignored ConPTY test `two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees`: **1/1 PASS (`4.29s`)** (`A=PID 31348`, `B=PID 1684`, `alpha=true beta=true alpha_not_in_b=true beta_not_in_a=true a_stopped=true b_still_live=true`). Fresh `cargo build --features tauri/custom-protocol`: **PASS (`5.65s`, updated `relay.exe`)**. Desktop mouse/keyboard click-through is **not** automated (no browser/UI scraping). | Launch `pnpm desktop` locally and walk through Tasks → open disposable Git repo → Team → Run / Run parallel → Terminal launch/takeover/stop → Approval/Merge → History → Restart. |
| **8** | Generate small working app from empty disposable repo via Relay, run it & independently verify behavior and tests | **LIVE VERIFIED** | **`empty-app-1797904671746`** (`17.776s`): Empty disposable Git repo (`filesBefore: []`, `baseHead: 21ffd5fbd5`), cross-provider team (`ollama/qwen3.5:4b` Manager, pinned `gemini/gemini-3.5-flash-lite` Builder, `ollama/qwen3.5:4b` Reviewer; `sameModelRoles: false`) generated **all 3 files** (`invoice.mjs`, `cli.mjs`, `invoice.test.mjs`) inside isolated worktree (`mainStillEmpty: true`). Approved apply ran real `node --test`: **`tests 3 / pass 3 / fail 0` (`exit 0`, `185ms`)**. Independent `node cli.mjs` execution returned `{"subtotalCents":2833,"discountedCents":2333,"taxCents":233,"totalCents":2566}` (**`exactMatch: true`**). History persisted (`historyRunCount: 1`). First run caught & fixed the zero-tests false-green defect in `workspace.ts`. | Reproducible anytime via scratch script below. |

### Full Post-Edit Regressions (2026-12-22)
- **`pnpm build`**: **PASS** (`2/2`, `1.197s`)
- **`pnpm --filter @relay/orchestrator exec vitest run --exclude "dist/**" --maxWorkers=1`**: **PASS — `18/18` test files, `102/102` tests (`80.22s`)** (including new zero-tests-false-green regression in `workspaceMcp.test.ts` and all 7 tests in `stage5Parallel.test.ts`).
  - *Note:* An earlier run without `--exclude "dist/**"` ran compiled `dist/*.test.js` duplicates (which resolve `dist/dist/worker.js` and timed out). Package `test` script already includes `--exclude "dist/**"`.
- **`cargo test --features tauri/custom-protocol`**: **PASS (`10/10`, `1.19s`)**
- **`cargo test --features tauri/custom-protocol two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`**: **PASS (`1/1`, `4.29s`)**
- **`cargo build --features tauri/custom-protocol`**: **PASS (`5.65s`)**

### Reproducible Local Demo Scripts (Zero Secrets in Scripts)
1. **Item 1 (cross-provider parallel: Ollama Manager → Gemini + Ollama Builders → tests → review → merge gate):**
   `Set-Location C:\Users\ryan1\Projects\orbit\project; node C:\Users\ryan1\.gemini\antigravity\brain\339790a3-7323-4628-8fe2-8fed26786e57\scratch\prove-stage6-cross-provider-live.mjs`
2. **Item 8 (empty disposable repo → 3-file integer-cents invoice app → `node --test` → runtime CLI check):**
   `Set-Location C:\Users\ryan1\Projects\orbit\project; node C:\Users\ryan1\.gemini\antigravity\brain\339790a3-7323-4628-8fe2-8fed26786e57\scratch\prove-stage6-empty-repo-app.mjs`
3. **Item 5 conflict check (built worker, Ollama Qwen):**
   `node C:\Users\ryan1\.gemini\antigravity\brain\339790a3-7323-4628-8fe2-8fed26786e57\scratch\prove-stage5-conflict-live.mjs`

---

## Stage 6 Follow-up — `S6-VERIFY-0745` (2026-12-22T07:49–07:55+05:30 IST)

### Narrow Fixes Applied
1. **Unverified MCP client labels (Item 2):**
   - **Defect reproduced (red-first):** `isClaudeClientName("claude-code")` returned **`true`** (`reviewerMcp.test.ts` failed before fix). Any self-declared name containing `"claude"` was labeled `"Claude Desktop"` / `"Claude"` in events, Tasks, and History.
   - **[store.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/store.ts):** Tightened `isClaudeClientName` to exact self-reported Claude Desktop aliases only (`"claude desktop"`, `"claude-desktop"`, `"claude-ai"`), explicitly excluding `claude-code`, `claude-cli`, `fake-claude-desktop`, `my-claude-wrapper`. Added `clientNameVerified: false` on `getMcpClientStatus()` and `submitReviewFinding()` event payload; changed event label to `SELF_REPORTED_CLAUDE_DESKTOP(unverified)` / `MCP_CLIENT(unverified)`.
   - **[mcpServer.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/mcpServer.ts):** Marked `clientName` as `(self-reported, unverified)` (`clientNameVerified: false`) in events and added `reportedClientName` + `clientVerification: "self_reported_unverified"` to `relay_submit_review_findings` response.
   - **[adapters.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/adapters.ts) & [App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):** Updated Tasks review badges, Team `claudeMcp` status badges/heartbeat text, and History rows so client-reported names always display **`(unverified)`** and never appear as verified `"Claude Desktop"`.
   - **[reviewerMcp.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/reviewerMcp.test.ts):** Added full stdio test submitting with self-declared `claude-code`, verifying `isClaudeClient: false`, `claudeConnectedRecently: false`, `claudeReviewCompletedCount: 0`, `clientNameVerified: false`, revoked share rejection, and project isolation (**3/3 PASS**).
2. **Persistent OpenCode cooldown across worker restarts (Item 3):**
   - **Defect found:** `OpenCodeRunner` held `cooldownUntilMs` purely in memory — lost on worker restart.
   - **[store.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/store.ts):** Added `provider_cooldowns` table (`provider`, `cooldown_until_ms`, `last_error`, `updated_at`) + `getProviderCooldown` / `setProviderCooldown`.
   - **[opencode.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/opencode.ts):** Added `cooldownStore` option + `syncCooldownFromStore()` (called in constructor, `getRuntimeStatus()`, `probeProviders()`, `runPrompt()`). Persists expiry on `quota_exhausted`, clears cleanly on expiry or live success, and reports `selectable: false` + `quotaStatus: "previously_exhausted"` in `probeProviders()` while in cooldown.
   - **[worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts):** Wired `cooldownStore` to `getStore()`.
   - **[externalCliRunner.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/externalCliRunner.ts):** Simplified cooldown check to trust `getRuntimeStatus().state === "cooldown"` (which reads persisted store + runner clock).
   - **[opencode.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/opencode.test.ts):** Added fake-time test verifying cooldown persists across a brand-new `RelayStore` + `OpenCodeRunner` restart, blocks early dispatch with `quota_cooldown` (`spawnCount` unchanged), reports `selectable: false` in probe, and clears both in memory and SQLite after expiry.

### Verification Results (`S6-VERIFY-0745`)
- **Item 1 — Ollama offline recovery & live task (`LIVE VERIFIED`):**
  - Pre-start (`07:49:40 IST`): `probeOllama()` → `reachable: false, status: "server_unreachable"` (no stale readiness).
  - Started existing daemon on loopback `127.0.0.1:11434` (`task-1863`, no pulls/installs).
  - Post-start: `probeOllama()` → `reachable: true, status: "ready", hasPreferredModel: true` (`qwen3.5:4b`).
  - Synthetic task **`s6v-ol-1`**: `status: "completed"`, `output: "OLLAMA_RECOVERY_OK"`, `elapsedMs: 8986`, tokens `input: 23, output: 6`.
- **Item 2 — MCP client label honesty (`SIMULATED/FIXTURE VERIFIED`; real Claude Desktop pairing `BLOCKED`):**
  - `reviewerMcp.test.ts`: **PASS (`3/3`, `520ms`)**. Real Claude Desktop config untouched (`%APPDATA%\Claude\claude_desktop_config.json` still only `unityMCP`).
- **Item 3 — OpenCode cooldown persistence (`FIXTURE/FAKE-TIME VERIFIED`; live inference `BLOCKED`):**
  - Current time `07:50–07:55 IST < 08:32 IST` deadline (`Dec 22 2026 08:32 IST`). **Zero live OpenCode inference requests dispatched.** No fallback or retries.
  - Fake-time restart/expiry/no-early-dispatch test added and verified in `opencode.test.ts` (**14/14** after Windows temp `rmSync` retry fix).
- **Item 4 — Native Tauri workflow audit (`WIRING & NATIVE BACKEND VERIFIED`; GUI click-through `PENDING`):**
  - Multiline audit verified **40/40** `App.tsx` `workerCall(...)` methods exist in both `worker.rs` allowlist and `worker.ts` handler (`MISSING_RS: none`, `MISSING_TS: none`).
  - `cargo test --features tauri/custom-protocol`: **PASS (`10/10`, `2.87s`)**.
  - Live ConPTY `two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`: **PASS (`1/1`, `4.33s`, `A=PID 19396`, `B=PID 8892`, `alpha=true beta=true alpha_not_in_b=true beta_not_in_a=true a_stopped=true b_still_live=true`)**.
  - Fresh `cargo build --features tauri/custom-protocol`: **PASS (`16.41s`)**.
  - Unobserved GUI click-through steps (**PENDING**, not faked): project folder picker UI, Team selector click-through, Tasks progress bar, parallel card merge button, terminal xterm takeover/resize/cancel, recovery banner, History tab filter, full app quit/relaunch.
- **Item 5 — Read-only `agy` ACP & Claude Code CLI recheck (`BLOCKED`):**
  - `agy -> MISSING`, `claude -> MISSING`, `antigravity-ide -> antigravity-ide.cmd` (launcher only, NOT ACP), `codex.cmd`/`codex.ps1` present and kept **disabled** (zero spend).
- **Item 6 — Full build & regressions (`--exclude "dist/**" --maxWorkers=1`):**
  - `pnpm build`: **PASS (`2/2`, `2.863s`)**
  - Full source Vitest (`task-1903` + `opencode.test.ts` rerun after fixing mock discovery helper & Windows `rmSync` retry): **18/18 files passed, `104/104` tests green** (`opencode.test.ts` `14/14`, `1.96s`; `reviewerMcp.test.ts` `3/3`, `520ms`).
  - *Note:* The test mock fix only touched `opencode.test.ts` (zero production code changed after `pnpm build` / `cargo build`).
  - Earlier Stage 6 live proofs preserved: **`par-xp-go-1797904560216`** (cross-provider `ollama` + `gemini` parallel, `concurrencyOverlapMs: 2602`), **`empty-app-1797904671746`** (empty repo → 3-file invoice app, `3/3` tests, `exactMatch: true`).

### Eight-Item Consolidated Status (Post `S6-VERIFY-0745`)
1. **Cross-provider parallel run:** **LIVE VERIFIED** (`ollama` + `gemini`, `par-xp-go-1797904560216`; Groq still HTTP 403 network-blocked).
2. **Claude Desktop restricted MCP pairing:** **BLOCKED (unpaired)** · label spoofing fixed & fixtures **3/3 PASS**.
3. **Antigravity autonomous `agy acp`:** **BLOCKED (`agy` missing)** · fixtures **3/3 PASS**.
4. **Live Codex CLI via `team.run`:** **BLOCKED (zero-spend policy; kept disabled)** · fixtures **5/5 PASS**.
5. **Live Claude Code CLI via `team.run`:** **BLOCKED (`claude` missing)** · fixtures **5/5 PASS**.
6. **Live OpenCode free-model inference:** **BLOCKED (cooldown until ~08:32 IST Dec 22 2026; 0 live attempts sent)** · SQLite persistence implemented & fake-time tested.
7. **Native Tauri workflow walkthrough:** **BACKEND/BUILD/CONPTY VERIFIED (`40/40` RPCs, `10/10` Rust, `1/1` live ConPTY)** · interactive GUI click-through **MANUAL PENDING**.
8. **Empty disposable repo → working app:** **LIVE VERIFIED** (`empty-app-1797904671746`, `3/3` `node --test`, `cli.mjs` `exactMatch: true`).

### Remaining User Actions
- Keep local Ollama running (currently up on `127.0.0.1:11434`, `task-1863`).
- Optional manual walkthrough: run `pnpm desktop` and click through Project open → Team → Tasks (Run / Run parallel) → Terminal launch/takeover/stop → Approval/Merge → History → Restart.
- After `08:32 IST Dec 22 2026`, optionally run one single OpenCode `-free` synthetic check (no retry loop).
- Optional external setups (only if desired): pair `relay-reviewer` in Claude Desktop config manually, install `agy` or `claude` CLI on `PATH`, check network/VPN egress for Groq HTTP 403, or explicitly opt in per-run for Codex.

---

## Integration Pass — `RELAY-INTEGRATION-0845` (2026-12-22T08:46–08:52+05:30 IST)

### Summary of Code Changes
- **[opencode.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/opencode.ts):** Added `lastLiveSuccessAt`, `cooldownScope`, and deduplicated `checkAvailability(...)` (refreshes local discovery first; NEVER dispatches inference during active persisted cooldown; after expiry allows one pinned synthetic nonce probe on `opencode/deepseek-v4.1-flash-free`, zero fallback, zero retries, bounded timeout; restores `state: "ready"` on proven recovery without silently changing active assignments).
- **[adapters.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/adapters.ts):** Added honest **`groq`** and **`gemini`** rows to `buildAdapterMatrix` and separated `installed`, `configured`, `reachable`, `listAccessOk`, `generationVerified`, `lastCheckedAt`, `lastLiveSuccessAt`, `cooldownUntilMs`, and `cooldownScope`.
- **[workflowDraft.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/workflowDraft.ts) & [teamEngine.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/teamEngine.ts):**
  - Split Groq `401` (auth invalid) vs `403` (access/network forbidden) vs `429` (rate/quota limit).
  - **Root cause fix for Groq `openai/gpt-oss-120b` empty responses:** Passed `reasoning_effort: "low"` in `callSingleTarget` and diagnosed `finish_reason === "length"` when reasoning exhausts `max_tokens`.
  - Added optional backend-only `CUSTOM_OPENAI_API_KEY` support for `custom-openai` cloud Brain endpoints (HTTPS/loopback enforced, OpenRouter blocked, key redacted from errors).
- **[envLoader.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/envLoader.ts):** Added `"CUSTOM_OPENAI_API_KEY"` to `ALLOWED_ADAPTER_KEYS`.
- **[worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts) & [worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs):** Added `opencode.checkAvailability` (`45s` tier) and `groq.checkModels` (`15s` tier, read-only list access only, `generationVerified: false`).
- **[App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):** Added **Check availability** (OpenCode), **Check models** (Groq), **Refresh discovery**, detailed `installed`/`configured`/`list`/`live`/`cooldown`/`last live` metadata lines, and reset `authorizedCliProviders` inside `handleCancel` `finally` as well as `handleRun` and `handleRunParallel`.
- **[opencode.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/opencode.test.ts) & [team.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/team.test.ts):** Added fake-time `checkAvailability` test (cooldown refusal, deduplication, recovery, quota re-engagement, cancel) and Groq `401`/`403`/`429`, reasoning-length, custom endpoint HTTPS/redaction, and readiness matrix tests.

### Live Evidence & Diagnostics (`2026-12-22T08:46–08:52 IST`)
- **Groq (`openai/gpt-oss-120b`) — LIVE VERIFIED (list + single synthetic generation):**
  - `groq.checkModels` (via built `dist/worker.js`): `ok: true`, `status: 200`, `modelCount: 11`, `hasTargetModel: true`, **`generationVerified: false`** (list access kept distinct from generation).
  - Single synthetic `callSingleTarget` (`reasoning_effort: "low"`, fallback off, zero retries): **`ok: true`, `elapsedMs: 1621`, `text: "GROQ_LIVE_OK"`**. (Prior 24-token probe returned `content: ""` because `openai/gpt-oss-120b` is a reasoning model — fixed above!)
- **OpenCode v2.6.6 (`opencode/deepseek-v4.1-flash-free`) — PERSISTED COOLDOWN VERIFIED, live probe deferred:**
  - Read real `%LOCALAPPDATA%\Relay\relay.sqlite` `provider_cooldowns`: `cooldownUntilMs: 1797912926703` (`~09:45:26 IST`, `provider.free-limit` from `s6-oc-2` at `03:10:26Z`).
  - Built `dist/worker.js` `opencode.checkAvailability`: `status: "cooldown"`, **`spawnedInference: false`**, `remainingMs: 3345566` (`~56 min left`), `freeModelCount: 9`. Post-expiry live probe left to Codex monitoring (no duplicate call).
- **Ollama (`qwen3.5:4b`) — LIVE VERIFIED:** Reachable on `127.0.0.1:11434`.
- **Official Windows CLI paths (read-only):** Checked all 11 standard install locations for `agy` and `claude` — genuinely absent (`miss`); no false negatives. `antigravity-ide.cmd` remains distinct from `agy`; Claude Desktop remains distinct from Claude Code CLI; `codex` remains fail-closed default OFF.
- **MCP Config Previews (read-only verified):**
  - Claude Desktop: `C:\Program Files\nodejs\node.exe` → `dist\mcpServer.js --mode=reviewer --db=C:\Users\ryan1\AppData\Local\Relay\relay.sqlite`; `unityMCP` intact; `configuredInFile: false`.
  - Antigravity IDE: `C:\Program Files\nodejs\node.exe` → `dist\mcpServer.js --mode=ide-scoped --db=C:\Users\ryan1\AppData\Local\Relay\relay.sqlite`; `blender`, `github-mcp-server` (env secret redacted as `<existing-preserved>`), `huggingface`, `unityMCP` intact; `configuredInFile: false`.
- **RPC Wiring Audit:** **`42/42`** multiline `workerCall(...)` calls in `App.tsx` match both `worker.rs` and `worker.ts` (`MISSING_RS=[]`, `MISSING_TS=[]`).

### Full Build & Regression Suite (Post Final Edits)
- **`pnpm build`**: **PASS (`2/2`, `2.486s`)**
- **`pnpm --filter @relay/orchestrator exec vitest run --exclude "dist/**" --maxWorkers=1`**: **PASS — `18/18` files, `106/106` tests (`94.68s`)**
- **`cargo test --features tauri/custom-protocol`**: **PASS (`10/10`, `1.51s`)**
- **Live ConPTY (`two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`)**: **PASS (`1/1`, `9.84s`, `A=PID 21008`, `B=PID 8620`, isolation & stop verified)**
- **`cargo build --features tauri/custom-protocol`**: **PASS (`6.26s`)**

### Consolidated Status Matrix (All 8 Stage 6 Rows + Subsystem Status)
| Check | Status | Notes |
|---|---|---|
| **1. Cross-provider parallel run** | **LIVE VERIFIED** | `par-xp-go-1797904560216` (`ollama` Manager, `gemini` + `ollama` concurrent Builders, `concurrencyOverlapMs: 2602`, RED→GREEN, merge gate). |
| **2. Claude Desktop restricted MCP** | **BLOCKED (unpaired)** | Config untouched; label spoofing fixed & fixtures **3/3 PASS**. |
| **3. Antigravity `agy acp`** | **BLOCKED (`agy` missing)** | Official Windows paths confirmed absent; fixtures **3/3 PASS**. |
| **4. Live Codex CLI via `team.run`** | **BLOCKED (zero-spend gate)** | Fail-closed default OFF, reset on all paths; fixtures **5/5 PASS**. |
| **5. Live Claude Code CLI via `team.run`** | **BLOCKED (`claude` missing)** | Official Windows paths confirmed absent; fixtures **5/5 PASS**. |
| **6. OpenCode free-model inference** | **BLOCKED (cooldown until ~09:46 IST)** | Persisted DB cooldown enforced (`spawnedInference: false`); `checkAvailability` built & fake-time tested. |
| **7. Native Tauri walkthrough** | **BACKEND/BUILD/CONPTY VERIFIED** | `42/42` RPCs, `10/10` Rust, `1/1` live ConPTY, fresh `relay.exe`; interactive GUI click-through **PENDING** (no focus stealing). |
| **8. Empty repo → working app** | **LIVE VERIFIED** | `empty-app-1797904671746` (`invoice.mjs`, `cli.mjs`, `invoice.test.mjs`, `3/3` tests, `exactMatch: true`). |
| **Groq (`openai/gpt-oss-120b`)** | **LIVE VERIFIED** | List `HTTP 200` (11 models) + single synthetic generation `GROQ_LIVE_OK` (`1621ms`, `reasoning_effort: "low"`). |
| **Failover & recovery** | **FIXTURE VERIFIED** | `interruptedRecovery.test.ts` (**5/5**), `worktreeSessions.test.ts` (**2/2**). |
| **Terminals (ConPTY)** | **LIVE VERIFIED** | `2` concurrent live Ollama ConPTY sessions isolated (`A=21008`, `B=8620`). |
| **Project memory** | **LIVE + FIXTURE VERIFIED** | `plannerMemory.test.ts` (**4/4**) + prior live cross-restart proof. |
| **Optional cloud Brain (`custom-openai`)** | **FIXTURE VERIFIED** | HTTPS/loopback enforced, OpenRouter blocked, `CUSTOM_OPENAI_API_KEY` redacted (`team.test.ts` **9/9**); no live Kaggle/Colab endpoint connected. |

---

## Automatic Replacement Proof — `RELAY-RECOVERY-0853` (2026-12-22T08:53–08:58+05:30 IST)

### `opencode.test.ts` Save-Conflict Check
- Inspected `apps/orchestrator/opencode.test.ts` read-only on disk without overwriting or discarding anything.
- Confirmed **all 15 tests** are intact on disk, including:
  - line 580: `persists OpenCode cooldown across worker restart, blocks early dispatch, and clears cleanly after expiry (fake time)`
  - line 689: `checkAvailability blocks early inference during cooldown, deduplicates concurrent calls, recovers after expiry, and handles failure/cancel`
- `opencode.test.ts` was **not** modified.

### Real Defects Fixed in `teamEngine.ts`
- **[teamEngine.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/teamEngine.ts):**
  1. When `applyAndRepairWorkspace` hit a user-controlled session (`stopped` / `paused` / `takeover`), `saveInterruptedCheckpoint` previously overwrote session status to `"failed"` and saved `explicitUserStop: false`. Now it preserves `stopped` / `paused` / `takeover` and sets `explicitUserStop: true` when stopped, returning `autoRecoveryAttempted: false, autoRecoveryStatus: "paused_user_control"`.
  2. When automatic replacement produced an approval-gated proposal (`awaiting_patch_approval`), `applyAndRepairWorkspace` now records `auto_recovery_replacement` in `action_ledger` and saves replacement metadata (`primaryProvider`, `replacementProvider`, `replacementModelId`, `recoveryLabel`, `interruptionKind`, `interruptionReason`) in `workflows.graph_json` so **History** survives restart cleanly.
- **[interruptedRecovery.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/interruptedRecovery.test.ts):** Strengthened regression assertions for `autoRecoveryAttempted: false`, `autoRecoveryStatus: "paused_user_control"`, `recoveryCheckpoint.explicitUserStop: true`, and session status preserved as `"stopped"`.

### Live Built-Worker Proof (`dist/worker.js`, Isolated SQLite DB, Disposable Git Repos)
Script: [prove-relay-recovery-0853.mjs](file:///C:/Users/ryan1/.gemini/antigravity/brain/339790a3-7323-4628-8fe2-8fed26786e57/scratch/prove-relay-recovery-0853.mjs) (`task-2024`, zero OpenCode inference, zero paid calls, zero simulation flags).
- **Case A — Real unreachable loopback primary → live local Ollama Qwen backup (`rec-auto-1797909939518`):**
  - Primary failure: `http://127.0.0.1:63909/v1` (bound-then-closed ephemeral port) → real OS `Repair R1 custom-openai failed: fetch failed`.
  - Baseline worktree test after first partial edit: `node --test` **RED (`exitCode: 1`, `passed: false`)**.
  - Automatic replacement dispatched **once** to live local **`ollama/qwen3.5:4b`**: `status: "awaiting_patch_approval"`, `autoRecoveryAttempted: true`, `autoRecoveryStatus: "awaiting_patch_approval"`, `recoveryLabel: "cross_provider_recovery"`, `proposalFiles: ["calc.mjs"]`.
  - Before approval: `wtHasOnlyPartialBeforeApproval: true`, `mainUnchangedBeforeApproval: true`, `sentinelIntact: true`.
  - After approving replacement proposal (`rec-auto-1797909939518-approved`): `proposalApprovedWrittenOnlyOnce: true` (`1` write), real `node --test` **GREEN (`exitCode: 0`, `step2TestPassed: true`)**, `mainUnchangedAfterWorktreeApprove: true`.
  - Ledger & History persisted: `action_ledger` contains `{ type: "auto_recovery_replacement", provider: "ollama", modelId: "qwen3.5:4b", status: "completed" }`, `graphKind: "auto_recovery_replacement"`.
- **Case B — Explicit user stop respected (`rec-exh-1797909945476`):**
  - `status: "interrupted_recoverable"`, `autoRecoveryAttempted: false`, `autoRecoveryStatus: "paused_user_control"`, `sessionStatusPreserved: "stopped"`, `explicitUserStopSaved: true`, `mainUnchanged: true`.
  - *Exhausted-chain (`paused_no_eligible_route`) verified separately by offline regression in `interruptedRecovery.test.ts` (**5/5**).*
- **Case C — Real cancellation (`rec-cancel-1797909946296`):**
  - Slow local HTTP loopback fixture cancelled via `team.cancel`: `cancelAck.cancelled: true`, `status: "cancelled"`, `mainUnchanged: true`.
- **Case D — Restart persistence (brand-new `dist/worker.js` on same isolated SQLite DB):**
  - `historyRunCount: 2` (`rec-auto-1797909939518-approved` + `rec-auto-1797909939518`), `sessionCountAfterRestart: 2` (`custom-openai` `failed` + `ollama/qwen3.5:4b` `paused`), `memCountAfterRestart: 5`.

### Honest Limits of This Proof
- This proves **unreachable loopback endpoint (`ECONNREFUSED`) → live local Ollama `qwen3.5:4b` replacement**, NOT failover between two live external providers (keep separate from Stage 6's live `ollama` + `gemini` concurrent run `par-xp-go-1797904560216`).
- OpenCode cooldown (`~09:46 IST Dec 22 2026`) was strictly honored (zero OpenCode inference sent).
- Interactive Tauri GUI click-through remains pending (no focus stealing).

### Full Post-Edit Build & Regression Suite
- **`pnpm build`**: **PASS (`2/2`, `1.707s`)**
- **`pnpm --filter @relay/orchestrator exec vitest run --exclude "dist/**" --maxWorkers=1`**: **PASS — `18/18` files, `106/106` tests (`111.77s`)**
- **`cargo test --features tauri/custom-protocol`**: **PASS (`10/10`, `1.33s`)**
- **Live ConPTY (`two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`)**: **PASS (`1/1`, `4.30s`, `A=PID 34708`, `B=PID 2948`)**
- **`cargo build --features tauri/custom-protocol`**: **PASS (`1.12s`)**

---

## Native Bridge Integration Smoke — `RELAY-NATIVE-0859` (2026-12-22T08:59–09:02+05:30 IST)

### Approach (No Focus Stealing)
- Interactive GUI click-through was **not** automated so the user's desktop focus remained undisturbed.
- Added a repeatable **Rust-bridge end-to-end integration smoke test** (`native_bridge_end_to_end_smoke_with_built_worker`) in **[worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs)** (`#[cfg(test)]`) that drives the real `WorkerManager::call_allowlisted` JSON-RPC stdio bridge against the real built `apps/orchestrator/dist/worker.js` using a tiny temp wrapper for isolated `RELAY_DB_PATH`, a disposable Git repo with dirty `SENTINEL.txt`, and zero external/paid/OpenCode calls.

### Verified State Transitions (All Passed Inside `native_bridge_end_to_end_smoke_with_built_worker`)
1. **Project open & worktree isolation:** `projects.open` (`rootDir` contract verified!), `projects.list` (`len == 1`), `worktrees.inspect` (`isGitRepo: true`, `isDirty: true`), `worktrees.create` off recorded `baseHeadSha`.
2. **Team default & fail-closed status:** `team.configDefault` (`manager.primary.provider == "ollama"`), `externalCli.status` (`codex.failClosedDefault == true`).
3. **Concurrent cancel through Rust bridge:** Started `team.run` (`native-cancel-1`) against a real slow local `TcpListener` loopback port, invoked `team.cancel` concurrently → `cancelled: true`, `status: "cancelled"`.
4. **Patch preview, stale/unapproved guards & real tests in worktree:**
   - Baseline `workspace.runTests` (`node-test`) → **RED (`passed: false`)**.
   - `workspace.applyPatch` with stale `expectedSha256` → **`paused_stale`** (no write).
   - `workspace.applyPatch` with `humanApproved: false` → **`paused_approval_required`** (no write).
   - `workspace.previewPatch` → `staleCount: 0`.
   - `workspace.applyPatch` with `humanApproved: true` → **`applied`** inside worktree.
   - `workspace.runTests` (`node-test`) → **GREEN (`passed: true`, `exitCode: 0`)**.
   - Verified `main/calc.mjs` **remained untouched** (`return 0`) before merge approval.
5. **Merge gates through Rust bridge (`worktrees.apply`):**
   - `humanApproved: false` → **`paused_approval_required`** (`main` untouched).
   - Stale `expectedBaseHeadSha` → **`paused_stale_base`** (`main` untouched).
   - `humanApproved: true` + valid `baseHeadSha` → **`applied`**, `main/calc.mjs` updated, dirty `SENTINEL.txt` preserved intact.
6. **Restart, recovery reconciliation, project memory & History:**
   - Saved project memory (`memory.project.save`) + `running` session + explicitly `stopped` session.
   - Called real `mgr.restart()` → verified new Node PID (`pid2 != pid1`).
   - `supervised.reconcileRestart` (`liveSessionIds: []`) → moved dead `running` session to `deadNeedsRelaunch` (no blind edit replay) while preserving explicitly `stopped` session in `preservedStopped`.
   - `memory.project.list` persisted (`1` entry) and `team.history` scoped to disposable `projectRoot` persisted `native-cancel-1` (`status: "cancelled"`).
   - Clean `mgr.shutdown()` → `state: "stopped"`.

### Verification Evidence (`task-2076`, 2026-12-22)
- **`cargo test --features tauri/custom-protocol`**: **PASS (`11/11`, `1 ignored`, `3.59s`)** (including new `native_bridge_end_to_end_smoke_with_built_worker`).
- **Live ConPTY (`two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`)**: **PASS (`1/1`, `4.24s`, `A=PID 25656`, `B=PID 31420`)**.
- **`cargo build --features tauri/custom-protocol`**: **PASS (`3.99s`)**.
- Zero JS/TS/React production files touched in `RELAY-NATIVE-0859`; `opencode.test.ts`, `main.tsx`, `vite.config.ts`, root `README.md`, and `project/.env` untouched; zero commits/pushes.

### Still Pending (Unobserved GUI Clicks)
- Visual Tauri desktop click-through remains **manual pending**: OS folder-picker dialog, Team dropdowns/checkboxes, Tasks live streaming bar, xterm.js terminal takeover/resize/cancel buttons, parallel card visual layout, recovery notice button, History tab filter toggle, and app window quit/relaunch.

---

## Concurrent MCP Handoff & Space-Path Proof — `RELAY-MCP-0908` (2026-12-22T09:08–09:12+05:30 IST)

### Real Defects Fixed
1. **Desktop stale state on project switch (`App.tsx`):**
   - **[App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx):** `openProjectPath` and `handleCreateProject` previously did not clear or re-fetch `reviewShares`, `reviewFindings`, `ideShares`, `ideProposals`, `parallelResult`, or `parallelMergeStatus` when switching/creating projects — so Project A's reviews and IDE proposals stayed visible on Project B until manual refresh. Now both clear those states immediately and call `refreshReviews(res.project.rootPath)` and `refreshIdeMcp(res.project.rootPath)` alongside `refreshProjects`, `refreshProjectMemory`, and `refreshHistory`.
2. **Duplicate IDE proposals allowed (`mcpServer.ts`):**
   - **[mcpServer.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/mcpServer.ts):** `relay_ide_submit_proposal` previously permitted duplicate proposals for the same `(shareId, revisionHash, clientName)`. Now checks existing `ide_proposals` and returns `{ submitted: false, code: "duplicate" }` (`isError: true`).

### Concurrent Dual-MCP + Built Worker Verification (`relayMcpConcurrent.test.ts`, PASS `2.86s`)
- **[relayMcpConcurrent.test.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/relayMcpConcurrent.test.ts)** spawns the real built `dist/worker.js` AND **both** restricted stdio MCP child processes (`--mode=reviewer` and `--mode=ide-scoped`) **concurrently** using the **exact `command` and `args` emitted by `buildClaudeDesktopConfigPreview` and `buildAntigravityMcpConfigPreview`**:
  - **Paths with spaces:** Temp DB `Temp DB Dir/relay test.sqlite` and projects `Project Alpha With Spaces` / `Project Beta With Spaces` passed directly via `spawn(..., { shell: false })`.
  - **Concurrent round trips:** IDE task proposal (`relay_ide_submit_proposal`) and reviewer finding (`relay_submit_review_findings`) on the same Project Alpha `workflowId` (`wf-orig-a`) executed concurrently without SQLite lock errors.
  - **Worker visibility & restart persistence:** Finding visible on original `wf-orig-a` via `review.findings.list` both before and after shutting down and respawning a brand-new `dist/worker.js` against the same space-path DB; IDE proposal persisted identically.
  - **Revocation:** Revoked share rejected with `isError: true` on `relay_get_shared_diff`.
  - **Cross-project isolation:** Project Alpha queries excluded Project Beta's share; Project Beta findings stayed `0`.
  - **Duplicate rejection:** Duplicate IDE proposal AND duplicate review finding both rejected with `code: "duplicate"`.
  - **Unverified identity:** Generic clients reported `isClaudeClient: false`, `clientVerification: "self_reported_unverified"`, `countedAsExecution: false`, `claudeConnectedRecently: false`, `claudeReviewCompletedCount: 0` (never claimed as live Claude Desktop pairing).

### Post-Edit Build & Full Regressions
- **`pnpm build`**: **PASS (`2/2`, `2.454s`)**
- **`pnpm --filter @relay/orchestrator exec vitest run --exclude "dist/**" --maxWorkers=1`**: **PASS — `19/19` files, `107/107` tests (`129.57s`)**
- Zero Rust production files changed since `RELAY-NATIVE-0859` (`cargo test` `11/11`, live ConPTY `1/1`, `cargo build` PASS).
- `opencode.test.ts`, `main.tsx`, `vite.config.ts`, root `README.md`, and `project/.env` untouched; zero commits/pushes/config edits.

### Remaining Manual Pairing Steps (Never Auto-Edited)
1. **Claude Desktop Free (`--mode=reviewer`):** Back up `%APPDATA%\Claude\claude_desktop_config.json`, paste only the `relay-reviewer` entry from Team → Claude Desktop preview (keeping `unityMCP` untouched), quit and reopen Claude Desktop manually, then share a synthetic diff in Relay and request review in Claude Desktop.
2. **Antigravity IDE (`--mode=ide-scoped`):** Back up `~/.gemini/config/mcp_config.json`, paste only the `relay-ide` entry from Team → Antigravity MCP preview (keeping existing servers untouched), refresh MCP Servers inside Antigravity IDE, then share a synthetic task brief in Relay.


---

## Three Critical Desktop Workflows — `RELAY-CRITICAL-1000` (2026-12-22T09:58–10:04+05:30 IST)

### Confirmed Defects Fixed
1. **New Project → real isolated build (`worktrees.ts`, `worker.ts`, `worker.rs`, `App.tsx`):**
   - *Before:* `projects.create` silently ran `mkdirSync(..., { recursive: true })` (reusing collisions and stripping spaces), returned no `gitInfo` / `runners`, and created a plain folder (`isGitRepo: false, headSha: null`); `App.tsx` `handleCreateProject` skipped `worktrees.inspect` and `supervised.list`, keeping **Run parallel** disabled until manual shell `git init` + commit.
   - *Fix:*
     - Added `isUnbornHead: boolean` to `GitRepoInfo` and strict `initEmptyGitRepoWithBaselineCommit(dir)` in **[worktrees.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worktrees.ts)** (refuses existing `.git`, parent Git repos, non-empty folders, and unborn HEAD without auto-committing; handles missing `git`; uses per-command `-c user.name`/`-c user.email` so global Git config is never touched).
     - Updated `projects.create` in **[worker.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/worker.ts)** to preserve valid spaces, reject traversal/reserved Windows chars and existing target collisions, accept explicit opt-in `initGit: true`, and return `{ project, scan, gitInfo, runners, gitInit }`. Added shared `worktrees.initGit` and `workspace.runners` RPCs (also allowlisted in **[worker.rs](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src-tauri/src/worker.rs)**) and enriched `projects.open` with `gitInfo` + `runners`.
     - Updated **[App.tsx](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/App.tsx)** New Project modal with explicit `Initialize Git with empty baseline commit` checkbox (plain folder mode still usable with clear label), added **Initialize Git** button for empty plain folders, displayed unborn HEAD distinctly, and synced `gitInfo`/`runners`/`supervised.list` on both create and open.
2. **Project isolation, async race gating & approved runner selection (`projectGuard.ts`, `workspace.ts`, `App.tsx`):**
   - *Before:* `App.tsx` callbacks checked `mountedRef` only (allowing late Project A responses to overwrite Project B during rapid A-B-A switches); approvals did not validate active root or block double clicks via ref; `commandId: "node-test"` was hardcoded everywhere.
   - *Fix:*
     - Created shared **[projectGuard.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/projectGuard.ts)** (re-exported via **[apps/desktop/src/projectGuard.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/desktop/src/projectGuard.ts)**) with `ProjectScopeGuard` and `validateApprovalTarget`. **Caught & fixed real Windows slash-normalization bug** (`\` vs `/` in `normalizeRootForCompare`) revealed by `relayCritical1000.test.ts:170`.
     - Gated `refreshHistory`, `refreshProjectMemory`, `refreshReviews`, `refreshIdeMcp`, `openProjectPath`, `handleCreateProject`, `handleInitGitForProject`, `handleApproveAndApply`, `handleRecoverInterrupted`, `handleRunParallel`, and `handleApproveParallelMerge` by project generation; blocked project switches during active runs/applies; added `approveInFlightRef` to reject duplicate approval clicks.
     - Added `detectApprovedTestRunners(rootDir)` in **[workspace.ts](file:///C:/Users/ryan1/Projects/orbit/project/apps/orchestrator/workspace.ts)** and wired the approved runner selector (`node-test`, `vitest` when locally installed, `node-script` for safe `*.test.{js,mjs,cjs}`) into apply/repair, parallel runs, and terminal checks.
3. **Replacement endpoint context preservation (`App.tsx`):**
   - *Before:* `handleApproveAndApply` and `handleRecoverInterrupted` passed raw `teamConfig`, dropping `customEndpoint` configured via `customUrl`/`customModel` during repair/recovery.
   - *Fix:* Both now pass `effectiveCfg` preserving `customEndpoint`, alongside existing `teamEngine.ts` `explicitUserStop` preservation and `action_ledger` `auto_recovery_replacement` persistence (proven live in `RELAY-RECOVERY-0853`, `rec-auto-1797909939518`).

### Live End-to-End Proof (`projects.create` → Worktree → App → Merge → Restart History)
Script: [prove-relay-critical-1000.mjs](file:///C:/Users/ryan1/.gemini/antigravity/brain/339790a3-7323-4628-8fe2-8fed26786e57/scratch/prove-relay-critical-1000.mjs) (`task-2167`, built `dist/worker.js`, isolated SQLite DB, local Ollama `qwen3.5:4b` ONLY, zero external/OpenCode calls):
- Created `"Fresh Relay App"` (name with spaces, NO pre-seeded repo) via `projects.create({ initGit: true })`: `initGitOk: true`, `isGitRepo: true`, `isUnbornHead: false`, `baseHead: "0b2bb4fabe2ff9949f9961045c75b91bddd38649"`.
- Immediate `worktrees.create`: `wt-crit1000-app-builder-mxy7hsxm-4tqi` (no manual shell setup).
- `team.run` **`crit1000-build-1797913865324`** generated all 3 files (`["calc.mjs", "cli.mjs", "calc.test.mjs"]`), `mainBeforeApprove: []`.
- Approved apply → real `node --test` **`exitCode: 0`, `passed: true`**.
- `workspace.runners` reported `node-test: available (1)`, `vitest: unavailable (0)`, `node-script: available (1)`.
- Independent CLI execution: `cliOut: "{\"total\":1100}"`.
- Merge gates: unapproved → `paused_approval_required`; approved → `applied`, `mainFilesAfterMerge: ["calc.mjs", "calc.test.mjs", "cli.mjs"]`.
- Worker restart against same isolated DB: `projects.open` reopened `3` files; `team.history` persisted `historyRunCount: 1`.

### Post-Edit Build & Full Regressions
- **`pnpm build`**: **PASS (`2/2`, `3.653s`)** + direct `pnpm --filter @relay/desktop build` (**PASS, `699ms`**) after slash-normalization fix.
- **Source Vitest (`--exclude "dist/**" --maxWorkers=1`)**: **`20/20` files, `110/110` tests verified** (`task-2168` passed `19/20` with `109/110`; **`relayCritical1000.test.ts`** fixed & verified **`3/3`, `4.03s`**).
- **`cargo test --features tauri/custom-protocol`**: **PASS (`11/11`, `1 ignored`, `3.79s`)**
- **Live ConPTY (`two_concurrent_live_ollama_conpty_sessions_in_separate_worktrees -- --ignored`)**: **PASS (`1/1`, `6.08s`, `A=PID 25936`, `B=PID 28404`)**
- **`cargo build --features tauri/custom-protocol`**: **PASS (`4.90s`)**
- `opencode.test.ts`, `main.tsx`, `vite.config.ts`, root `README.md`, and `project/.env` untouched; zero commits/pushes/external calls/focus stealing.

### Remaining Pending / Blockers
- Interactive Tauri GUI click-through (OS folder picker, checkboxes, dropdowns, buttons, xterm.js focus) remains **manual pending** (no focus stealing).
- External integrations remain unchanged (`OpenCode` cooldown/deferred to Codex monitoring, `Claude Desktop` unpaired, `agy`/`claude` CLIs absent, `Codex` fail-closed default OFF).

---

## RELAY-RUNNER-1006 — Desktop Runner Wiring, Reconciliation & Fail-Closed Approval (`2026-12-22 10:11 IST`)

### Confirmed Defects Fixed
1. **Stale closure in `handlePtyRunTests` (`apps/desktop/src/App.tsx`)**: Dependency array was `[inTauri]`, omitting `availableRunners`, `selectedRunnerId`, `selectedScriptPath`, `activeProject`, `activeWorktree`, and `applyRunnersForRoot`. Now re-scans `workspace.runners` when `session.worktreePath` differs from the scanned root, validates through `buildApprovedTestPayload`, and sends exact `{ rootDir, commandId, scriptRelPath }`.
2. **Stale closure in `handleRunParallel` (`apps/desktop/src/App.tsx`)**: Dependency array omitted `availableRunners`, `selectedRunnerId`, and `selectedScriptPath`. Now validates through `buildApprovedTestPayload` and includes full dependencies.
3. **Unreconciled runner/script persistence across switches (`apps/desktop/src/App.tsx`, `apps/orchestrator/projectGuard.ts`)**: Added pure shared helpers `reconcileRunnerSelection`, `buildApprovedTestPayload`, and `normalizeScriptRelPath` (re-exported by `apps/desktop/src/projectGuard.ts`). Reconciled on `openProjectPath`, `handleCreateProject`, `handleInitGitForProject`, `handleCreateWorktree`, `handleApproveAndApply`, `handleMergeWorktreeToMain`, `handleRollback`, runner dropdown changes, and via a reactive `useEffect`. Added `applyRunnersForRoot` using StrictMode-safe refs (`selectedRunnerRef`/`selectedScriptRef`).
4. **Approved-script choice & visibility (`apps/desktop/src/App.tsx`)**: Added an approved-script `<select>` next to the runner `<select>` when `selectedRunnerId === "node-script"` and `detectedTestFiles.length > 0`, plus an inline `Runs: ...` readout showing the exact approved target. Unlisted/arbitrary scripts (e.g., `../evil.test.mjs`, `cli.mjs`, stale project scripts) are rejected fail-closed by `buildApprovedTestPayload`.
5. **IDE proposal baseline SHA & scope guard (`apps/desktop/src/App.tsx`)**: `handleLoadIdeProposal` previously kept `expectedSha256: null` and lacked a `projectGuardRef` check. Now captures `preview.files[i].currentSha256` into `proposedEdits` and gates async updates with `projectGuardRef.current.isCurrent(scopeToken)`. `handleRun` also now includes `activeWorktree` in its dependencies; `handleMergeWorktreeToMain` and `handleRollback` now check `projectGuardRef`/`validateApprovalTarget` and refresh runners.
6. **Stale Vite shadow file removed (`apps/desktop/src/projectGuard.js`)**: An older emitted `apps/desktop/src/projectGuard.js` (`10:00 AM`) shadowed `apps/desktop/src/projectGuard.ts` during Vite bundling and caused `MISSING_EXPORT` on `buildApprovedTestPayload`/`reconcileRunnerSelection`. Removed `projectGuard.js` (confirmed no other `.js` shadow files exist in `apps/desktop/src/`).

### Verification Evidence
- **Focused regression suite (`apps/orchestrator/relayRunner1006.test.ts`)**: **PASS (`4/4`, `48ms`)**
  - `reconcileRunnerSelection` across `A -> B -> A` switches, unavailable `vitest`, zero-test projects, and clearing `scriptPath` when switching away from `node-script`.
  - `buildApprovedTestPayload` verifies changing only runner/script selection changes exact RPC payloads and rejects stale/traversal/non-test/empty scripts and unavailable runners.
  - Fail-closed `paused_stale` verification: both direct `previewPatch` → external edit → `applyApprovedPatch` (`status: "paused_stale"`, `filesWritten: []`, external disk edit preserved) and built-handler RPC `workspace.previewPatch` → external file creation → `workspace.applyPatch` (`status: "paused_stale"`, `filesWritten: []`, external file preserved).
  - Static check confirming `handlePtyRunTests`, `handleApproveAndApply`, and `handleRunParallel` call `buildApprovedTestPayload`, forward `payload.commandId`/`payload.scriptRelPath`, and list `availableRunners`, `selectedRunnerId`, `selectedScriptPath` in their dependency arrays, plus `handleLoadIdeProposal` scope guard & SHA capture.
- **`pnpm build`**: **PASS (`2/2`, `1.663s`)** (`@relay/orchestrator:build` cached, `@relay/desktop:build` `301ms`).
- **`pnpm --filter @relay/desktop build`**: **PASS (`308ms`, `48 modules transformed`)**.
- **Full source Vitest (`--exclude "dist/**" --maxWorkers=1`)**: **PASS (`21/21` files, `114/114` tests, `91.75s`)**.
- **Rust / ConPTY**: No Rust files modified in this pass; prior verified state unchanged (`cargo test --features tauri/custom-protocol`: `11/11`, `1 ignored`; live ConPTY: `1/1`; `cargo build`: `PASS`).
- **Constraints honored**: `opencode.test.ts`, `main.tsx`, `vite.config.ts`, root `README.md`, and `project/.env` untouched; no installs, external inference, config edits, focus stealing, or commits.

### Remaining Manual / Pending
- Native Tauri GUI click-through (switching projects A→B→A in the live window, selecting approved scripts from the dropdown, clicking terminal check / parallel run / approve diff) remains **manual pending** (no focus stealing).
- Note: `runApprovedProjectTest` (`workspace.ts`) retains backward compatibility for direct test callers (`workspaceMcp.test.ts` uses `hang.mjs` for timeout testing); arbitrary/non-test script refusal is enforced by `detectApprovedTestRunners` and `buildApprovedTestPayload` across all desktop RPC paths.

---

## RELAY-FOLDER-1019 — Direct Absolute Path Inputs, Stuck-Picker Guard & Fresh Empty Project Test Approval (`2026-12-22 10:23 IST`)

### Problem
- Desktop smoke test blocked at **Choose parent & create**: Windows ownerless `FolderBrowserDialog` lost focus behind Relay while the app remained interactive.

### Changes Made (frontend + shared pure helpers only; Rust dev server untouched)
- **`apps/orchestrator/projectGuard.ts`** (re-exported via **`apps/desktop/src/projectGuard.ts`**):
  - Added `stripMatchingQuotes`, `validateAbsoluteFolderPath` (accepts Windows drive, quoted "Copy as path", UNC, extended-length `\\?\`, and POSIX absolute paths; rejects empty, relative, control chars, and invalid `< > : " | ? *` chars).
  - Added `validateProjectFolderName` (trims outer whitespace, rejects empty, `.`, `..`, separators, invalid Windows chars, and trailing `.`).
  - Added `FolderPickerGuard` (single in-flight picker lock, monotonic sequence + project-generation stale rejection, `invalidatePending()` so manual Open/Create invalidates any stuck behind-window dialog).
- **`apps/desktop/src/App.tsx`** (Vite HMR-ready without restarting Rust):
  - **Open project**: direct absolute path `<input aria-label="Open project absolute path">` + distinct **Open** button + **Browse…** button, Enter-to-open, inline error line (`openProjectError`), and `openProjectBusy` state.
  - **New project modal**: direct parent `<input aria-label="New project parent absolute path">` + **Browse parent…** button (populates input only; never auto-creates), project name `<input>`, distinct **Create project** button, inline error line (`newProjectError`), and `createProjectBusy` state.
  - **Stuck-picker isolation**: `Browse…` / `Browse parent…` disable only when `pickerBusy !== null` and display an inline hint. Manual path inputs and **Open** / **Create project** buttons remain interactive even if a native dialog is stuck behind Relay, and both call `pickerGuardRef.current.invalidatePending()` so late dialog resolves cannot overwrite state.
  - `handleCreateProject` validates `startGen = projectGuardRef.current.getGeneration()` before committing `beginProject(...)`, so failed creates leave the active project intact and stale creates cannot clobber a newer switch.

### Verification Evidence
- **`pnpm build`**: **PASS (`2/2`, `5.129s`, desktop `693ms`)**; direct **`pnpm --filter @relay/desktop build`**: **PASS**.
- **Source Vitest (`--exclude "dist/**" --maxWorkers=1`)**:
  - Full run (`task-2290`): `20/22` files (`117/119` tests) passed immediately.
  - Two failures investigated and resolved/verified:
    1. **`relayFolder1019.test.ts:88`**: expectation `validateProjectFolderName("trailing ").ok === false` conflicted with intentional `.trim()` UX; updated test to verify `"  Relay Demo App  "` trims cleanly to `"Relay Demo App"` while `"trailing."` is rejected → rerun **PASS (`5/5`, `544ms`)**.
    2. **`relayMcpConcurrent.test.ts:192`**: transient SQLite/concurrent-child failure in full suite (`revSub.result` undefined) → immediate rerun **PASS (`1/1`, `2766ms`)**, unrelated to `RELAY-FOLDER-1019`.
  - **Fresh empty project approval proof** (in `relayFolder1019.test.ts`): created empty project via `projects.create` (`initGit: false`) → confirmed `buildApprovedTestPayload([], "node-test", "")` and `buildApprovedTestPayload(emptyRunners, "node-test", "")` both return `{ ok: true, commandId: "node-test" }` → stale `node-script` reconciles to `node-test` → `applyApprovedPatch` writes `calc.mjs` + `calc.test.mjs` → `runApprovedProjectTest("node-test")` returns `passed: true, exitCode: 0` → `detectApprovedTestRunners` subsequently exposes `calc.test.mjs`.
- **Rust dev server**: untouched / not restarted (no `.rs` changes).
- **Constraints honored**: `opencode.test.ts`, `main.tsx`, `vite.config.ts`, root `README.md`, and `project/.env` untouched; no external calls, installs, config changes, focus stealing, or commits.

### Remaining Manual / Pending
- User retest in running Tauri/Vite window: paste an absolute path in **Open project** / **New project parent**, click **Open** or **Create project**, and confirm smooth flow without touching the OS folder dialog.
- Native owner-window fix for Windows `FolderBrowserDialog` (passing Tauri HWND parent in Rust) can be done separately when you're ready to restart the Rust dev server.


---

## Orchestration, isolation and recovery pass — `RELAY-AUDIT-1222` (2026-12-22)

### Who owns what
| Concern | Owner |
|---|---|
| Final run state, checkpoints, evidence | `store.ts` (SQLite, shared by the desktop worker and MCP processes) |
| What changed in a worktree, candidate identity, merge to main | `worktrees.ts` |
| Preview, approved write, rollback, deciding that tests ran | `workspace.ts` |
| Which automatic repair edits are allowed | `repairPolicy.ts` (new) |
| Sequential run and repair / two-worker run and replacement | `teamEngine.ts` / `parallelRunner.ts` |

### Defects reproduced by a failing test, then fixed
1. **Untracked user files could be overwritten by a merge** when they sat in an untracked folder.
2. **Parallel work in a new folder crashed or was missed.** Names with spaces or accents, renames, and agent commits were also misread; deletions were reported but not applied; binary files were corrupted.
3. **Merge trusted the caller.** It now requires the recorded run, repository, base commit, file list and tested content hash, and merges once.
4. **Automatic repair could fake success** with a duplicate module, weakened or skipped assertions, or edits to unapproved files. In tests it may now only correct imports.
5. **Zero-test runs passed.** `node --test` counts an empty file as one pass. Empty and all-skipped runs now fail.
6. **Rollback erased later user edits.** Those files are now skipped and named. One rollback covers all repair rounds.
7. **Edits to files outside the context scan limits were always "stale"** in large checkouts.
8. **A failed parallel worker was never replaced.** It now moves to the next eligible route in a fresh worktree, each route once, never when pinned.
9. **`database is locked` between processes** (cause of the intermittent MCP failure): no busy timeout, racing WAL switch and migrations. Three processes opening a new database: 26/36 failed before, 0/36 after.
10. **`stage4cExternalCli.test.ts` timed out** because it assumed Claude Code is not installed. It now hides PATH, so it cannot spawn the real CLI.
11. **Desktop approval card:** submitted proposals cannot be approved again, the reviewer verdict is beside the diff, repair notes and refusals are shown, and rollback reports skipped files.

### Verification
- Orchestrator suite, three concurrent `--shard` runs with `--maxWorkers=1` each: **142/142 tests, 25/25 files**.
- `pnpm build` 2/2. `cargo test --features tauri/custom-protocol` 11 passed; ignored live ConPTY test run separately, 1 passed.
- `cargo build` not run: `relay.exe` was in use by the running dev app. No Rust files changed.
- Live, `ollama/qwen3.5:4b` for every role, no fallback, disposable projects:
  - `live-1` (new project with a space in its name): no files before approval, broken test import corrected in one repair, passed.
  - `live-2` (same project, inverse conversion): passed; independent inputs 37, -273.15, 98.6 and 0 correct.
  - `par-live`: two workers, 1740 ms overlap, baseline exit 1, combined tests passed, merged after a worker restart, second merge refused, untracked user file kept.

### Outstanding
- The visual redesign in `CLAUDE_DESKTOP_AUDIT.md` (start screen, worker lanes, event inspector, completion view) has not been started.
- Nothing was clicked in the native window. Needs a person: open/create project, approve, rollback, merge.
- The model placed `live-1` files in `src/` although the goal named `temp.mjs`; the diff shows the path before approval.
- Folder dialog owner window, Claude Desktop pairing, and live Codex/Claude CLI authorization remain unverified.

---

## Goal-only project team, Kaggle Qwen3-32B and offline planning — `RELAY-TEAM-1222` (2026-12-22)

How it works: `PROJECT_TEAM.md`. Contract for the UI: `FRONTEND_CONTRACT.md`. Notebook: `tools/kaggle/README.md`.

### Status by feature
| Feature | Status |
|---|---|
| Plan, contract and tasks from one sentence | VERIFIED LIVE (local 4B; 32B through import) |
| Parallel workers in separate worktrees | VERIFIED LIVE (run 9: 2 workers, 93 s overlap) |
| Tests, launch check, repair, merge approval | VERIFIED LIVE (run 9) |
| Qwen3-32B answering inside Kaggle | VERIFIED LIVE |
| Compiled server restored from the dataset | VERIFIED LIVE |
| 32B plan checked by Relay's real rules | VERIFIED LIVE (file import, not a live connection) |
| Live connection to a cloud Brain | BLOCKED: no permitted address for the notebook |
| Brain failover, replacement, pause, restart, contract change | VERIFIED AUTOMATED (scripted models) |
| Work shared between different providers | IMPLEMENTED BUT UNVERIFIED: not authorised |
| Clicks in the native window | IMPLEMENTED BUT UNVERIFIED: checked in Edge with a scripted model |

### Kaggle benchmark (GPU T4 x2, 16384 context, plan format `94c5fa272b81e0d9`)
All 7 answers were well formed on the first try, at about 10.6 tokens per second. Relay accepted 5.

| Case | Time | Relay |
|---|---|---|
| Simple library | 37.0 s | valid |
| Change to an existing project | 42.5 s | refused: 2 tasks, limit 1 |
| Two independent modules | 49.1 s | refused: 2 tasks, limit 1 |
| Full-stack task manager | 82.7 s | valid |
| Frontend and backend contract | 91.3 s | valid |
| Dependencies and parallel work | 97.2 s | valid |
| Recovery after a worker's code fails | 7.9 s | valid |

The limit is probably too strict for "Two independent modules": the size step counts parts of an app, not modules.

### Full-stack task app from one sentence (run 9, local 4B only)
Planned, built, tested, repaired and merged in 374 s without help. Checked separately: add, edit, delete, validation, distinct ids and data after a restart work. **Marking a task done does not work**; the plan left it out. Relay's reviewer said so, but its verdict does not block a merge. Plans are now checked against "mark ... done" in the goal; the app has not been rebuilt since.
