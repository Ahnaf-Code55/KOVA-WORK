<div align="center">
  <img src="docs/kova-logo.png" alt="KOVA WORK Logo" width="96" />

  <h1>KOVA WORK</h1>

  <img src="docs/kova-banner-v2.svg" alt="KOVA WORK — Native Rust Multi-Agent Harness" width="100%" />

  <br /><br />

  <p>
    <img alt="Version" src="https://img.shields.io/badge/RELEASE-v0.9.1-f5b727?style=for-the-badge&labelColor=0f1115" />
    <img alt="Rust" src="https://img.shields.io/badge/BACKEND-RUST%20%2F%20TAURI%20v2-ea8a00?style=for-the-badge&logo=rust&logoColor=white&labelColor=0f1115" />
    <img alt="MCP" src="https://img.shields.io/badge/MCP-ox--ctx%20STDIO-3b82f6?style=for-the-badge&labelColor=0f1115" />
    <img alt="Tests" src="https://img.shields.io/badge/TESTS-252%20RUST%20%7C%20321%20UI-16a34a?style=for-the-badge&labelColor=0f1115" />
    <img alt="License" src="https://img.shields.io/badge/LICENSE-MIT-64748b?style=for-the-badge&labelColor=0f1115" />
  </p>

  <p>
    <strong>Built by <a href="https://github.com/OQVIAN-GROUP">Oqvian Group</a></strong> · Worktree-isolated agent swarms · Prefix-stable repo maps · Zero-bloat Rust core
  </p>
</div>

<img src="docs/kova-divider.svg" width="100%" alt="" />

## Architecture

| Layer | Stack | What it owns |
| --- | --- | --- |
| **Core & Harness** | **Rust / Tauri v2** (`src-tauri/`) | 20 native modules, SQLite WAL, `portable-pty`, HTTP webhooks & relay, `0o600` atomic writes |
| **Context Runtime** | **`ox-ctx` MCP binary** (`src-tauri/src/bin/ox-ctx.rs`) | Prefix-stable Repo Map, ANSI-stripping Log Trimmer, symlink-safe File Slicer, Symbol Search |
| **Workspace UI** | **React + TypeScript** (`frontend-upgrade/`) | *AiTeam, EmployeeOverview, MeetingRoom, People, Tasks* |
| **API Contract** | **[`docs/BACKEND-API.md`](docs/BACKEND-API.md)** | Typed IPC contract between Rust backend and frontend |

<img src="docs/kova-divider.svg" width="100%" alt="" />

## Core Capabilities (`v0.9.0`)

- **Token-Saving `ox-ctx` MCP Server** — one-click install for **Claude Code, Codex, Cursor, Gemini CLI, and OpenCode** (`ox-ctx --install <host>`, creates `.ox-bak` backup).
- **Closed-Loop Agent Harness** — git worktree isolation (`.ox-worktrees/<task>`), trusted-repo verification gates (60s timeout), normalized file-ownership leases, loop/thrashing detector, turn/cost budgets, typed handoff packets, checkpoints & instant rollback (`checkpoint.rs`), and auto-runner (`runner.rs`).
- **Isolated Workspaces** — strict `Company` vs `Personal` separation across Hive, People, Messaging (with Vault-backed SMTP email), Meetings, and live token/cache-hit/cost tracking (`usage.db`).
- **Built-in Native Services** — fail-closed local HTTP webhook server (`127.0.0.1:47821`), write-only `0o600` Secret Vault with OS keychain support, append-only `audit.jsonl`, Eval/Benchmark runner, and SQLite-persisted local Shared Office relay (`127.0.0.1:48120`).
- **Cross-Platform Desktop Control** — opt-in **DeskDive** & **FreeFall** MCP support on Linux, Windows, and macOS ([`docs/DESKTOP-CONTROL.md`](docs/DESKTOP-CONTROL.md)).

<img src="docs/kova-divider.svg" width="100%" alt="" />

## Quick Start

```bash
# 1. Verify Rust backend + build standalone ox-ctx MCP binary
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
cargo build --manifest-path src-tauri/Cargo.toml --bin ox-ctx

# 2. Register ox-ctx in your AI CLI (preserves existing servers)
./src-tauri/target/debug/ox-ctx --install claude   # or: codex | cursor | gemini | opencode

# 3. Preview the upgraded React UI
cd frontend-upgrade && npm ci && npm run dev
```

<img src="docs/kova-divider.svg" width="100%" alt="" />

## Team Lanes

| Area | Path | Owner |
| --- | --- | --- |
| Rust backend & harness | `src-tauri/`, `docs/BACKEND-API.md` | Backend (`Ahnaf-Code55`) |
| Frontend UI & Security | `frontend-upgrade/`, `SECURITY.md` | Frontend & Security (`TRahman2414`) |
| Frontend UI | `frontend-upgrade/` | Frontend (`rahat010122`) |
| Skills, Evals & Automations | `skills/`, `evals/`, `automations/` | Lab & Automations (`hsaif2208-a11y`) |

> **New here?** Read **[`docs/TEAM-ONBOARDING.md`](docs/TEAM-ONBOARDING.md)** for the full stack, day-1 setup, ports, and workflow in 2 minutes.

<div align="center">
  <img src="docs/kova-logo-v2.png" alt="KOVA AGENT" width="44" />
  <br />
  <sub>Source-Available (Pre-Launch) License — see <a href="LICENSE">LICENSE</a></sub>
</div>
