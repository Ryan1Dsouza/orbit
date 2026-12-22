# Relay QA Checklist & Demo Walkthrough (Stage 8)

Use this checklist before recording or presenting the ORBIT ’26 demo. All demo inputs are synthetic and disposable; no repository files or credentials are required.

## 1. Automated offline checks (from `project/`)

- [ ] `pnpm build` passes for `@relay/orchestrator` and `@relay/desktop`
- [ ] `pnpm test` passes all unique Vitest suites (no `dist/` duplication)
- [ ] `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol` passes cleanly
- [ ] `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol` passes all unit tests

## 2. Live desktop smoke test (`pnpm desktop` from `project/`)

- [ ] **Stage 1 — Connect**: Window opens showing app version (`Desktop connected · v0.1.0`), active Node worker PID, and honest PATH discovery in the **Diagnostics** tab (`opencode`, `codex`, `ollama` detected; `agy` and `claude-cli` missing; `Antigravity IDE` and `Claude Desktop` listed separately).
- [ ] **Worker lifecycle**: Click **Restart worker** — PID updates and scan completes. Closing the window stops the Node worker process cleanly.
- [ ] **Stage 2.5 — Ollama loopback**: Start local Ollama (`127.0.0.1:11434`). Click **Refresh & probe**. Confirm Ollama shows `reachable` with `qwen3.5:4b`, while OpenCode honestly shows its prior quota/timeout status (no auto-retry).
- [ ] **Stage 2.5 — Local streaming chat**: In **Chat & Routes**, pick Ollama + `qwen3.5:4b`, click **Load shipping review** → **Send prompt**, verify streamed output. Click **Load follow-up (same session)** → **Send prompt**. Verify **Cancel** aborts an in-flight stream cleanly.
- [ ] **Stage 3 — SQLite durability**: Close and reopen Relay. Confirm **SQLite Ledger** badge retains checkpoints/actions/evidence counts from `%LOCALAPPDATA%\Relay\relay.sqlite`.
- [ ] **Stage 4 — Failover & safety guards**:
  - Start with an unused fixture and confirm **Approve local Ollama for this run** is unchecked. Run without approval and check for `paused_awaiting_failover_approval` and a visible Context Preview.
  - Check **Simulate pending side effect** and run → pauses at `paused_pending_side_effect` (no blind retry). Click **Reconcile pending action** to clear.
  - Check **Simulate stale git diff** and run → pauses at `paused_stale_git`.
  - Clear pause guards and select simulated quota exhaustion. Review the destination and check **Approve local Ollama for this run**. Run the workflow and confirm approval clears. Run again to check that the ledger reuses the completed review without sending another prompt.
  - Confirm a graph edit, a change to live mode, or a provider refresh clears consent. **Reset controls** should also disable live mode.
- [ ] **Stage 5 — Deterministic verifier & deploy gate**:
  - Open **Verify & Gates** with the default buggy snippet claiming *"All tests pass and bug is fixed!"* → fails and flags `FALSE SUCCESS CLAIM CAUGHT`.
  - Click **Load passing fix** and run → `5/5` canonical integer-cents cases pass (`executedArbitraryCode: false`).
  - Keep `deploy to production` in Requested Action → blocked with `human_approval_required`.
- [ ] **Stage 6 — React Flow canvas**: Verify nodes color-code from actual run status (`completed`, `failed`, `paused`, `skipped`, `blocked`). Click a node to edit label/priority/provider/retries in the inspector, then click **Run workflow** and confirm the timeline uses your edited label/retry/correction settings.
- [ ] **Stage 5/6 — Assisted Handoff tab**: Confirm `ollama-local` is labeled `automated_local` while `claude-desktop-free`, `claude-code-cli`, `antigravity-ide`, and `codex-cli` are labeled `manual_assisted`. Export a redacted brief for Claude Desktop Free (verify read-only MCP preview says *not registered globally*), paste a fix back, and verify it records cleanly into SQLite even on a fresh database.
- [ ] **Stage 7 — Prompt to workflow drafts**:
  - Open **Draft Graph** with **Manual template** → generates validated graph and **Apply draft to canvas** updates React Flow.
  - Select **Gemini Flash** or **Groq GPT-OSS 120B** → confirm the boolean key-presence badge (`key present (billing unconfirmed)` or `not configured`) and **Cloud billing notice** appear with zero key contents displayed. Only click **Generate validated draft** after confirming free-tier billing on your provider dashboard.
  - With local Ollama running, test **Local Ollama qwen3.5:4b** draft generation (rejected automatically if invalid JSON/cycles/unknown tools/OpenRouter).

## 3. Recommended 2-minute demo walkthrough

1. **Open on Workflow & Recovery**: Point out the React Flow graph (Review → Failover → Deterministic Verifier → Deploy Gate → Verified Evidence) and SQLite ledger badge.
2. **Show safe failover**: Run with `[SIMULATED]` Quota Exhausted + approved zero-spend failover to local Ollama. Point out the Context Preview (`zero repo files, zero credentials`) and bounded correction catching the buggy `"All tests pass"` claim before passing all 5 integer-cents fixtures.
3. **Show duplicate prevention & deploy gate**: Type `deploy to production` in Requested Action and click **Run workflow** again — show that Relay **skips repeating the completed review** via the SQLite ledger and **blocks deploy** at the approval gate.
4. **Show Chat & Routes / Diagnostics**: Highlight the honest distinction between OpenCode free-tier quota exhaustion, local Ollama loopback (`qwen3.5:4b`), Codex (no verified zero-spend route), Claude Desktop Free (separate assisted/MCP later), and Antigravity IDE vs `agy`.
5. **Show Draft Graph**: Show the keyless manual template and honest unconfigured Gemini Flash / Groq GPT-OSS 120B adapters (no OpenRouter).
