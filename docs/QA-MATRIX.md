# KOVA AGENT — Cross-OS Manual QA Smoke Matrix

Single repeatable QA checklist for verifying packaged KOVA AGENT builds before a release tag. Use it alongside [`automations/E2E-SMOKE-CHECKLIST.md`](../automations/E2E-SMOKE-CHECKLIST.md) (automated/HTTP probes) and [`RELEASE-CHECKLIST.md`](../RELEASE-CHECKLIST.md).

Status values: **PASS**, **FAIL**, **PARTIAL**, **NOT RUN**, **N/A**. Record the OS, version tag, commit, date, and real notes — never mark an item PASS without doing it.

## Release under test

| Field | Value |
| --- | --- |
| Version tag | `v0.8.13` |
| Commit | `d309a6cce` (Linux first pass, 2026-12-25) |
| Tester | `@hsaif2208-a11y` lane (automated/CLI pass on Linux) |
| OS | Linux (CachyOS/Arch, Wayland session) |

## First-pass matrix — Linux (v0.8.13, 2026-12-25)

This first pass covers the automated/CLI verification available on the Linux workstation. Desktop-GUI interactions that need a live app window were **not** exercised in this pass and are marked `NOT RUN` for the manual sweep.

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Install / launch | Release version consistent (`npm run check:links`), app builds, packaged installer launches | **PARTIAL** | NOT RUN | NOT RUN | Linux: `npm run check:links` → `✓ release links consistent at v0.8.13`; `npm --prefix frontend-upgrade run build` and `npm --prefix frontend-upgrade test` (100/100) pass; Rust `cargo test` (70 lib tests + 3 opencode-helper tests) + clippy clean. Actual installer/GUI launch not run in this pass. |
| Workspace switching | Switch company/personal workspace, inspector data stays scoped | **PASS** (tests) | NOT RUN | NOT RUN | `workspaces::tests::default_workspaces_are_isolated`, `workspace_id_validation_blocks_traversal`, `comms::tests::workspace_queries_stay_isolated`; frontend `workspace.test.mjs`, `workspaceController.test.mjs`, `peopleRevisions.test.mjs`. GUI click-through pending. |
| Relay chat | Send message, live `relay:message` event, workspace/room isolation | **PASS** (tests) | NOT RUN | NOT RUN | `relay::tests::workspace_boundary_isolates_rooms_and_messages`, `room_isolation_and_message_validation`, `relay_auth_helpers_fail_closed`, persistence/pruning tests; frontend `relayChat.test.mjs`. Live loopback send/stream smoke pending app launch. |
| Governor | Breakers trip/cool down/recover; budget ok/warn/exceeded; CLI status | **PARTIAL** (tests) | NOT RUN | NOT RUN | `governor::tests::circuit_breaker_trips_cools_down_and_recovers`, `budget_check_returns_ok_warn_and_exceeded`, `reflection_filter_matches_domain_and_query`; frontend `governorEvals.test.mjs`. `harness_cli_status` has no unit test and was not exercised in this pass; verify CLI status manually in the app. |
| Evals | `evals_run` fixed suite, history/compare, task-suite self-check | **PASS** (CLI/tests) | NOT RUN | NOT RUN | `python3 evals/run_evals.py self-check` → `6/6 task(s) valid`; Rust `evals::tests::compare_computes_exact_deltas`; frontend `governorEvals.test.mjs`. GUI Run eval pending. |
| Checkpoints | Save/restore round trip; untracked collision guard aborts restore | **PASS** (tests) | NOT RUN | NOT RUN | `checkpoint::tests::checkpoint_restore_aborts_on_untracked_file_collision`, `checkpoint_restore_aborts_on_file_dir_conflicts_both_directions`, `checkpoint_save_list_and_restore_round_trip`, `valid_cp_id_blocks_traversal`. GUI restore confirmation pending. |
| Vault | Secret names validated; round trip with `0600` permissions; no plaintext on disk | **PASS** (tests) | NOT RUN | NOT RUN | `secrets::tests::vault_round_trip_and_unix_mode_0600`, `validates_secret_names`, `keychain_entry_keeps_no_plaintext_on_disk`. |
| Keyboard / theme | Light/dark toggle, keyboard shortcuts, command palette, focus visibility | **PARTIAL** (tests) | NOT RUN | NOT RUN | Frontend `shortcuts.test.mjs`, `palette.test.mjs`, `uiStates.test.mjs`, `storage.test.mjs` (theme persistence) pass; visual light/dark contrast and Tab-order pass in the live app pending. |

### First-pass command log (Linux, 2026-12-25)

```text
$ npm run check:links
✓ release links consistent at v0.8.13

$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 70 passed; 0 failed (lib) + 3 passed; 0 failed (opencode helper tests)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished

$ npm --prefix frontend-upgrade test
tests 100 / pass 100 / fail 0

$ npm --prefix frontend-upgrade run build
✓ built

$ python3 evals/run_evals.py self-check
self-check: 6/6 task(s) valid

$ node automations/smoke-check.mjs
summary: 1 pass, 0 fail, 5 skip (server checks skipped because the app was not running)
```

## Manual sweep checklist (all OS)

Use a fresh packaged build from the release tag and record each row in the template below.

1. **Install / launch:** install the OS package; launch from the desktop entry; confirm the window opens and shows the release version.
2. **Workspace switching:** switch between Company and Personal; confirm each screen shows workspace-scoped data and no stale state.
3. **Relay chat:** start relay if needed; send a message; confirm it appears and a live event updates; verify a second workspace does not see the room/messages.
4. **Governor:** trip a breaker / check budget status / verify CLI status labels; confirm recovery after cooldown.
5. **Evals:** run the eval suite from the Evals screen; confirm history updates and compare view renders.
6. **Checkpoints:** save a checkpoint, leave an untracked file colliding with a snapshot path, attempt restore, confirm the restore aborts and the untracked file is preserved.
7. **Vault:** add, reveal, and delete a test secret; confirm nothing leaks to logs/plaintext files.
8. **Light/dark + keyboard:** toggle theme; tab through navigation, modals, and forms; confirm focus is visible and shortcuts/palette work.

## Results template

Copy this table per OS/release when running the manual pass:

| Area | Linux | Windows | macOS | Notes / evidence |
| --- | --- | --- | --- | --- |
| Install / launch | | | | |
| Workspace switching | | | | |
| Relay chat (send/live/isolation) | | | | |
| Governor (breakers/budget/CLIs) | | | | |
| Evals | | | | |
| Checkpoints (untracked guard) | | | | |
| Vault | | | | |
| Light/dark keyboard navigation | | | | |

**Sign-off:** all rows PASS (or explicitly accepted with issue links) before tagging the release.

## Wave 2/3 live verification \u2014 Windows (v0.8.14, 2026-12-25, @hsaif2208-a11y)

Ran `automations/qa-wave-verification.mjs` against the debug app via CDP (Issues #194, #199,
#186, #181, plus Saif slices of #112/#115): **52/54 PASS**. Full evidence:
`automations/evidence/issue194-199-186-181-qa-wave.json`, narrative in
`automations/QA-WAVE-VERIFICATION.md`. `cargo test` 142+3 passed, clippy clean.

| Area | Windows result |
| --- | --- |
| Scheduler parse/next-run/due-advance (#194/#199) | PASS (14 checks; weekdays Fri->Mon 08:30 UTC, weekly +7d exact boundary) |
| BM25 reflection ranking + domain filter (#194) | PASS |
| Webhook -> job label filtering/priorities (#194) | PASS (unlabeled null, kova-auto 80, +bug 20, override honored) |
| LSP diagnostics rustc+tsc (#186) | PASS after fix (see QA wave report: verbatim-path + npx shim bugs) |
| Workspace bundle export/tamper (#186/#117 Saif slice) | PASS (6/6 tamper shapes rejected dry-run, no secret-like values in export) |
| Self-writing skills draft/write (#181) | PASS (agentskills frontmatter, overwrite refused) |
| ox_outline cache + benchmarks (#199) | PASS (2nd call cached 5/5; 91.9-97.7% byte savings; evals_benchmark_context ~151ms cold / ~79-97ms warm, trim 90.54%) |
| Offline -> reconnect (#112 Saif slice) | PASS no-stuck-UI + reconnect; FAIL explicit alert/retry UI (Rahat slice) |
| Palette keyboard-only (#115 Saif slice) | PASS Ctrl+K/type/Enter; FAIL quick-actions feature (Turjo/Rahat/Ahnaf slices, not yet built) |
| Linux / macOS | NOT RUN — no host available (tracked in #103) |

## Epic completion verification — Linux (`v0.8.14`, base `626f61c86`, 2026-12-25)

Automated/CLI pass for `#100`–`#104` and `#110` on branch `feat/epics-completion-100-110`. Live desktop GUI interaction checks, Windows packaged installer rerun, and macOS checks remain honestly marked `NOT RUN` (Windows Wave 2/3 live CDP QA `52/54` was recorded above by `@hsaif2208-a11y` in PRs `#210`, `#218`, and `#221`).

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Release consistency | `npm run check:links` + `npm audit` (root, `frontend-upgrade`, `relay`) | **PASS** | NOT RUN | NOT RUN | `✓ release links consistent at v0.8.14`; `0/0/0` npm vulnerabilities across all 3 packages. |
| Rust test & lint | `cargo test` + `cargo clippy --all-targets --no-deps -- -D warnings` | **PASS** | NOT RUN | NOT RUN | `156 passed; 0 failed` (lib) + `3 passed; 0 failed` (`ox-ctx`); `0` clippy warnings. |
| Frontend tests & build | `npm --prefix frontend-upgrade test` + `npm --prefix frontend-upgrade run build` | **PASS** | NOT RUN | NOT RUN | `183/183` passing (`0` fail); `tsc --noEmit && vite build` built in `5.24s`. |
| Swarm replay & zoom (#100) | Deterministic `seq` sorting + zoom clamp (`SWARM_ZOOM_LEVELS`) | **PASS** (tests) | NOT RUN | NOT RUN | Covered by `swarmGraph.test.mjs` and `events::origin_matrix_tests`. Live GUI click-through pending. |
| Cost flamegraph & runaway traces (#101) | Clickable drill-down + Rust/Python trace parity (`normal_session`, `runaway_loop`) | **PASS** (tests/CLI) | NOT RUN | NOT RUN | `verify_usage_traces.py`: `2/2 PASS`; Rust `committed_eval_traces_match_rust_runaway_detector` passed. |
| Relay envelope gate (#102) | Shape/marker checks, FIFO nonce replay cache, sliding-window rate limiter | **PASS** (tests) | NOT RUN | NOT RUN | Non-crypto admission gate (`relay_forward_envelope`); wire AEAD crypto remains pending standard-crate integration. |
| Self-healing BM25 parity (#104) | Python + Rust parity against `evals/reflection_cases.json` | **PASS** (tests/CLI) | NOT RUN | NOT RUN | `run_reflection_benchmark.py`: `10/10` (`100.0%` vs `0/10` baseline); Rust `bm25_hits_10_of_10_committed_reflection_benchmark_cases` passed. |
| Evals self-check | `python3 evals/run_evals.py self-check` | **PASS** | NOT RUN | NOT RUN | `6/6 task(s) valid`. |
| Live HTTP smoke | `node automations/smoke-check.mjs` | **NOT RUN** (app stopped) | PASS (earlier wave, see above) | NOT RUN | `0 pass, 0 fail, 6 skip` (app and `ox-ctx` not running on default worktree paths during CLI pass). |
| Packaged GUI launch | Clean installer launch, theme/keyboard manual sweep | **NOT RUN** | NOT RUN | NOT RUN | Pending packaged release QA host (do not tag `v0.9.0` — held). |

### Command log (Linux, `feat/epics-completion-100-110`, 2026-12-25)

```text
$ npm --prefix frontend-upgrade test
tests 183 / pass 183 / fail 0 / skipped 0

$ npm --prefix frontend-upgrade run build
✓ built in 5.24s

$ python3 evals/run_evals.py self-check
self-check: 6/6 task(s) valid

$ python3 evals/traces/verify_usage_traces.py
Result: PASS (2/2 traces matched expected alerts).

$ python3 evals/run_reflection_benchmark.py
- No-reflection baseline recall@1: 0/10 (0.0%)
- BM25 reflection recall@1: 10/10 (100.0%)

$ npm run check:links
✓ release links consistent at v0.8.14

$ npm audit (root / frontend-upgrade / relay)
{'info': 0, 'low': 0, 'moderate': 0, 'high': 0, 'critical': 0, 'total': 0}  (all 3 packages)

$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 156 passed; 0 failed (lib) + 3 passed; 0 failed (ox-ctx)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished (0 warnings)

$ node automations/smoke-check.mjs
summary: 0 pass, 0 fail, 6 skip
```

## v0.8.15 Release Candidate & Launch Readiness (`#103`, 2026-12-26)

Evidence: `automations/evidence/v0.8.15-launch-readiness.json`, GitHub Release [`v0.8.15`](https://github.com/Ahnaf-Code55/KOVA-AGENT/releases/tag/v0.8.15) (tagged `fe2f78c26`).

| Area | Check | Linux | Windows | macOS | Notes |
| --- | --- | --- | --- | --- | --- |
| Release installers | `.github/workflows/release.yml` (`51819893153`) + `check:links -- --live` | **PASS** (`.AppImage`, `.deb`, `.rpm`) | **PASS** (`x64-setup.exe`, `.msi`) | **PASS** (`aarch64.dmg` build + HTTP 200) | **6/6 live installers `HTTP 200`** (unsigned; Apple Silicon only). |
| Launch-readiness gates | `node automations/launch-readiness-check.mjs` | **PASS** (`5/5`) | NOT RUN | NOT RUN | Links, evals `6/6`, usage traces `2/2`, BM25 `10/10`, frontend security guards. |
| Dependency audit | `npm audit` (root, `frontend-upgrade`, `relay`) | **PASS** (`0/0/0`) | — | — | Zero info/low/moderate/high/critical advisories across all 3 lockfiles. |
| Rust & Windows CI | PRs `#241`, `#242`, `#244`, `#245` | **PASS** | **PASS** | NOT RUN | Both `cargo-check (ubuntu-latest)` and `cargo-check (windows-latest)` green on `main`. |
| Manual GUI sweep & `v1.0` sign-off | Packaged desktop launch/theme/keyboard + 4 teammate `GO` comments | **PENDING** | **PASS** (prior Saif wave `52/54`, `GO` posted) | **PENDING** | `v1.0` tag remains held until all 4 teammates sign `GO — <OS> @ <commit>`. |

## v0.9.0 (v2 hotfix) verification — Linux automated pass (`4036a624e`, 2026-12-27)

Linux automated/CLI verification for `#267`. Packaged installer smoke, live Windows GUI checks, and
manual desktop interactions were not available on this host and are marked `NOT RUN` — do not treat
this section as release sign-off.

| Area | Check | Linux | Windows | Notes |
| --- | --- | --- | --- | --- |
| Rust tests & lint | `cargo test` + `cargo clippy --all-targets --no-deps -- -D warnings` | **PASS** | NOT RUN (CI covers `cargo-check`) | `267 passed; 0 failed` (lib) + `3 passed` (`ox-ctx`); clippy clean. Includes #273 fallback/browser-discovery tests and #278 incomplete-stream fixtures. |
| Frontend tests & build | `npm --prefix frontend-upgrade test` + `run build` | **PASS** | NOT RUN | `321 passed; 0 failed`; `tsc --noEmit && vite build` succeeded. |
| Missing API key / breaker | Fast actionable error, **Open Settings** routes to Vault/Models, breaker not tripped | NOT RUN (live GUI) | NOT RUN | Covered by unit tests; live click-through pending desktop QA host. |
| `@web` DuckDuckGo HTTP 202 | Fallback to Wikipedia/GitHub (or Brave/Tavily/Exa with key) and loop brake | **PASS** (unit fixtures) | NOT RUN | #273: parser/fallback tests pass; loop brake stops immediately when all backends fail. Live `@web` turn pending. |
| Inline **Reset breaker & retry** | Works on an open breaker | NOT RUN (live GUI) | NOT RUN | Pending desktop QA host. |
| Chromium Companion | Loads in Chrome/Edge, Live control off, 401 pauses polling, `dom_action` miss returns `ok:false`, pairing badge | NOT RUN | NOT RUN | Pending browser/desktop QA host. |
| `/compact`, mid-thread edit/revert, Governor Smart Model Router | Load/save cleanly | NOT RUN (live GUI) | NOT RUN | Governor preview screenshots captured in #269; live Tauri IPC pending. |
| Packaged installers | Clean launch, Vault save, chat turn, shutdown | NOT RUN | NOT RUN | Pending packaged release QA host; `v0.9.0` tag remains held. |

### Command log (Linux, `origin/main` + #273/#278 branches, 2026-12-27)

```text
$ cargo test --manifest-path src-tauri/Cargo.toml
test result: ok. 267 passed; 0 failed (lib) + 3 passed; 0 failed (ox-ctx)

$ cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --no-deps -- -D warnings
Finished (0 warnings)

$ npm --prefix frontend-upgrade test
tests 321 / pass 321 / fail 0

$ npm --prefix frontend-upgrade run build
✓ built in 10.71s
```

## v0.9.2 Windows installer smoke (`#295`, 2026-12-27, @hsaif2208-a11y)

Installer smoke of the `v0.9.2` GitHub release (`tag 189d737`, published 2026-12-26) on
Windows 11 Home 10.0.26300 x64, non-elevated user session, fresh app data (existing
`%LOCALAPPDATA%\kova-agent` + WebView2 data backed up, first-run tested clean, then restored).
Evidence: `automations/evidence/issue295-windows-installer-smoke.json`,
screenshots `automations/evidence/issue295-installed-launch.png` and
`automations/evidence/issue295-chat-turn-ui.png`.

| Area | Check | Windows | Notes |
| --- | --- | --- | --- |
| Release assets | `KOVA.AGENT_0.9.1_x64-setup.exe` / `KOVA.AGENT_0.9.1_x64_en-US.msi` | **DOWNLOADED** | Both unsigned (`NotSigned`). SHA-256 `8DD98F6C…2248BB` (`.exe`) and `ACF3B251…34840D` (`.msi`). **Finding:** v0.9.2 was tagged while `tauri.conf.json` / `Cargo.toml` still say `0.9.1`, so assets, Add/Remove Programs (`DisplayVersion`) and `app_info.version` all report **0.9.1** — filed as **#305**. |
| NSIS install (`.exe`) | Silent install `/S`, shortcut, registry, uninstall `/S` | **PASS** | Exit 0 → `%LOCALAPPDATA%\KOVA AGENT` (3 files), Start-menu shortcut, uninstall entry. Uninstall exit 0 → dir/shortcut/registry removed. Installed binary PE subsystem = **2 (GUI)**, not console. |
| MSI install (`.msi`) | Silent per-machine `/qn` | **BLOCKED** (needs elevation) | Exit **1603**: per-machine MSI requires elevation; non-elevated silent run logs `MSI_LUA: Installation UI level is silent, no credential elevation is possible`. Expected, not a defect. |
| MSI install per-user | `/qn ALLUSERS=2 MSIINSTALLPERUSER=1` | **PASS** | Exit 0 → `%LOCALAPPDATA%\KOVA AGENT`; launched (`KOVA WORK` window, responding); `msiexec /x {A931B89B-…} /qn` exit 0, removed cleanly. |
| Clean first launch | Fresh app data, packaged `http://tauri.localhost/`, window, no crash | **PASS** | Window class `Tauri Window`, title `KOVA WORK`, `app_info` = `KOVA AGENT 0.9.1 / rust-tauri-v2 / windows / x86_64`. Fresh DBs + WebView2 data created. No Application event-log crashes. Cold first-run window observed within the 12 s watch window. |
| Console window on first run | Visible console-class windows during launch | **PASS** (launch) | 0 console windows during first launch and warm relaunch. **Regression found on non-launch spawn paths** — see below. |
| Vault save | `secrets_set` → `secrets_list` → `secrets_delete` via live IPC | **PASS** | `storage: file-vault`, `%APPDATA%\kova-agent\secrets.vault.json`; list shows name without value; delete removes it. Test secret removed afterwards. |
| Chat turn (no credentials) | Composer send + `engine_run_start` | **PASS** (error path) / **BLOCKED** (live turn) | UI shows actionable `Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. Add it in Settings → Secret vault or switch models. Open Settings` with no crash/hang; IPC returns the analogous `openai_api_key` error. Live model turn **BLOCKED** — no provider keys on a clean host (no fabricated output). |
| Clean shutdown | `WM_CLOSE` → process exit, orphan WebView2, crash log | **PASS** | Warm launch window in **0.31 s**; exit code **0** in **0.12 s** after close; 0 KOVA-tied `msedgewebview2` leftovers; 0 crash events. |
| DeskDive discovery on v0.9.2 | Per-user install at `%LOCALAPPDATA%\DeskDive\bin` | **FAIL on v0.9.2** (fixed on main) | v0.9.2 is PATH-only → reports `installed: false` even though DeskDive works. Already fixed on `main` by #292 (`deskdive_in_local_appdata` fallback); not re-filed. |
| Console flash on spawn paths | `desktop_control_status` (doctor) and `harness_lsp_diagnostics` (ruff) | **FAIL — regression** | `desktop.rs` and `lsp_diag.rs` spawn console-subsystem children without `util::no_window` (`CREATE_NO_WINDOW`): 4 doctor calls → 4 visible `CASCADIA_HOSTING_WINDOW_CLASS` Terminal windows; 2 LSP calls → 2 windows. Baseline (no spawn) → 0. Other unwrapped sites: `lsp_diag.rs` cargo/node/npx/pyright, `harness.rs` powershell/rundll32, `governor.rs` probe. Filed as **#304**. |

### Command log (Windows, v0.9.2 release, 2026-12-27)

```text
$ gh release download v0.9.2 --pattern "*.exe" --pattern "*.msi"
KOVA.AGENT_0.9.1_x64-setup.exe        4604447 bytes   NotSigned
KOVA.AGENT_0.9.1_x64_en-US.msi        6545408 bytes   NotSigned

$ KOVA.AGENT_0.9.1_x64-setup.exe /S        -> exit 0
  installed: %LOCALAPPDATA%\KOVA AGENT\{kova-agent.exe, ox-ctx.exe, uninstall.exe}
  DisplayVersion 0.9.1 | PE subsystem 2 (GUI) | Start-menu shortcut created

$ kova-agent.exe  (clean %LOCALAPPDATA% data; CDP :9345)
  url = http://tauri.localhost/
  app_info = {"name":"KOVA AGENT","version":"0.9.1","runtime":"rust-tauri-v2","os":"windows","arch":"x86_64"}
  window = Tauri Window "KOVA WORK" | consoleFlash = [] | crash events = 0
  secrets_set/file-vault ok | list has name, leaks value = false | delete ok
  UI chat sent -> toast: Missing Vault API key 'openrouter_api_key' for 'openrouter-api'. ...
  engine_run_start -> Missing Vault API key 'openai_api_key' for 'openai-api'. ...

$ WM_CLOSE -> exit code 0 in 0.12 s | orphaned KOVA WebView2 = 0 | crash events = 0

$ uninstall.exe /S                         -> exit 0, dir/shortcut/registry removed

$ msiexec /i KOVA.AGENT_0.9.1_x64_en-US.msi /qn          -> 1603 (needs elevation)
$ msiexec /i KOVA.AGENT_0.9.1_x64_en-US.msi /qn ALLUSERS=2 MSIINSTALLPERUSER=1 -> exit 0
$ msiexec /x {A931B89B-91A3-440E-98CD-C21C541772D8} /qn  -> exit 0, removed cleanly

# console-flash probe (visible CASCADIA_HOSTING_WINDOW_CLASS windows)
baseline, deskdive not on PATH + 4x desktop_control_status -> 0
deskdive on PATH + 4x desktop_control_status              -> 4 Terminal windows
ruff on PATH + 2x harness_lsp_diagnostics                 -> 2 Windows Terminal windows
```

**Result: CONDITIONAL PASS** — NSIS/MSI (per-user) install, clean first launch, Vault save, chat-turn
error path and clean shutdown all pass; live model turn blocked on missing credentials; two focused
regression issues filed: **#304** (console flash on unwrapped spawns) and **#305** (v0.9.2 installer version mislabel).
