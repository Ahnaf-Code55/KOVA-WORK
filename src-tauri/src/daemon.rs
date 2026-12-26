//! OpenClaw-class Authenticated Loopback HTTP Daemon.
//!
//! Security invariants:
//! - Binds strictly to `127.0.0.1:<port>` (never `0.0.0.0`).
//! - Generates a fresh 256-bit CSPRNG bearer token via `getrandom` on every
//!   start, held strictly in memory (never written to disk or logged).
//! - Constant-time bearer comparison for every `/v1/*` route.
//! - Reuses `agent_engine::start_engine_run_inner` so trust checks, breaker
//!   gates, budget limits, dynamic MCP mounting, SSE streaming, and closed-loop
//!   learning are identical to desktop IPC runs.

use crate::agent_engine::{
    approve_engine_run_inner, cancel_engine_run_inner, poll_engine_run_inner,
    start_engine_run_inner, AgentEngineState, ApprovalDecision,
};
use crate::agent_store::{list_sessions, search_memories, AgentStoreState};
use serde::Deserialize;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;

const EXT_MAX_PENDING: usize = 16;
const EXT_MAX_INFLIGHT: usize = 64;
const EXT_MAX_RESULTS: usize = 64;
const EXT_RESULT_TTL: Duration = Duration::from_secs(30);
const EXT_CONNECTED_TTL_MS: u64 = 45_000;
const MAX_CONCURRENT_CONNECTIONS: usize = 8;

#[derive(Clone, Debug, Serialize)]
struct ExtJob {
    id: String,
    action: String,
    args: Value,
    #[serde(skip)]
    expires_at: Instant,
}

struct ExtResultEntry {
    value: Result<Value, String>,
    expires_at: Instant,
}

#[derive(Default)]
struct ExtBridge {
    pending: VecDeque<ExtJob>,
    inflight: HashMap<String, Instant>,
    results: HashMap<String, ExtResultEntry>,
    last_ext_poll_ms: Option<u64>,
}

static EXT_BRIDGE: OnceLock<(Mutex<ExtBridge>, Condvar)> = OnceLock::new();
static EXT_JOB_SEQ: AtomicU64 = AtomicU64::new(1);

fn ext_bridge() -> &'static (Mutex<ExtBridge>, Condvar) {
    EXT_BRIDGE.get_or_init(|| (Mutex::new(ExtBridge::default()), Condvar::new()))
}

fn prune_ext_bridge_locked(g: &mut ExtBridge, now: Instant) {
    g.pending.retain(|j| j.expires_at > now);
    g.inflight.retain(|_, exp| *exp > now);
    g.results.retain(|_, r| r.expires_at > now);
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_extension_connected(last_ext_poll_ms: Option<u64>, now_ms: u64) -> bool {
    matches!(last_ext_poll_ms, Some(last) if last > 0 && now_ms.saturating_sub(last) <= EXT_CONNECTED_TTL_MS)
}

pub(crate) fn extension_connected() -> bool {
    let (mtx, _) = ext_bridge();
    let Ok(g) = mtx.lock() else {
        return false;
    };
    is_extension_connected(g.last_ext_poll_ms, now_epoch_ms())
}

fn ext_bridge_poll() -> Option<ExtJob> {
    let (mtx, _) = ext_bridge();
    let mut g = mtx.lock().ok()?;
    g.last_ext_poll_ms = Some(now_epoch_ms());
    prune_ext_bridge_locked(&mut g, Instant::now());
    g.pending.pop_front()
}

fn evict_earliest_result(results: &mut HashMap<String, ExtResultEntry>) {
    if let Some(oldest_id) = results
        .iter()
        .min_by_key(|(_, entry)| entry.expires_at)
        .map(|(id, _)| id.clone())
    {
        results.remove(&oldest_id);
    }
}

fn ext_bridge_resolve_at(
    g: &mut ExtBridge,
    id: &str,
    ok: bool,
    result: Value,
    error: Option<String>,
    now: Instant,
) -> bool {
    prune_ext_bridge_locked(g, now);
    let Some(expires_at) = g.inflight.remove(id) else {
        return false;
    };
    while g.results.len() >= EXT_MAX_RESULTS {
        evict_earliest_result(&mut g.results);
    }
    let val = if ok {
        Ok(result)
    } else {
        Err(error.unwrap_or_else(|| "Extension action failed".into()))
    };
    g.results.insert(
        id.to_string(),
        ExtResultEntry {
            value: val,
            expires_at: expires_at.max(now + EXT_RESULT_TTL),
        },
    );
    true
}

fn ext_bridge_resolve(id: &str, ok: bool, result: Value, error: Option<String>) -> bool {
    let (mtx, cvar) = ext_bridge();
    let Ok(mut g) = mtx.lock() else {
        return false;
    };
    let ok = ext_bridge_resolve_at(&mut g, id, ok, result, error, Instant::now());
    if ok {
        cvar.notify_all();
    }
    ok
}

/// Dispatches a live action to the connected KOVA WORK Chromium MV3 extension.
pub(crate) fn run_extension_action(
    action: &str,
    args: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let id = format!("ext-{}", EXT_JOB_SEQ.fetch_add(1, Ordering::Relaxed));
    let deadline = Instant::now() + timeout;
    let (mtx, cvar) = ext_bridge();
    let mut g = mtx.lock().map_err(|_| "extension bridge lock poisoned")?;
    prune_ext_bridge_locked(&mut g, Instant::now());
    let connected_recently = matches!(
        g.last_ext_poll_ms,
        Some(last) if last > 0 && now_epoch_ms().saturating_sub(last) <= 12_000
    );
    if !connected_recently {
        return Err("Chromium extension is not connected. Open KOVA WORK Companion in Chrome/Chromium, enable Live control, and paste the daemon token (port 48129).".into());
    }
    if g.pending.len() >= EXT_MAX_PENDING || g.inflight.len() >= EXT_MAX_INFLIGHT {
        return Err("Too many pending browser actions".into());
    }
    g.inflight.insert(id.clone(), deadline);
    g.pending.push_back(ExtJob {
        id: id.clone(),
        action: action.to_string(),
        args,
        expires_at: deadline,
    });
    loop {
        if let Some(entry) = g.results.remove(&id) {
            g.inflight.remove(&id);
            return entry.value;
        }
        let now = Instant::now();
        if now >= deadline {
            g.pending.retain(|j| j.id != id);
            g.inflight.remove(&id);
            return Err("Timed out waiting for Chromium extension response".into());
        }
        let rem = deadline.saturating_duration_since(now);
        let (next_g, _) = cvar
            .wait_timeout(g, rem)
            .map_err(|_| "extension bridge lock poisoned")?;
        g = next_g;
    }
}

pub const DEFAULT_DAEMON_PORT: u16 = 48129;
const MAX_BODY_BYTES: usize = 512 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const REQUEST_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub running: bool,
    pub port: u16,
    pub url: String,
    pub extension_connected: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStartResult {
    pub running: bool,
    pub port: u16,
    pub url: String,
    pub token: String,
}

struct RunningDaemon {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub struct DaemonState(Mutex<Option<RunningDaemon>>);

impl DaemonState {
    pub fn stop(&self) {
        let taken = self.0.lock().ok().and_then(|mut g| g.take());
        if let Some(mut d) = taken {
            d.stop.store(true, Ordering::Relaxed);
            // Wake blocking accept() immediately on loopback.
            let _ = TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], d.port)),
                Duration::from_millis(200),
            );
            if let Some(t) = d.thread.take() {
                let _ = t.join();
            }
        }
    }
}

fn generate_bearer_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: u8 = if a.len() == b.len() { 0 } else { 1 };
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    diff == 0
}

fn authorize_header(headers: &HashMap<String, String>, expected_token: &str) -> bool {
    let Some(val) = headers.get("authorization") else {
        return false;
    };
    let Some(provided) = val.strip_prefix("Bearer ").or_else(|| val.strip_prefix("bearer ")) else {
        return false;
    };
    constant_time_eq(provided.trim().as_bytes(), expected_token.as_bytes())
}

fn send_json(stream: &mut TcpStream, status: &str, body: &str) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

enum ParsedRequest {
    Ok {
        method: String,
        target: String,
        headers: HashMap<String, String>,
        body: String,
    },
    Error(&'static str, &'static str),
}

struct WorkerGuard(Arc<AtomicUsize>);
impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn host_allowed(host: Option<&str>, port: u16) -> bool {
    let Some(h) = host else { return false };
    let h = h.trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{port}")
        || h == format!("localhost:{port}")
        || h == format!("[::1]:{port}")
}

fn origin_allowed(origin: Option<&str>, port: u16) -> bool {
    let Some(raw) = origin else { return true };
    let o = raw.trim().to_ascii_lowercase();
    if o.is_empty() || o == "null" {
        return false;
    }
    if let Some(ext_id) = o.strip_prefix("chrome-extension://") {
        return ext_id.len() == 32 && ext_id.bytes().all(|b| (b'a'..=b'p').contains(&b));
    }
    o == format!("http://127.0.0.1:{port}")
        || o == format!("http://localhost:{port}")
        || o == format!("http://[::1]:{port}")
        || o == format!("https://127.0.0.1:{port}")
        || o == format!("https://localhost:{port}")
        || o == format!("https://[::1]:{port}")
}

fn read_http_request(stream: &mut TcpStream) -> ParsedRequest {
    let deadline = Instant::now() + REQUEST_DEADLINE;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut header_end = None;

    loop {
        if Instant::now() >= deadline {
            return ParsedRequest::Error("408 Request Timeout", "request timeout");
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    if end > MAX_HEADER_BYTES {
                        return ParsedRequest::Error("431 Request Header Fields Too Large", "headers too large");
                    }
                    header_end = Some(end);
                    break;
                }
                if buf.len() >= MAX_HEADER_BYTES {
                    return ParsedRequest::Error("431 Request Header Fields Too Large", "headers too large");
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => return ParsedRequest::Error("400 Bad Request", "read error"),
        }
    }

    let Some(h_end) = header_end else {
        return ParsedRequest::Error("400 Bad Request", "incomplete headers");
    };
    let Ok(head) = std::str::from_utf8(&buf[..h_end - 4]) else {
        return ParsedRequest::Error("400 Bad Request", "invalid utf-8");
    };
    let mut lines = head.split("\r\n");
    let Some(req_line) = lines.next() else {
        return ParsedRequest::Error("400 Bad Request", "missing request line");
    };
    let mut parts = req_line.split_whitespace();
    let (Some(method), Some(target), Some(ver)) = (parts.next(), parts.next(), parts.next()) else {
        return ParsedRequest::Error("400 Bad Request", "malformed request line");
    };
    if parts.next().is_some() || !matches!(ver, "HTTP/1.1" | "HTTP/1.0") {
        return ParsedRequest::Error("400 Bad Request", "malformed request line");
    }

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if headers.len() >= MAX_HEADERS {
            return ParsedRequest::Error("431 Request Header Fields Too Large", "too many headers");
        }
        let Some((k, v)) = line.split_once(':') else {
            return ParsedRequest::Error("400 Bad Request", "malformed header");
        };
        let key = k.trim().to_ascii_lowercase();
        if key.is_empty() {
            return ParsedRequest::Error("400 Bad Request", "malformed header");
        }
        if headers.contains_key(&key) {
            return ParsedRequest::Error(
                "400 Bad Request",
                if matches!(key.as_str(), "host" | "content-length" | "authorization" | "origin") {
                    "duplicate security-sensitive header"
                } else {
                    "duplicate header"
                },
            );
        }
        headers.insert(key, v.trim().to_string());
    }

    if headers.contains_key("transfer-encoding") {
        return ParsedRequest::Error("400 Bad Request", "chunked encoding not supported");
    }

    let content_len: usize = match headers.get("content-length") {
        None => 0,
        Some(v) => match v.parse::<usize>() {
            Ok(n) if n <= MAX_BODY_BYTES => n,
            Ok(_) => return ParsedRequest::Error("413 Payload Too Large", "body exceeds limit"),
            Err(_) => return ParsedRequest::Error("400 Bad Request", "invalid content-length"),
        },
    };

    let mut body_bytes = buf[h_end..].to_vec();
    while body_bytes.len() < content_len {
        if Instant::now() >= deadline {
            return ParsedRequest::Error("408 Request Timeout", "body timeout");
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                body_bytes.extend_from_slice(&chunk[..n]);
                if body_bytes.len() > MAX_BODY_BYTES {
                    return ParsedRequest::Error("413 Payload Too Large", "body exceeds limit");
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => return ParsedRequest::Error("400 Bad Request", "body read error"),
        }
    }
    if body_bytes.len() < content_len {
        return ParsedRequest::Error("400 Bad Request", "incomplete body");
    }
    body_bytes.truncate(content_len);
    let body = String::from_utf8_lossy(&body_bytes).to_string();

    ParsedRequest::Ok {
        method: method.to_ascii_uppercase(),
        target: target.to_string(),
        headers,
        body,
    }
}

fn split_target(target: &str) -> (&str, HashMap<String, String>) {
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };
    let mut params = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        params.insert(percent_decode(k), percent_decode(v));
    }
    (path, params)
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRunPayload {
    workspace_id: String,
    provider: String,
    model: String,
    repo_cwd: String,
    prompt: String,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    secret_name: Option<String>,
    #[serde(default)]
    max_turns: Option<usize>,
    #[serde(default)]
    permission_mode: Option<crate::agent_engine::PermissionMode>,
}

fn sanitize_daemon_permission_mode(
    mode: Option<crate::agent_engine::PermissionMode>,
) -> Result<crate::agent_engine::PermissionMode, &'static str> {
    match mode {
        Some(crate::agent_engine::PermissionMode::Bypass) => {
            Err("permission_mode 'bypass' is not allowed over the daemon")
        }
        Some(m) => Ok(m),
        None => Ok(crate::agent_engine::PermissionMode::Ask),
    }
}

fn handle_request(
    stream: &mut TcpStream,
    port: u16,
    token: &str,
    engine_state: &AgentEngineState,
    store_state: &AgentStoreState,
) {
    let (method, target, headers, body) = match read_http_request(stream) {
        ParsedRequest::Ok {
            method,
            target,
            headers,
            body,
        } => (method, target, headers, body),
        ParsedRequest::Error(status, msg) => {
            send_json(stream, status, &json!({ "error": msg }).to_string());
            return;
        }
    };

    if !host_allowed(headers.get("host").map(String::as_str), port) {
        send_json(
            stream,
            "403 Forbidden",
            &json!({ "error": "invalid host header" }).to_string(),
        );
        return;
    }
    if !origin_allowed(headers.get("origin").map(String::as_str), port) {
        send_json(
            stream,
            "403 Forbidden",
            &json!({ "error": "invalid origin header" }).to_string(),
        );
        return;
    }

    let (path, params) = split_target(&target);
    if method == "GET" && path == "/health" {
        send_json(
            stream,
            "200 OK",
            &json!({
                "ok": true,
                "service": "kova-daemon",
                "version": env!("CARGO_PKG_VERSION")
            })
            .to_string(),
        );
        return;
    }

    if !path.starts_with("/v1/") {
        send_json(stream, "404 Not Found", &json!({ "error": "not found" }).to_string());
        return;
    }
    if !authorize_header(&headers, token) {
        send_json(
            stream,
            "401 Unauthorized",
            &json!({ "error": "missing or invalid bearer token" }).to_string(),
        );
        return;
    }

    match (method.as_str(), path) {
        ("GET", "/v1/sessions") => {
            let ws = params.get("workspaceId").map(String::as_str).unwrap_or("");
            let res = store_state
                .0
                .lock()
                .map_err(|_| "store lock poisoned".to_string())
                .and_then(|conn| list_sessions(&conn, ws));
            match res {
                Ok(sessions) => send_json(stream, "200 OK", &json!({ "sessions": sessions }).to_string()),
                Err(e) => send_json(stream, "400 Bad Request", &json!({ "error": e }).to_string()),
            }
        }
        ("GET", "/v1/memory") => {
            let ws = params.get("workspaceId").map(String::as_str).unwrap_or("");
            let q = params.get("q").map(String::as_str).unwrap_or("");
            let limit = params
                .get("limit")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(10)
                .clamp(1, 50);
            let res = store_state
                .0
                .lock()
                .map_err(|_| "store lock poisoned".to_string())
                .and_then(|conn| search_memories(&conn, ws, q, limit));
            match res {
                Ok(memories) => send_json(stream, "200 OK", &json!({ "memories": memories }).to_string()),
                Err(e) => send_json(stream, "400 Bad Request", &json!({ "error": e }).to_string()),
            }
        }
        ("GET", "/v1/extension/poll") => {
            let job = ext_bridge_poll();
            send_json(stream, "200 OK", &json!({ "job": job }).to_string());
        }
        ("POST", "/v1/extension/result") => {
            #[derive(Deserialize)]
            struct ExtResultPayload {
                id: String,
                ok: bool,
                #[serde(default)]
                result: Value,
                #[serde(default)]
                error: Option<String>,
            }
            let payload: ExtResultPayload = match serde_json::from_str(&body) {
                Ok(v) => v,
                Err(e) => {
                    send_json(stream, "400 Bad Request", &json!({ "error": format!("invalid JSON: {e}") }).to_string());
                    return;
                }
            };
            let ok = ext_bridge_resolve(&payload.id, payload.ok, payload.result, payload.error);
            send_json(stream, "200 OK", &json!({ "ok": ok }).to_string());
        }
        ("POST", "/v1/runs") => {
            let payload: StartRunPayload = match serde_json::from_str(&body) {
                Ok(p) => p,
                Err(e) => {
                    send_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "error": format!("invalid JSON: {e}") }).to_string(),
                    );
                    return;
                }
            };
            let permission_mode = match sanitize_daemon_permission_mode(payload.permission_mode) {
                Ok(m) => m,
                Err(msg) => {
                    send_json(stream, "403 Forbidden", &json!({ "error": msg }).to_string());
                    return;
                }
            };
            match start_engine_run_inner(
                engine_state,
                store_state,
                payload.workspace_id,
                payload.provider,
                payload.model,
                payload.repo_cwd,
                payload.prompt,
                payload.session_id,
                payload.secret_name,
                payload.max_turns,
                Some(permission_mode),
                None,
                None,
                None,
                None,
                None,
            ) {
                Ok(handle) => send_json(stream, "202 Accepted", &json!(handle).to_string()),
                Err(e) => send_json(stream, "400 Bad Request", &json!({ "error": e }).to_string()),
            }
        }
        ("GET", p) if p.starts_with("/v1/runs/") => {
            let run_id = p.strip_prefix("/v1/runs/").unwrap_or("");
            if run_id.is_empty() || run_id.contains('/') {
                send_json(stream, "404 Not Found", &json!({ "error": "invalid run id" }).to_string());
                return;
            }
            match poll_engine_run_inner(engine_state, run_id) {
                Ok(snap) => send_json(stream, "200 OK", &json!(snap).to_string()),
                Err(e) => send_json(stream, "404 Not Found", &json!({ "error": e }).to_string()),
            }
        }
        ("POST", p) if p.starts_with("/v1/runs/") && p.ends_with("/approve") => {
            let run_id = p
                .strip_prefix("/v1/runs/")
                .and_then(|s| s.strip_suffix("/approve"))
                .unwrap_or("");
            if run_id.is_empty() || run_id.contains('/') {
                send_json(stream, "404 Not Found", &json!({ "error": "invalid run id" }).to_string());
                return;
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ApprovePayload {
                call_id: String,
                decision: ApprovalDecision,
            }
            let payload: ApprovePayload = match serde_json::from_str(&body) {
                Ok(v) => v,
                Err(e) => {
                    send_json(stream, "400 Bad Request", &json!({ "error": format!("invalid JSON: {e}") }).to_string());
                    return;
                }
            };
            match approve_engine_run_inner(engine_state, run_id, &payload.call_id, payload.decision) {
                Ok(val) => send_json(stream, "200 OK", &val.to_string()),
                Err(e) => send_json(stream, "404 Not Found", &json!({ "error": e }).to_string()),
            }
        }
        ("POST", p) if p.starts_with("/v1/runs/") && p.ends_with("/cancel") => {
            let run_id = p
                .strip_prefix("/v1/runs/")
                .and_then(|s| s.strip_suffix("/cancel"))
                .unwrap_or("");
            if run_id.is_empty() || run_id.contains('/') {
                send_json(stream, "404 Not Found", &json!({ "error": "invalid run id" }).to_string());
                return;
            }
            match cancel_engine_run_inner(engine_state, run_id) {
                Ok(val) => send_json(stream, "200 OK", &val.to_string()),
                Err(e) => send_json(stream, "404 Not Found", &json!({ "error": e }).to_string()),
            }
        }
        _ => send_json(stream, "404 Not Found", &json!({ "error": "route not found" }).to_string()),
    }
}

fn spawn_daemon(
    requested_port: u16,
    engine_state: AgentEngineState,
    store_state: AgentStoreState,
) -> Result<(RunningDaemon, String), String> {
    let listener = TcpListener::bind(("127.0.0.1", requested_port))
        .map_err(|e| format!("Failed binding loopback daemon on 127.0.0.1:{requested_port}: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading bound daemon address: {e}"))?
        .port();
    let token = generate_bearer_token()?;
    let token_worker = token.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);

    let thread = thread::spawn(move || {
        let active_workers = Arc::new(AtomicUsize::new(0));
        for incoming in listener.incoming() {
            if stop_worker.load(Ordering::Relaxed) {
                break;
            }
            let Ok(mut stream) = incoming else {
                continue;
            };
            if stop_worker.load(Ordering::Relaxed) {
                break;
            }
            if active_workers.fetch_add(1, Ordering::AcqRel) >= MAX_CONCURRENT_CONNECTIONS {
                active_workers.fetch_sub(1, Ordering::AcqRel);
                send_json(
                    &mut stream,
                    "503 Service Unavailable",
                    &json!({ "error": "too many concurrent connections" }).to_string(),
                );
                continue;
            }
            let worker_counter = Arc::clone(&active_workers);
            let tok = token_worker.clone();
            let eng = engine_state.clone();
            let st = store_state.clone();
            thread::spawn(move || {
                let _worker_guard = WorkerGuard(worker_counter);
                handle_request(&mut stream, port, &tok, &eng, &st);
            });
        }
    });

    Ok((
        RunningDaemon {
            port,
            stop,
            thread: Some(thread),
        },
        token,
    ))
}

#[tauri::command]
pub fn daemon_status(state: State<'_, DaemonState>) -> Result<DaemonStatus, String> {
    let guard = state.0.lock().map_err(|_| "daemon lock poisoned")?;
    match guard.as_ref() {
        Some(d) => Ok(DaemonStatus {
            running: true,
            port: d.port,
            url: format!("http://127.0.0.1:{}", d.port),
            extension_connected: extension_connected(),
        }),
        None => Ok(DaemonStatus {
            running: false,
            port: DEFAULT_DAEMON_PORT,
            url: format!("http://127.0.0.1:{DEFAULT_DAEMON_PORT}"),
            extension_connected: false,
        }),
    }
}

#[tauri::command]
pub fn daemon_start(
    daemon_state: State<'_, DaemonState>,
    engine_state: State<'_, AgentEngineState>,
    store_state: State<'_, AgentStoreState>,
    port: Option<u16>,
) -> Result<DaemonStartResult, String> {
    let requested = port.unwrap_or(DEFAULT_DAEMON_PORT);
    if requested != 0 && requested < 1024 {
        return Err("Daemon port must be between 1024 and 65535".into());
    }
    daemon_state.stop();
    let (running, token) = spawn_daemon(
        requested,
        engine_state.inner().clone(),
        store_state.inner().clone(),
    )?;
    let bound_port = running.port;
    *daemon_state.0.lock().map_err(|_| "daemon lock poisoned")? = Some(running);
    Ok(DaemonStartResult {
        running: true,
        port: bound_port,
        url: format!("http://127.0.0.1:{bound_port}"),
        token,
    })
}

#[tauri::command]
pub fn daemon_stop(state: State<'_, DaemonState>) -> Result<DaemonStatus, String> {
    state.stop();
    Ok(DaemonStatus {
        running: false,
        port: DEFAULT_DAEMON_PORT,
        url: format!("http://127.0.0.1:{DEFAULT_DAEMON_PORT}"),
        extension_connected: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_store::create_session;

    fn http_get(port: u16, path: &str, auth: Option<&str>) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let auth_hdr = auth
            .map(|t| format!("Authorization: Bearer {t}\r\n"))
            .unwrap_or_default();
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth_hdr}Connection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    fn parse_over_tcp(raw: &[u8]) -> ParsedRequest {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = raw.to_vec();
        let client = thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            let _ = s.write_all(&payload);
            let _ = s.shutdown(std::net::Shutdown::Write);
        });
        let (mut server, _) = listener.accept().unwrap();
        let res = read_http_request(&mut server);
        client.join().unwrap();
        res
    }

    #[test]
    fn host_and_origin_validation_blocks_rebinding_and_allows_mv3_extension() {
        assert!(host_allowed(Some("127.0.0.1:48129"), 48129));
        assert!(host_allowed(Some("localhost:48129"), 48129));
        assert!(host_allowed(Some("[::1]:48129"), 48129));
        assert!(!host_allowed(Some("127.0.0.1"), 48129));
        assert!(!host_allowed(Some("evil.example:48129"), 48129));
        assert!(!host_allowed(None, 48129));

        assert!(origin_allowed(None, 48129));
        assert!(origin_allowed(Some("http://127.0.0.1:48129"), 48129));
        assert!(origin_allowed(
            Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop"),
            48129
        ));
        assert!(!origin_allowed(Some("https://evil.example"), 48129));
        assert!(!origin_allowed(Some("null"), 48129));
        assert!(!origin_allowed(Some("http://127.0.0.1:9999"), 48129));
    }

    #[test]
    fn daemon_parser_rejects_duplicates_chunked_and_truncated_body() {
        assert!(matches!(
            parse_over_tcp(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:1\r\nHost: evil:1\r\n\r\n"),
            ParsedRequest::Error("400 Bad Request", _)
        ));
        assert!(matches!(
            parse_over_tcp(
                b"POST /v1/runs HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}"
            ),
            ParsedRequest::Error("400 Bad Request", _)
        ));
        assert!(matches!(
            parse_over_tcp(
                b"GET /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1:1\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\n\r\n"
            ),
            ParsedRequest::Error("400 Bad Request", _)
        ));
        assert!(matches!(
            parse_over_tcp(
                b"POST /v1/runs HTTP/1.1\r\nHost: 127.0.0.1:1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
            ),
            ParsedRequest::Error("400 Bad Request", "chunked encoding not supported")
        ));
        assert!(matches!(
            parse_over_tcp(
                b"POST /v1/runs HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: 20\r\n\r\nshort"
            ),
            ParsedRequest::Error("400 Bad Request", "incomplete body")
        ));
        assert!(matches!(
            parse_over_tcp(
                b"POST /v1/runs HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: bad\r\n\r\n"
            ),
            ParsedRequest::Error("400 Bad Request", "invalid content-length")
        ));
    }

    #[test]
    fn daemon_disallows_bypass_permission_mode_and_defaults_to_ask() {
        use crate::agent_engine::PermissionMode;
        assert_eq!(sanitize_daemon_permission_mode(None).unwrap(), PermissionMode::Ask);
        assert_eq!(
            sanitize_daemon_permission_mode(Some(PermissionMode::Manual)).unwrap(),
            PermissionMode::Manual
        );
        assert!(sanitize_daemon_permission_mode(Some(PermissionMode::Bypass)).is_err());
    }

    #[test]
    fn constant_time_bearer_auth_checks_exact_token() {
        let mut hdrs = HashMap::new();
        hdrs.insert("authorization".into(), "Bearer abcdef1234".into());
        assert!(authorize_header(&hdrs, "abcdef1234"));
        assert!(!authorize_header(&hdrs, "abcdef1235"));
        assert!(!authorize_header(&hdrs, "abcdef123"));
        assert!(!authorize_header(&HashMap::new(), "abcdef1234"));
    }

    #[test]
    fn loopback_daemon_serves_health_rejects_unauth_and_lists_sessions() {
        let store = AgentStoreState::open_in_memory().unwrap();
        {
            let conn = store.0.lock().unwrap();
            create_session(&conn, "company", "Daemon test", "/tmp", "openrouter", "openai/gpt-4o-mini").unwrap();
        }
        let engine = AgentEngineState::default();
        let (running, token) = spawn_daemon(0, engine, store).unwrap();
        let port = running.port;
        let state = DaemonState(Mutex::new(Some(running)));

        let health = http_get(port, "/health", None);
        assert!(health.starts_with("HTTP/1.1 200 OK"));
        assert!(health.contains("kova-daemon"));

        let unauth = http_get(port, "/v1/sessions?workspaceId=company", None);
        assert!(unauth.starts_with("HTTP/1.1 401 Unauthorized"));

        let bad_tok = http_get(port, "/v1/sessions?workspaceId=company", Some("wrong"));
        assert!(bad_tok.starts_with("HTTP/1.1 401 Unauthorized"));

        let ok = http_get(port, "/v1/sessions?workspaceId=company", Some(&token));
        assert!(ok.starts_with("HTTP/1.1 200 OK"));
        assert!(ok.contains("Daemon test"));

        state.stop();
    }

    #[test]
    fn extension_bridge_queues_and_resolves_jobs() {
        {
            let (mtx, _) = ext_bridge();
            let mut g = mtx.lock().unwrap();
            g.pending.clear();
            g.inflight.clear();
            g.results.clear();
            g.last_ext_poll_ms = Some(now_epoch_ms());
        }
        let h = thread::spawn(|| {
            run_extension_action("list_tabs", json!({}), Duration::from_secs(2))
        });
        thread::sleep(Duration::from_millis(60));
        let job = ext_bridge_poll().expect("expected queued extension job");
        assert_eq!(job.action, "list_tabs");
        assert!(ext_bridge_resolve(&job.id, true, json!([{ "title": "Docs" }]), None));
        let res = h.join().unwrap().unwrap();
        assert_eq!(res[0]["title"], "Docs");
    }

    #[test]
    fn extension_bridge_prunes_expired_jobs_and_never_wipes_live_results() {
        let mut bridge = ExtBridge::default();
        let now = Instant::now();
        // Expired pending job must be pruned rather than dispatched.
        bridge.pending.push_back(ExtJob {
            id: "expired".into(),
            action: "click".into(),
            args: json!({}),
            expires_at: now - Duration::from_secs(1),
        });
        bridge.inflight.insert("expired".into(), now - Duration::from_secs(1));
        bridge.pending.push_back(ExtJob {
            id: "live".into(),
            action: "list_tabs".into(),
            args: json!({}),
            expires_at: now + Duration::from_secs(10),
        });
        bridge.inflight.insert("live".into(), now + Duration::from_secs(10));
        prune_ext_bridge_locked(&mut bridge, now);
        assert_eq!(bridge.pending.len(), 1);
        assert_eq!(bridge.pending[0].id, "live");
        assert!(!ext_bridge_resolve_at(&mut bridge, "expired", true, json!({}), None, now));

        // Filling past EXT_MAX_RESULTS must evict only the oldest entry, never clear live entries.
        bridge.results.insert(
            "newest-live".into(),
            ExtResultEntry {
                value: Ok(json!({ "keep": true })),
                expires_at: now + Duration::from_secs(120),
            },
        );
        for i in 0..(EXT_MAX_RESULTS + 5) {
            let id = format!("fill-{i}");
            bridge.inflight.insert(id.clone(), now + Duration::from_secs(10));
            assert!(ext_bridge_resolve_at(&mut bridge, &id, true, json!({ "i": i }), None, now));
        }
        assert_eq!(bridge.results.len(), EXT_MAX_RESULTS);
        assert!(bridge.results.contains_key("newest-live"));
    }

    #[test]
    fn extension_connected_recency_and_camel_case_serialization() {
        let now = 100_000;
        assert!(!is_extension_connected(None, now));
        assert!(!is_extension_connected(Some(0), now));
        assert!(is_extension_connected(Some(now), now));
        assert!(is_extension_connected(Some(now - 1_000), now));
        assert!(is_extension_connected(Some(now - EXT_CONNECTED_TTL_MS), now));
        assert!(!is_extension_connected(Some(now - EXT_CONNECTED_TTL_MS - 1), now));
        assert!(is_extension_connected(Some(now + 2_000), now));

        let status = DaemonStatus {
            running: true,
            port: DEFAULT_DAEMON_PORT,
            url: format!("http://127.0.0.1:{DEFAULT_DAEMON_PORT}"),
            extension_connected: true,
        };
        let json = serde_json::to_value(&status).expect("serialize DaemonStatus");
        assert_eq!(json["extensionConnected"], true);
        assert_eq!(json["running"], true);
        assert_eq!(json["port"], DEFAULT_DAEMON_PORT);
        assert_eq!(json.get("extension_connected"), None);
    }
}
