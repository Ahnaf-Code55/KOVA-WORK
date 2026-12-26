# KOVA AGENT v0.9.1

Current release: **`v0.9.1`**
Repository: https://github.com/OQVIAN-GROUP/KOVA-WORK

## What Improved in v0.9.1 (Linux & Windows)

- **Always-Full Tool Engine & Reliability:** every turn mounts full tool access (`web_search`, `web_fetch`, browser, git, repo tools); `max_tokens` raised to `32768` for reasoning models and large `write_file` calls; safe JSON repair fallback for malformed tool arguments.
- **Native Instruction & Skill Loading:** auto-discovers `SKILL.md` with progressive disclosure (`@skill:<id>` or word match), auto-loads global `~/.kova/{SOUL,USER,MEMORY,TOOLS}.md` and repo `{KOVA,AGENTS,CLAUDE,GEMINI}.md` (symlink-safe, untrusted-data framed), and injects `Environment:` (`Working directory`, `Platform`, `Current UTC time`).
- **Built-in Browser, Persistence & CPU:** wired `kova-browser` to agent browser tools, persisted last model & last selected folder across restarts, enforced `autoMemory`/`mcpBinding`/`pluginsSkills` capability toggles in Rust, removed Home snow/snowman & idle WebGL2 loop, reused active chat sessions on follow-ups, borderless/arrowless `Steps` label, and inline `t/s · tok` readout.

## What Improved from v0.8.15 → v0.9.0 (Numbers + Words)

```text
╔══════════════════════════════════════════════════════════════════════════════╗
║  KOVA AGENT / KOVA WORK v0.9.0 — Autonomous Engine, Browser & Ecosystem     ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  • TESTS & RELIABILITY: 167 → 252 Rust tests (+85), 193 → 295 UI tests      ║
║    (+102), +9 Chromium extension unit tests. Strict clippy 0 warnings.       ║
║                                                                              ║
║  • NATIVE RUST ENGINE: 26 providers, SHA-256 event log & FTS5 memory         ║
║    Direct autonomous tool-calling loop in Rust with SSE streaming, 3-tier    ║
║    Lean tool routing (0 tools chat / 4 coding / 19+ full), dynamic MCP       ║
║    mounting, LSP diagnostics, auto-learning memory, and loopback daemon      ║
║    on 127.0.0.1:48129.                                                       ║
║                                                                              ║
║  • CHROMIUM COMPANION v0.2.0: Side Panel & live browser bridge               ║
║    Docked MV3 Side Panel with streaming responses, Live control toggle,      ║
║    session-memory-only bearer auth, and browser_tabs / browser_snapshot /    ║
║    approval-gated browser_action tools over authenticated loopback (48129).  ║
║                                                                              ║
║  • 43 BRANDED CONNECTORS + ANYTHINGMCP GATEWAY + LIVE MCP REGISTRY           ║
║    Offline inline SVG brand marks, live registry.modelcontextprotocol.io     ║
║    search, and AnythingMCP Cloud & local Docker loopback gateway cards       ║
║    (1,018+ external connectors with zero bundled AGPL code).                 ║
║                                                                              ║
║  • KOVA WORK DESKTOP EXPERIENCE: flat Bento UI, Kits & embedded Browser      ║
║    Full-screen borderless Markdown output, interactive kova-ui cards, Kits   ║
║    Canvas diff, embedded Tauri child webview Browser, resizable drawer       ║
║    clamped to min(52vw, 720px), SQLite session recovery, feather splash,     ║
║    and toggleable low-CPU Home snow with interactive snowman.                ║
║                                                                              ║
║  • RESILIENCE & UX FIXES: smarter breakers, / & @ commands, search brake     ║
║    Config/auth errors (missing keys, HTTP 400/401/403/404) and max-turns     ║
║    never trip provider breakers; inline Reset breaker & retry; immediate /   ║
║    commands & caret-aware @ mentions; web_search HTTP status check + loop    ║
║    brake; right-aligned model picker; clean user bubbles.                    ║
╚══════════════════════════════════════════════════════════════════════════════╝
```

### Numbers Summary (`v0.8.15` → `v0.9.0`)

| Metric | v0.8.15 | v0.9.0 | What Improved |
| --- | ---: | ---: | --- |
| Rust unit tests (lib + `ox-ctx`) | 167 (`164 + 3`) | **252 (`249 + 3`)** | **+85 tests** covering engine loops, SSRF, prompt-injection delimiters, breaker locking, relay/daemon/webhooks/MCP |
| Frontend tests (`node --test`) | 193 | **295** | **+102 tests** covering RouterConfig schema, polling races, anchored hints, sessionTurns caps & connectors |
| Extension unit tests (`node --test`) | 0 | **9** | Backoff progression, strict loopback URL, query redaction, delimiters & `dom_action` `ok` propagation |
| Curated MCP connectors | — | **43 + Live Registry** | Offline SVG brand logos, live MCP Registry search, AnythingMCP Cloud & Local gateways |
| Chromium MV3 extension | — | **v0.2.0** | Side Panel + live loopback bridge (`127.0.0.1:48129`) + 3 AI browser tools |
| Native release installers | 6 assets | **Building via CI** | Linux (`.AppImage`/`.deb`/`.rpm`), Windows (`.exe`/`.msi`), macOS (`.dmg`) published on tag `v0.9.0` |

### Highlights
- **Engine & Daemon (`src-tauri/`):** autonomous Rust tool-calling loop across 26 built-in providers (`agent_engine.rs`), SHA-256 hash-chained event logs + SQLite FTS5 memory (`agent_store.rs`), 3-tier Lean tool routing wired to **Settings → Capabilities → Tool access**, file tools (`read`/`write`/`edit`/`move`/`delete`/`create_dir`), `web_search` + SSRF-safe `web_fetch` (with honest HTTP status handling and 2-failure loop brake), function-level code graph (`context::ox_function_edges`, PR `#259`), embedded native Browser child webview (`browser.rs`), loopback HTTP daemon on `127.0.0.1:48129` (`daemon.rs`), and authenticated extension bridge (`GET /v1/extension/poll`, `POST /v1/extension/result`).
- **Chromium Companion (`browser-extension/`):** MV3 v0.2.0 Side Panel (`sidepanel.html`), quick chips (`Summarize`, `Extract table`, `Find issues`), `Live control` toggle, memory-only bearer token (`chrome.storage.session`), loopback-only validation, and camelCase `POST /v1/runs`.
- **UI & Connectors (`frontend-upgrade/`):** flat matte Bento **KOVA WORK** interface, borderless Markdown output, `KovaThinking` beacon, `KovaUiCard` interactive widgets, Kits `Preview | Edit | Diff` Canvas, persistent chat turns with SQLite recovery, custom system prompt & `.md` import, simplified account menu (**Settings**, **Profile**, **Help**, **Contact us**), **43** branded MCP connectors + **Live Registry** + **AnythingMCP Cloud / Local** gateway cards, right-aligned model picker, instant `/` slash commands, and caret-aware `@` mentions with clean chat bubbles.
- **Reliability & Security:** config/auth errors (`Missing Vault API key`, HTTP `400`/`401`/`403`/`404`) and `reached max turns` no longer trip provider circuit breakers; inline **Reset breaker & retry** and **Open Settings** actions; `frame-src 'none'` and `capabilities/default.json` limited to `["main"]`; zero bundled AGPL code.

## v0.9.0 (v2 hotfix) — Wave 1 Reliability & Security Hardening
- **Engine & Governor (`agent_engine.rs`, `governor.rs`):** hard loop/thrashing/edit-oscillation brakes across Gemini/Anthropic/OpenAI (`3` identical calls, `3` consecutive tool failures, `A→B→A` file-hash oscillation, `16` tool calls/turn cap, per-tool cancel check); cumulative `250k` token cap + fail-closed `budgets.json` + `256 KB` message compaction; killable active `Child` on cancel + wall-clock timeouts + streaming caps; `BREAKER_FILE_LOCK` + canonical lowercase IDs + single-probe `HalfOpen` lease; fixed false-success `run_command`/`lsp_diagnostics`/`git_status_diff` auto-learning; SSRF hardening (`to_ipv4_mapped`, NAT64, 6to4, `0.0.0.0/8`, ports `80`/`443`, `--max-redirs 0`, `--resolve` IP pinning, HTTP `202` soft-block rejection, sandboxed `renderJs`, UTF-8 `parse_ddg_results` fix); `<untrusted_external_data>` delimiters + post-untrusted approval gating on `memory_save` and `browser_action`.
- **Loopback Services & MCP (`agent_exec.rs`, `relay.rs`, `daemon.rs`, `webhooks.rs`, `extensions.rs`):** `should_trip_direct_breaker` + SSE error / empty-200 rejection + curl connect/stall timeouts + bounded thread joins in `agent_exec.rs`; `Host`/`Origin` DNS-rebinding defense + empty-token fail-closed + `Transfer-Encoding` rejection + `MAX_HEADERS` + per-IP rate limits + 64 KB webhook cap + bounded `8`-worker pools in `relay.rs`/`daemon.rs`/`webhooks.rs`; `ExtBridge` TTL + `Condvar` wakeup + `Bypass` rejection on daemon; `result.isError`, `--proto-redir =https`, capped stdio/HTTPS MCP reads, and registry sanitization in `extensions.rs`.
- **UI & Extension (`frontend-upgrade/`, `browser-extension/`):** fixed Governor Smart Model Router array schema & `{ config }` write; atomic `activeRun` + `startSeqRef` + recursive `setTimeout` polling + unmount/switch cancel + `/clear` fix + Vault/Models `Open Settings` routing; write-time `toolCalls` cap & `'running'→'error'` persistence + orphan pruning; anchored `stripContextHints` + re-expanding `expandAtMentions` + model-search arrow keys + UTF-8 prompt limit + RelayChat trust-state reset & live merge; MV3 extension exponential backoff + `chrome.alarms` + `AbortSignal.timeout` + `liveControl: false` default + `dom_action` `ok` propagation + password-fill block + query redaction + `<untrusted_browser_data>` framing.

## Verification
- Rust unit tests: `cargo test --manifest-path src-tauri/Cargo.toml -- --quiet` → **249 passed** (lib) + **`ox-ctx` 3/3** (**252/252**).
- Clippy: `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings` → **0 warnings**.
- Frontend unit tests: `npm --prefix frontend-upgrade test` → **295/295 passed**.
- Extension unit tests: `node --test browser-extension/extension.test.mjs` → **9/9 passed**.
- Frontend production build: `npm --prefix frontend-upgrade run build` → **passed (`616` modules, `dist/index.html` intact)**.
- Native binary build: `cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` → **passed**.
- Release links: `npm run check:links` consistent at **v0.9.0**.
