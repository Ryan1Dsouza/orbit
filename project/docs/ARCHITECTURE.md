# Architecture

React Flow sends validated commands through Tauri IPC to Rust. Rust manages local processes and exchanges JSON-RPC messages over standard input and output with a Node.js sidecar.

LangGraph.js schedules steps. Relay checks permissions, records intended actions in SQLite and reconciles the Git working tree before retrying interrupted steps. A model can propose a route. The engine enforces it.

A successful run includes the tested revision, command, exit status and remaining unverified claims.
