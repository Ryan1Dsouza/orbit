# Relay

Relay helps developers resume interrupted AI coding workflows across tools and verify completed work against real tests.

## Status

This is the ORBIT team project scaffold. The desktop application is not runnable yet.

## First milestone

Detect an available coding agent, run a review in a disposable workspace and show its result. Then save a checkpoint and resume a pending test through a second agent.

## Repository guide

- apps/desktop contains the Tauri and React interface.
- apps/orchestrator hosts the Node.js workflow engine.
- packages and crates hold shared TypeScript and Rust modules.
- benchmarks and tests hold model comparisons and recovery scenarios.
- [Architecture](docs/ARCHITECTURE.md), [decisions](docs/DECISIONS.md), [roadmap](docs/ROADMAP.md) and [mentoring notes](docs/MENTORING.md) track the design.
