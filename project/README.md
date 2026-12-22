# Relay

Relay helps developers resume interrupted AI coding workflows across tools and verify changes with independent deterministic tests.

## Team Members

| Member | Name |
|---|---|
| Member 1 | Ryan David Dsouza |
| Member 2 | Kevin John Lewis |
| Member 3 | Dhanush Manu |
| Member 4 | Nihash Leon |

## What runs today (Stages 0–7 implemented locally)

- **Stage 1 — Connect**: Tauri Rust host spawns and manages a Node.js TypeScript worker over JSON-RPC stdio, runs safe PATH discovery (including Windows `.cmd` shims) for OpenCode, Codex, `agy`, Ollama, and Claude CLI, and distinguishes Claude Desktop and Antigravity IDE separately.
- **Stage 2 / 2.5 — Local & Free-Route Review**:
  - **Ollama loopback chat** (`http://127.0.0.1:11434`, preferred installed model `qwen3.5:4b`) with incremental NDJSON streaming, follow-up sessions, timeout, cancel, and secret redaction. No model downloads or non-loopback hosts.
  - **OpenCode CLI** adapter resolving Windows npm `.cmd` shims directly to `opencode.exe` (`shell: false`), allowing only explicitly free `opencode/*-free` zero-cost models, isolating runs in a disposable temp dir with deny-all tool permissions, and classifying explicit quota exhaustion vs auth failure vs unknown timeout. *(Note: OpenCode free-tier quotas were previously exhausted/timed out; Relay does not auto-retry them.)*
  - **Codex CLI**, **Claude Code CLI**, **Claude Desktop Free (assisted/MCP later)**, and **`agy`** are reported honestly with their availability reasons.
- **Stage 3 — Durable State**: Built-in `node:sqlite` (`DatabaseSync`, WAL mode) stores sessions, redacted message memory, workflows, checkpoints, idempotency/action ledger, verification evidence, and redacted event logs (default `%LOCALAPPDATA%\Relay\relay.sqlite`, override with `RELAY_DB_PATH`).
- **Stage 4 — Zero-Spend Failover**: User-approved failover from OpenCode to local Ollama with explicit redacted context preview, visible `[SIMULATED]` outage options (quota / worker / timeout), bounded retries, duplicate-review prevention, and safe pauses on stale git diff or unresolved pending side effects.
- **Stage 5 — Trusted Deterministic Verification**: Evaluates shipping-policy integer-cents fixtures (`(5000,0)=>true`, `(4999,0)=>false`, `(6000,1500)=>false`, `(5000,5000)=>false`, `(9999,4999)=>true`) via a strict zero-`eval` expression parser (never executes arbitrary model code), catches false success claims, runs bounded correction loops, and blocks deploy/push/destructive actions behind a human approval gate.
- **Stage 6 — Visual Workflow**: Responsive React Flow (`@xyflow/react`) canvas tied to actual run state, editable node priority/provider/retries, live run timeline, verification evidence table, and secondary diagnostics tab.
- **Stage 7 — Prompt to Workflow Drafts**: Zod-validated workflow drafts rejecting unknown tools, unbounded cycles, and OpenRouter. Includes keyless manual template, keyless local Ollama Qwen adapter, and unconfigured Gemini Flash / Groq GPT-OSS 120B adapter specs for later user opt-in setup.

## Windows development setup

Install Git, Node.js (tested with `26.13.1`, includes `node:sqlite`), pnpm `11.25.0`, stable Rust for `x86_64-pc-windows-msvc`, WebView2, and Visual Studio C++ x64/x86 tools with a Windows SDK. From the repository root:

```powershell
Set-Location project
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm desktop
```

For native compile/tests without opening a window:

```powershell
cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --features tauri/custom-protocol
```

To use live local Ollama chat/failover, start Ollama locally and confirm `qwen3.5:4b` is installed (`http://127.0.0.1:11434/api/tags`). Relay never downloads models or reads credentials.

## Development guide

- [Stages and exit tests](docs/ROADMAP.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Design decisions](docs/DECISIONS.md)
- [Progress and verification evidence](docs/PROGRESS.md)
- [QA checklist and demo walkthrough](docs/QA_CHECKLIST.md)
- [Mentoring log](docs/MENTORING.md)

The root README belongs to ORBIT. Keep team code inside `project/`. Never include credentials or private session exports.
