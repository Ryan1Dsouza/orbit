# Design decisions

- Use a pnpm and Turborepo workspace with TypeScript and Rust.
- Keep project state local with SQLite, FTS5, sqlite-vec and Git.
- Start with CLI adapters and add ACP, MCP and supported provider APIs.
- Allow ordered fallback only across eligible providers with approved data access.
- Require independent evidence before marking a task verified.
