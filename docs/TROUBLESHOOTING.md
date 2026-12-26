# Troubleshooting — real bugs we actually hit

Searchable by exact error message. Format per entry: **Symptom / Error** → **Cause** (one sentence) → **Fix** (exact command/steps).

> Status: Saif's section is complete below (`@hsaif2208-a11y`). The other owners' sections are stubbed with their assigned topics from Issue #119 — each teammate should replace their stub with their top 2 real gotchas so the doc meets its done-when bar.

## @hsaif2208-a11y — Desktop automation, evals, QA matrix, Windows build/test

### 1. DeskDive session pauses mid-run: `Action rejected: session is currently paused.` (`-32001`)

- **Symptom / Error:** DeskDive MCP `desktop_observe`/`desktop_act` suddenly returns JSON-RPC `-32001` with `data: {state: "paused"}` and message `Action rejected: session is currently paused.` (seen live during Issue #67 KOVA walkthrough after 7 successful screen clicks).
- **Cause:** Any physical mouse/keyboard input (operator takeover) pauses DeskDive automation immediately by design.
- **Fix:** Stop sending input, let the operator finish, then start a fresh DeskDive session (`session_stop` was already called by the harness) and re-run on an idle desktop. Do not try to bypass the pause. Always check `active_window.title` first and require the exact expected title (`KOVA AGENT`) before sending input — a substring match can hit a browser tab mentioning the repo. Harnesses: `automations/desktop/deskdive-kova-live.mjs` (guard + re-observe), `automations/desktop/deskdive-recipe-test.py`.

### 2. PowerShell blocks npm scripts: `npm.ps1 cannot be loaded because running scripts is disabled`

- **Symptom / Error:** `npm --prefix frontend-upgrade ci` fails under PowerShell with `UnauthorizedAccess` / execution-policy errors (also `.ps1` webhook helpers appear blocked).
- **Cause:** Windows PowerShell execution policy blocks `npm.ps1` shims.
- **Fix:** Invoke npm through `cmd`: `cmd /c "npm --prefix frontend-upgrade ci"` and `cmd /c "npm --prefix frontend-upgrade run build"`, or run one-off scripts with `powershell -ExecutionPolicy Bypass -File <script.ps1>`. For evals: `python evals/run_evals.py self-check` (no npm needed).

### 3. Windows build fails with paths containing spaces: `windres: preprocessing failed` / `cc1.exe: fatal error: shiii\KOVA-AGENT\... No such file or directory`

- **Symptom / Error:** `cargo build` (Tauri `tauri-build` resource step) fails when the repo lives under a path with spaces; `windres` splits the `resource.rc` path at the space.
- **Cause:** GNU `windres` invocation through `tauri-winres`/`embed-resource` does not quote the spaced output path.
- **Fix (local only, do not commit):** map the repo to a space-free drive and build there:
  ```powershell
  subst X: "C:\path with spaces\KOVA-AGENT"
  $env:Path = "$HOME\.cargo\bin;$env:Path"; Set-Location X:\
  cargo test --manifest-path src-tauri/Cargo.toml
  subst X: /D
  ```
  (If the same build then fails with `ld.exe: error: export ordinal too large`, that is the MinGW `cdylib` limit — locally set `crate-type = ["rlib"]` temporarily, restore before committing, as done for smoke builds.)

### 4. Build fails with `The process cannot access the file because it is being used by another process. (os error 32)` on `libresource.a`

- **Symptom / Error:** `tauri-build` custom build command fails copying/linking `libresource.a`; `cargo build` exits 101 before compiling the crate.
- **Cause:** A still-running `ox-ctx.exe` MCP server from a previous session has the debug target directory open, so `tauri-build` cannot copy `WebView2Loader.dll` / link resources.
- **Fix:** Stop stale MCP servers before rebuilding: `Get-Process ox-ctx,kova-agent -ErrorAction SilentlyContinue | Stop-Process -Force`, then rerun the build. (Restart your MCP host afterwards if you need `ox-ctx` again; it will respawn.)

### 5. Throwaway-home tests still hit the real home directory (Windows `dirs` crate)

- **Symptom / Error:** Setting `USERPROFILE`/`HOME` to a temp dir has no effect — the app/`ox-ctx` still read the real `~/.kova-agent/hive`, so "isolated" tests pollute real state (hit during Issue #141 repro).
- **Cause:** The Rust `dirs` crate resolves Windows folders via Known Folders APIs, ignoring `USERPROFILE` environment overrides.
- **Fix:** Redirect state through the app's own config: write `harnessHome` (absolute throwaway path) into `%APPDATA%\kova-agent\config.json` (back up the original bytes first, restore/delete afterwards), which makes `hive_root()` use `<harnessHome>/hive`. Pattern used by `automations/corrupt-json-test.py`. Never point tests at the real hive without a backup.

### 6. Debug app opens a blank/`about:blank` page and CDP shows no Tauri bridge

- **Symptom / Error:** Launching `src-tauri/target/debug/kova-agent.exe` directly shows a blank page (or CDP target `about:blank` with `window.__TAURI_INTERNALS__` undefined) and every IPC call fails.
- **Cause:** A debug Tauri binary loads `build.devUrl` (`http://127.0.0.1:5173`), so without the Vite dev server there is no frontend to bridge to.
- **Fix:** Start the frontend first, then the app:
  ```powershell
  cmd /c "npm --prefix frontend-upgrade run dev"   # leave running on 127.0.0.1:5173
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222 --remote-allow-origins=*"
  .\src-tauri\target\debug\kova-agent.exe
  ```
  For CDP drivers, wait/poll for `typeof window.__TAURI_INTERNALS__ === "object"` instead of assuming the first page target is ready (see `automations/e2e-cdp-driver.mjs`).

### 7. Running the eval task suite locally

- **Symptom / Error:** `python evals/run_evals.py prepare <task> <dest>` copies `tests/` into the workspace, leaking the hidden checks to the model.
- **Cause:** Older `prepare` copied fixture + tests together (fixed: `prepare` copies fixture only; `verify` overlays hidden tests after the model exits).
- **Fix:** Always use the current runner: `python evals/run_evals.py self-check` (6/6 gate), `prepare` for a model attempt, `verify` afterwards. Automated sweep: `python evals/run_scoreboard.py --out evals/scoreboard/runs/<date>-weekly.json`.

### 8. DeskDive installed per-user but not on PATH: KOVA shows "Not installed" / doctor never runs

- **Symptom / Error:** DeskDive works (recipe test passes) but the KOVA desktop UI (Workbench → Computer, or Settings → Desktop control tools) shows `Not installed` and never runs `deskdive doctor`. `where deskdive` returns nothing.
- **Cause:** The official per-user installer drops `deskdive.exe` at `%LOCALAPPDATA%\DeskDive\bin\` and does not add it to `PATH`, but the old `desktop_control_status` only searched `PATH`.
- **Fix:** The backend now falls back to `%LOCALAPPDATA%\DeskDive\bin\deskdive.exe` when PATH lookup fails (see `default_deskdive_path` in `src-tauri/src/desktop.rs`). If you install elsewhere, add the bin dir to PATH or set `DESKDIVE_EXE` and update the fallback. Regression guard: `automations/desktop/deskdive-doctor-verify.py` (also asserts the `status: issues` badge data path via a simulated report).

## @Ahnaf-Code55 — Linux/WebKit, git checkpoints, Windows & `ox-ctx`

### 1. Linux Wayland/WebKit renders blank, white, or crashes on launch

- **Symptom / Error:** Desktop window opens blank, flickers, or logs `AcceleratedSurfaceDMABuf` / WebKitGTK DMA-BUF errors on Linux (especially Wayland / hybrid GPUs).
- **Cause:** WebKitGTK's DMA-BUF renderer conflicts with certain Linux GPU/Wayland compositor stacks.
- **Fix:** Launch with DMA-BUF disabled:
  ```bash
  WEBKIT_DISABLE_DMABUF_RENDERER=1 ./src-tauri/target/release/kova-agent
  ```
  (On dual-monitor setups, move the window to your primary display if GTK places it off-screen.)

### 2. `checkpoint_save` fails when `git stash create` returns non-zero or empty

- **Symptom / Error:** `git stash create failed: ...` or `checkpoint_save` fails inside a brand-new repo or dirty working tree with unresolved conflicts.
- **Cause:** `git stash create` requires at least one commit (`HEAD`) and clean merge state; it also writes empty stdout when the tracked working tree is completely clean (only falling back to `HEAD` on exit code 0).
- **Fix:** Ensure the repo has an initial commit and no merge conflicts before saving a checkpoint:
  ```bash
  git status -sb
  git log -n 1 --oneline
  ```
  If `checkpoint_restore` aborts on an untracked collision or file/dir mismatch, move or commit the untracked file manually — restore is intentionally fail-closed so it never wipes untracked work.

### 3. Windows shell / CRLF quirks break hook tests or script parsing

- **Symptom / Error:** Line-ending mismatches (`\r\n`) or POSIX `sh` path issues when running cross-platform scripts or parsing compiler output on Windows.
- **Cause:** Git `core.autocrlf=true` converts `\n` to `\r\n`, and Windows paths use backslashes plus verbatim `\\?\` prefixes from `fs::canonicalize`.
- **Fix:** Normalize line endings to LF in scripts/fixtures (`.gitattributes` or `git config core.autocrlf input`), and verify path normalization uses forward slashes (`/`) when matching import graphs or diagnostics.

### 4. `ox-ctx` MCP server not detected or stale binary after backend changes

- **Symptom / Error:** Coding agents don't see new `ox-ctx` tools (`ox_outline`, `ox_related_files`, `ox_discover_context`) or report stale responses after pulling `main`.
- **Cause:** The prebuilt `src-tauri/target/debug/ox-ctx` (or release binary) wasn't rebuilt after pulling Rust updates, or OpenCode/Claude config points at an old binary path.
- **Fix:** Rebuild and inspect live configuration with `--doctor`:
  ```bash
  cargo build --manifest-path src-tauri/Cargo.toml --bin ox-ctx
  ./src-tauri/target/debug/ox-ctx --doctor
  ```
  Restart your MCP host so it respawns the updated binary.

## @TRahman2414 — CSP/Origin, relay authentication, and `npm audit` checks

### 1. SSE stream blocked by CSP or `HTTP/1.1 403 Forbidden` on `127.0.0.1:48125`

- **Symptom / Error:** `LiveDashboard.tsx` stays `Disconnected` / `Reconnecting` (or the WebView logs a Content Security Policy `connect-src` violation), or direct requests to `http://127.0.0.1:48125/events` return `HTTP/1.1 403 Forbidden` with an empty body.
- **Cause:** `src-tauri/tauri.conf.json` restricts `connect-src` to `'self' http://127.0.0.1:48125 http://localhost:48125`, and `src-tauri/src/events.rs` enforces exact `Host` (`127.0.0.1:48125`, `localhost:48125`, `127.0.0.1`, `localhost`) and `Origin` (`http://127.0.0.1:5173`, `http://localhost:5173`, `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`) allowlists.
- **Fix:** Serve the Vite dev frontend on port `5173` (default from `frontend-upgrade/package.json`) and connect only to `http://127.0.0.1:48125/events` (or `localhost:48125`). When probing with `curl`, omit or supply an allowlisted `Origin` and exact `Host`:
  ```bash
  curl -i -H "Host: 127.0.0.1:48125" -H "Origin: http://127.0.0.1:5173" http://127.0.0.1:48125/health
  cargo test --manifest-path src-tauri/Cargo.toml events
  node --test frontend-upgrade/test/security.test.mjs
  ```
  Do not widen `connect-src` to `*` or `https://` — `frontend-upgrade/test/security.test.mjs` intentionally fails if CSP relaxes.

### 2. Relay bind refused or `401 Unauthorized` (`{"ok":false,"error":"unauthorized"}`) on port `48120`

- **Symptom / Error:** `relay_start` fails with `non-loopback relay bind requires secret 'relay_token' in vault (fail-closed)`, or HTTP requests to `/rooms/<room>/messages` return `401 Unauthorized` (`{"ok":false,"error":"unauthorized"}`) or `400 Bad Request` when sending multiple `Authorization` headers.
- **Cause:** `src-tauri/src/relay.rs` allows unauthenticated binds only on exact loopback hosts (`127.0.0.1`, `localhost`, `::1`); non-loopback hosts require vault secret `relay_token`, and once set, every route except `GET /health` requires a single exact `Authorization: Bearer <token>` (or `bearer <token>`) header verified with `constant_time_eq`.
- **Fix:** Bind to `127.0.0.1` for local development, or store `relay_token` in the OS keychain/vault (via the Vault screen / `secrets_set`) before starting the relay and pass a single `Authorization: Bearer <token>` header (uppercase `BEARER`, tabs, bare tokens, and duplicate `Authorization` headers are rejected):
  ```bash
  # Check unauthenticated health vs authenticated room read (never log the token value)
  curl -i http://127.0.0.1:48120/health
  curl -i -H "Authorization: Bearer $KOVA_RELAY_TOKEN" \
    "http://127.0.0.1:48120/rooms/general/messages?workspace=default"
  cargo test --manifest-path src-tauri/Cargo.toml relay
  ```
  Regression fuzz harness (runs against a live debug app with CDP on `9222`): `node automations/relay-auth-fuzz-test.mjs automations/evidence/issue145-relay-auth-fuzz.json` (see `automations/RELAY-AUTH-FUZZ.md`).

### 3. `npm audit` misses advisories because root, `frontend-upgrade/`, and `relay/` are separate lockfiles

- **Symptom / Error:** Running `npm audit` only at the repository root finishes almost instantly with `0` findings even after changing UI or relay packages, leaving uninspected dependencies in `frontend-upgrade/` or `relay/`.
- **Cause:** After retiring legacy Electron, the repository has three independent `package-lock.json` files (root, `frontend-upgrade/`, and `relay/`) rather than a single npm workspace — the root lockfile does not cover `frontend-upgrade/` or `relay/` (for example, `relay/package-lock.json` pins `ws` `8.23.4` for `GHSA-37g9-w4hg-h9qr`).
- **Fix:** Run both `npm audit` and `npm audit --omit=dev` in all three directories after any dependency edit, then re-run the frontend security guard:
  ```bash
  npm audit && npm audit --omit=dev
  npm --prefix frontend-upgrade audit && npm --prefix frontend-upgrade audit --omit=dev
  npm --prefix relay audit && npm --prefix relay audit --omit=dev
  node --test frontend-upgrade/test/security.test.mjs
  ```
  See `docs/DEPENDENCY-ADVISORIES.md` for the retirement history and baseline snapshot.

## @rahat010122 — Frontend TypeScript casing, IPC keys, and Vite/storage gotchas

### 1. TypeScript build fails on Windows/macOS with `TS1149` / `TS1192` casing collision

- **Symptom / Error:** `npm --prefix frontend-upgrade run build` (`tsc --noEmit && vite build`) fails with `TS1149` (file name differs only in casing) or `TS1192` between `activityCenter.ts` and `ActivityCenter.tsx` (passes on case-sensitive Linux CI, breaks on Windows/macOS).
- **Cause:** TypeScript treats a lowercase helper module (`activityCenter.ts`) and a PascalCase React component (`ActivityCenter.tsx`) with the same basename as colliding paths on case-insensitive filesystems.
- **Fix:** The helper module was renamed to `frontend-upgrade/src/activityCenterLogic.ts`, with imports updated in `frontend-upgrade/src/ActivityCenter.tsx` and `frontend-upgrade/test/activityCenter.test.mjs`. Give companion pure-logic modules a distinct stem (for example `*Logic.ts`) whenever a component shares the name, and verify before pushing:
  ```bash
  npm --prefix frontend-upgrade run build && npm --prefix frontend-upgrade test
  ```

### 2. Tauri v2 IPC rejects `snake_case` payload keys (`missing required key workspaceId`)

- **Symptom / Error:** Calls such as `invoke('job_list', { workspace_id: id })` fail with `invalid args ... missing required key workspaceId`, or optional `snake_case` fields (such as `max_retries` or `dry_run`) silently deserialize to their default values instead of taking effect.
- **Cause:** Tauri v2 maps Rust `#[tauri::command]` parameter names written in `snake_case` (for example `workspace_id`, `max_retries`, `bundle_json`, `dry_run` in `src-tauri/src/job_queue.rs` and `src-tauri/src/bundle.rs`) to `camelCase` JSON keys at the IPC boundary.
- **Fix:** Always pass `camelCase` keys from TypeScript — for example `{ workspaceId, status }` for `job_list`, `{ workspaceId, title, prompt, priority, maxRetries }` for `job_enqueue`, and `bundleImportPayload(importText, dryRun)` from `frontend-upgrade/src/desktopIpc.ts` for `workspace_bundle_import`:
  ```ts
  await invoke('job_list', { workspaceId, status: null });
  await invoke('workspace_bundle_import', bundleImportPayload(importText, true));
  ```
  Run `npm --prefix frontend-upgrade test` to verify payload builder contracts and compare new calls against `docs/BACKEND-API.md`.

### 3. Vite dev preview shows `Open the Tauri desktop app…` (`isTauri()` is `false`) and `localStorage` throws

- **Symptom / Error:** Opening `http://127.0.0.1:5173` directly in a browser renders notice banners such as `Open the Tauri desktop app to connect to the harness.` with no live data, or direct `localStorage.getItem`/`setItem` calls crash the UI with `SecurityError` / quota exceptions in restricted WebViews.
- **Cause:** `@tauri-apps/api/core`'s `isTauri()` returns `false` outside the Tauri desktop WebView (there is no Rust IPC bridge in a plain browser tab), and accessing or writing `globalThis.localStorage` can throw or return non-string values in restricted or privacy-mode WebViews.
- **Fix:** Use the browser preview only for layout/demo checks; launch the real Tauri desktop app alongside Vite for IPC, SSE, relay, and vault testing:
  ```bash
  npm --prefix frontend-upgrade run dev   # keep running on http://127.0.0.1:5173
  # In a second terminal, launch src-tauri/target/debug/kova-agent (or .exe)
  ```
  For non-secret UI preferences (`kova-bot-enabled`, `kova-sidebar-hidden`, `kova-relay-sender`), always go through `safeGetItem` and `safeSetItem` in `frontend-upgrade/src/storage.ts` — never store tokens or secrets in browser storage. Verify fallback behavior with `node --test frontend-upgrade/test/storage.test.mjs`.
