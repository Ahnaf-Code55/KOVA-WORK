# Desktop Control Test Kit

Safe, reproducible harnesses for the DeskDive / FreeFall recipes in [`docs/DESKTOP-CONTROL.md`](../../docs/DESKTOP-CONTROL.md). Before running any harness, follow the pre-flight/dry-run/recovery checklist in [`SAFETY-DRYRUN.md`](SAFETY-DRYRUN.md). Owner: `@hsaif2208-a11y`. Live results are recorded in [`docs/DESKTOP-CONTROL.md`](../../docs/DESKTOP-CONTROL.md#issue-67-live-verification-2026-12-24-windows-11) and [`evidence/issue67-live-verification.json`](evidence/issue67-live-verification.json).

| File | Platform | What it does |
| --- | --- | --- |
| `desktop-fixture.ps1` | Windows (PowerShell + WinForms) | Launches a controlled **KOVA DeskDive Fixture** window with a TextBox and mirrors its text to a temp state file every 200 ms. |
| `deskdive-doctor-verify.py` | Windows | Asserts `deskdive doctor --json` reports `status: ok` with 6/6 checks healthy, and proves the `status: issues` badge data path (failed-check names surfaced) via a simulated report. Writes sanitized JSON. Regression guard for #294. |
| `deskdive-recipe-test.py` | Windows | Drives the fixture through DeskDive's MCP stdio server (`desktop_observe`, `desktop_act` key + text, `overlay_annotate`, `session_status`, `session_stop`). Aborts unless the fixture is focused, verifies typed marker in state file + fail-closed confirmation under `--headless`; prints sanitized JSON. Never saves/prints screenshots. |
| `deskdive-kova-live.mjs` | Windows | Live walkthrough of a running KOVA AGENT debug window (Vite dev page + WebView2 CDP): requires exact active window title `KOVA AGENT`, clicks each top-nav screen via DeskDive, re-observes and CDP-confirms the active `aria-current="page"` button. Strict guard; aborts on mismatched window/screen. |
| `freefall-offline-demo.py` | Windows (FreeFall preview) | Starts the FreeFall bundled brain with `fake:demo` + `local` on a free loopback port, runs `freefall-windows.exe --fake --mode dry-run|guide --text hi`, checks exit 0 + `ok=true` + dry-run notice, stops brain. |
| `freefall-mcp-test.py` | Windows (FreeFall preview) | Starts the bundled `fake:demo` brain and drives `freefall.cli mcp` over stdio JSON-RPC: tools/list (9 tools), `freefall_set_mode(dry-run)`, `freefall_run_task`, `freefall_task_status` polling, `freefall_tasks`, `freefall_stop`, `freefall_observe`; writes JSON report. |

## Run

```powershell
# DeskDive v0.4.2 installed (e.g. %LOCALAPPDATA%\DeskDive\bin\deskdive.exe)
python automations/desktop/deskdive-doctor-verify.py
# Regression guard for #294: healthy doctor + Issues badge data path.
# or: python automations/desktop/deskdive-doctor-verify.py --deskdive "C:\path\to\deskdive.exe" --report automations/desktop/evidence/issue294-doctor-verify.json

python automations/desktop/deskdive-recipe-test.py

# Live DeskDive walkthrough against KOVA (requires debug kova-agent + Vite dev server on 5173,
# WebView2 remote debugging on 9222, and the KOVA window focused/idle):
node automations/desktop/deskdive-kova-live.mjs automations/desktop/evidence/issue67-deskdive-live.json

# FreeFall v0.3.0 Windows preview MSI admin-extracted (no system install needed):
#   msiexec /a Freefall-windows-x64.msi /qn TARGETDIR="C:\temp\freefall"
python automations/desktop/freefall-offline-demo.py --freefall-root "C:\temp\freefall\PFiles64\Freefall"
python automations/desktop/freefall-mcp-test.py --freefall-root "C:\temp\freefall\PFiles64\Freefall" --report automations/desktop/evidence/issue67-freefall-mcp.json
```

## Live verification results — 2026-12-24, Windows 11 Home 10.0.26300 x64

### Verified

- **DeskDive v0.4.2** (SHA-256 verified release zip): `deskdive doctor --json` → `status:"ok"`, 6/6 checks ok (physical input monitoring, input injection, 1920×1080 @ 125%, HUD scale, capture exclusion, Media Foundation H.264).
- **DeskDive fixture run (`deskdive-recipe-test.py`) — PASS:** observe → key chord executed → text executed + marker in state file → newline text failed closed with `Action requires local confirmation, which is unavailable on the active overlay.` → overlay annotate executed → `session_stop` → `terminated`.
- **DeskDive live KOVA window (`deskdive-kova-live.mjs`) — PARTIAL (7/15 screens):** `desktop_observe` saw `Tauri Window` / `KOVA AGENT`; real clicks with `desktop_act` (status `verified`) navigated and CDP-confirmed **Overview, Workspaces, Relay chat, Webhook server, Governor, Evals, AI Team** (`aria-current="page"` matched, no visible error text). Then physical operator mouse/keyboard input paused the session: JSON-RPC `-32001`, `{"state":"paused"}`, `Action rejected: session is currently paused.` Run stopped safely; no further input; `session_stop` called. This is the documented physical-takeover safety behavior, not a tool failure.
- **FreeFall v0.3.0 Windows preview MCP stdio (`freefall-mcp-test.py`) — PASS (offline dry-run):** brain `provider=fake:demo decider=local` on `ws://127.0.0.1:8765/v1/session`; `freefall` MCP server 1.30.0 exposes 9 tools; `freefall_set_mode(dry-run)` → `{mode:"dry-run"}`; `freefall_run_task("hi", dry-run, fake:demo, local)` → task 1 active → `done`, `outcome:"completed"`, note `"dry run finished, nothing was sent to your apps"`; `freefall_tasks` same; `freefall_stop` → `{stopped:true}`; `freefall_observe` returned frame metadata (`seq:2`, `label:"Paused"`, `mode:"dry-run"`, task list); no API keys, no real screen/mic input.
- **FreeFall client demo (`freefall-offline-demo.py`) — PASS (dry-run only):** dry-run client 5 `ok=true` commands, guide client 2 `ok=true` commands, both exit 0 with dry-run notice.

### Not verified / untested (separated honestly)

- **Recipe 1 full 15/15 KOVA walkthrough + live overlay annotation:** not completed live because physical operator input paused DeskDive at 7/15; re-run on an idle desktop. Fixture annotation/observe/stop passed separately.
- **Recipe 2 live bug-specific visual reproduction:** mechanics verified on fixture only; live annotated bug repro untested.
- **Recipe 3 live FreeFall desktop action:** untested — Windows preview is dry-run only; needs macOS app/Windows-Linux live support + model keys/permissions.
- **Linux / macOS hosts:** untested; all live results are Windows 11 only.
- **Evidence:** [`evidence/issue67-live-verification.json`](evidence/issue67-live-verification.json) (combined summary + freeFall report) and [`evidence/issue67-freefall-mcp.json`](evidence/issue67-freefall-mcp.json).
- **Cleanup:** DeskDive session stopped; KOVA debug app + Vite dev server terminated; FreeFall brain + MCP process killed; no leftover listeners on 5173/9222/8765/48125/48120/47821. Fixture tests use temp folders and clean them up; no screenshots/keys are saved or committed.
