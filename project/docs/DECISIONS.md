# Relay design decisions

These are selections and scope boundaries, not a claim that every dependency is already installed. See [build stages](ROADMAP.md) for the implementation order.

| # | Decision | Selected approach |
|---|---|---|
| 1 | Desktop | Tauri, Windows first |
| 2 | Frontend | React and TypeScript |
| 3 | Backend | Rust for native operations, Node.js with TypeScript for orchestration |
| 4 | Engine | LangGraph.js with Relay policies, evidence and recovery |
| 5 | Intelligence | Deterministic rules plus optional cloud or local supervision |
| 6 | Local runtime | Adapter interface, Ollama first, compatible endpoints later |
| 7 | Models | Live Gemini Flash, Groq GPT-OSS 120B fallback subject to access. Optional Qwen 3 4B. Benchmark Qwen 3 32B on Kaggle and 14B on Colab separately. No OpenRouter |
| 8 | Model SDK | Vercel AI SDK plus native adapters |
| 9 | Storage | SQLite, FTS5, sqlite-vec and Git |
| 10 | Embeddings | Local BGE-small-en-v1.5, optional Qwen3 Embedding 0.6B or opt-in Gemini |
| 11 | Protocols | CLI, ACP, MCP, HTTP APIs and later A2A. Assisted transfer for unsupported applications |
| 12 | Workflow authoring | React Flow plus natural-language drafts with explicit preview |
| 13 | Isolation | Git worktrees, enforced OS restrictions and optional Docker. Worktrees alone do not sandbox execution |
| 14 | Context | Tree-sitter, keyword and vector search, Git diff, incremental indexing and token budgets. Later LSP and relationship graphs |
| 15 | Verification | Independent tests, review and human approval. Report claims separately from verified outcomes |
| 16 | Recovery | Checkpoints, event history, bounded retries, circuit breakers and action reconciliation |
| 17 | Security | OS credential store, official sign-in, scoped access, secret detection and redacted events |
| 18 | Design | shadcn/ui, Tailwind, Radix, Motion, Lucide, Recharts, Monaco, resizable panels and Sonner as needed |
| 19 | UI state | Zustand and TanStack Query |
| 20 | Transport | Tauri IPC, JSON-RPC over stdio, validated streamed events |
| 21 | Workspace | pnpm, Turborepo, Cargo, Vite and GitHub |
| 22 | Testing | Vitest, Cargo tests, React Testing Library, Playwright, Tauri WebDriver, Promptfoo, mocks and failure injection |
| 23 | Extensions | Built-in and declarative adapters, TypeScript interface, later isolated third-party plugins |
| 24 | Observability | Local SQLite events, OpenTelemetry and opt-in Langfuse |
| 25 | Distribution | Windows installer first, signed updater and optional portable builds later |
| 26 | Integrations | OpenCode, Codex and Antigravity targets. Claude Desktop MCP experiment and compatible API routes |
| 27 | Interfaces | Desktop, CLI, MCP and eventually IDE extensions |
| 28 | Discovery | Automatic detection plus guided setup. Distinguish installation, sign-in and tested access |
| 29 | Context cost | Budgeting, compression, retrieval, deltas, caching and deduplication |
| 30 | Accounts | Local first, no mandatory account. Export and optional sync later |
| 31 | Autonomy | Advisory, assisted, autonomous and custom, bounded by role and action permissions |
| 32 | Demo | Team creation, delegation, interrupted task, recovery and verified correction |
| 33 | MVP | Prioritize a working recovery demo. Defer broad integrations if the critical path is at risk |
| 34 | Timing | ORBIT deadline December 22, 2026 at 3 PM IST |
| 35 | Delivery | Build and test complete features incrementally |
| 36 | Repository | Official shared ORBIT fork under project/, superseding the initial private repository plan |
