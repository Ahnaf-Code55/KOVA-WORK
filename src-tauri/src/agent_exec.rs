//! Agent Execution Engine — supports BOTH:
//! 1. Subscription CLI runs (`providerId`, `repoCwd`, `prompt`) spawning
//!    allowlisted local CLIs (`claude`, `codex`, `gemini`, `opencode`) inside
//!    canonicalized trusted repositories.
//! 2. Direct HTTPS API completion runs (`workspaceId`, `routeId`, `prompt`,
//!    `effort`, matching PR #266) using Vault keys read in-process from
//!    `secrets.rs`, enforcing `governor.rs` circuit breakers & budget caps,
//!    and streaming SSE chunks/usage for Anthropic, OpenAI-compatible, and
//!    Gemini endpoints via `curl --config -` (headers piped via stdin — zero
//!    new crates, zero argv secret exposure).
//!
//! Security invariants:
//! - No shell interpolation (`Command::new` directly).
//! - Remote endpoints enforce TLS 1.2+ and `--max-redirs 0`; plain `http://`
//!   is restricted strictly to loopback hosts (`validate_base_url`).
//! - Vault secret values are never logged, never placed in URL query strings
//!   or CLI argv, and scrubbed from error strings before returning to UI.

use crate::extensions::build_session_extensions_context;
use crate::governor::{harness_budget_check, open_breaker_ids, record_breaker_internal};
use crate::harness::{read_trusted_repos, resolve_trusted_repo_with_list, HarnessLock};
use crate::providers::{
    default_providers, is_kilo_auto_free, is_opencode_inference, lookup_provider_base_url,
    opencode_session_header, validate_base_url, validate_opencode_model,
};
use crate::router::{
    estimate_cost_usd, load_router_config_internal, record_route_outcome_internal, RouteEntry,
};
use crate::secrets::read_secret_internal;
use crate::util::{no_window, PrivateTempBody};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tauri::State;

const MAX_PROMPT_BYTES: usize = 64 * 1024;
const MAX_CLI_PROMPT_BYTES: usize = 32 * 1024;
const MAX_EXTENSIONS_CONTEXT_BYTES: usize = 2048;
const MAX_OUTPUT_BYTES: usize = 256 * 1024;

pub fn bind_prompt_with_extensions(
    prompt: &str,
    ext_context: Option<&str>,
    max_bytes: usize,
) -> String {
    let clean_prompt = prompt.trim();
    let Some(ctx) = ext_context.map(str::trim).filter(|s| !s.is_empty()) else {
        return clean_prompt.to_string();
    };
    let combined = format!("{ctx}\n\n{clean_prompt}");
    if combined.len() <= max_bytes {
        combined
    } else {
        clean_prompt.to_string()
    }
}
const MAX_STORED_RUNS: usize = 16;
const HTTP_TIMEOUT_SECS: u64 = 120;
const PIPE_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

struct ReaderSignal {
    done: Mutex<bool>,
    cv: Condvar,
}

impl ReaderSignal {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            done: Mutex::new(false),
            cv: Condvar::new(),
        })
    }

    fn mark_done(&self) {
        if let Ok(mut g) = self.done.lock() {
            *g = true;
            self.cv.notify_all();
        }
    }

    fn wait_timeout(&self, timeout: Duration) -> bool {
        let Ok(mut g) = self.done.lock() else {
            return false;
        };
        let deadline = std::time::Instant::now() + timeout;
        while !*g {
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let Ok((next, _)) = self.cv.wait_timeout(g, deadline - now) else {
                return false;
            };
            g = next;
        }
        true
    }
}

struct DoneGuard(Arc<ReaderSignal>);
impl Drop for DoneGuard {
    fn drop(&mut self) {
        self.0.mark_done();
    }
}

fn join_reader_bounded(pair: Option<(JoinHandle<()>, Arc<ReaderSignal>)>, timeout: Duration) {
    if let Some((handle, sig)) = pair {
        if sig.wait_timeout(timeout) {
            let _ = handle.join();
        }
    }
}

static RUN_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentRunStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: Option<f64>,
}

struct RunBuffer {
    cli_session: Option<String>,
    output: String,
    status: AgentRunStatus,
    usage: Option<AgentRunUsage>,
    done: bool,
    exit_code: Option<i32>,
    error: Option<String>,
}

fn opencode_event(line: &str) -> (Option<String>, Option<String>, Option<String>) {
    let Ok(event) = serde_json::from_str::<Value>(line) else {
        return (None, None, None);
    };
    let session = event
        .get("sessionID")
        .and_then(Value::as_str)
        .filter(|s| valid_opencode_session(s))
        .map(str::to_owned);
    let text = (event.get("type").and_then(Value::as_str) == Some("text"))
        .then(|| {
            event
                .pointer("/part/text")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .flatten();
    let error = (event.get("type").and_then(Value::as_str) == Some("error")).then(|| {
        let message: String = event
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("OpenCode request failed")
            .chars()
            .take(400)
            .collect();
        match event.pointer("/error/retryAfterMs").and_then(Value::as_u64) {
            Some(ms) if ms > 0 => format!(
                "{message} Retry after about {} minutes.",
                ms.div_ceil(60_000)
            ),
            _ => message,
        }
    });
    (text, error, session)
}

fn valid_opencode_session(id: &str) -> bool {
    id.starts_with("ses_")
        && id.len() <= 96
        && id[4..].bytes().all(|b| b.is_ascii_alphanumeric())
        && id.len() > 4
}

struct ActiveRun {
    buf: Arc<Mutex<RunBuffer>>,
    child: Arc<Mutex<Option<Child>>>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct AgentExecState(Mutex<HashMap<String, ActiveRun>>);

impl AgentExecState {
    pub fn kill_all(&self) {
        if let Ok(mut runs) = self.0.lock() {
            for run in runs.values_mut() {
                run.cancelled.store(true, Ordering::Relaxed);
                if let Ok(mut guard) = run.child.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                    }
                }
            }
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunHandle {
    pub run_id: String,
    pub provider_id: String,
    pub bin: String,
    pub repo_cwd: String,
}

/// Superset snapshot satisfying BOTH PR #266 direct-run parser and `KovaWorkRun.tsx`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunPoll {
    pub cli_session: Option<String>,
    pub run_id: String,
    pub status: AgentRunStatus,
    pub text: String,
    pub usage: Option<AgentRunUsage>,
    pub chunk: String,
    pub next_offset: usize,
    pub done: bool,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiProtocol {
    Anthropic,
    OpenAiCompat,
    Gemini,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HttpRequestPlan {
    pub protocol: ApiProtocol,
    pub url: String,
    pub is_loopback_http: bool,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

pub fn validate_cli_model(raw: &str) -> Result<String, String> {
    let model = raw.trim();
    if model.is_empty() || model.len() > 96 {
        return Err("Model ID must be 1-96 characters".into());
    }
    let mut bytes = model.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric()
        || !bytes.all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'+' | b'-')
        })
    {
        return Err("Model ID may only start with a letter/digit and contain letters, digits, '.', '_', ':', '/', '+', '-'".into());
    }
    Ok(model.to_string())
}

pub fn build_cli_invocation(
    provider_id: &str,
    prompt: &str,
) -> Result<(&'static str, Vec<String>), String> {
    build_cli_invocation_with_model(provider_id, prompt, None)
}

pub fn build_cli_invocation_with_model(
    provider_id: &str,
    prompt: &str,
    model: Option<&str>,
) -> Result<(&'static str, Vec<String>), String> {
    let clean_prompt = prompt.trim();
    if clean_prompt.is_empty() {
        return Err("Prompt cannot be empty".into());
    }
    if clean_prompt.len() > MAX_CLI_PROMPT_BYTES {
        return Err(format!("Prompt exceeds {MAX_CLI_PROMPT_BYTES} byte limit"));
    }
    let clean_model = match model.map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(validate_cli_model(m)?),
        None => None,
    };
    match provider_id.trim().to_ascii_lowercase().as_str() {
        "claude-sub" => {
            let mut args = vec!["-p".into()];
            if let Some(m) = clean_model {
                args.push("--model".into());
                args.push(m);
            }
            args.push("--".into());
            args.push(clean_prompt.into());
            Ok(("claude", args))
        }
        "codex-sub" => {
            let mut args = vec!["exec".into()];
            if let Some(m) = clean_model {
                args.push("-m".into());
                args.push(m);
            }
            args.push("--".into());
            args.push(clean_prompt.into());
            Ok(("codex", args))
        }
        "gemini-sub" => {
            let mut args = Vec::new();
            if let Some(m) = clean_model {
                args.push("-m".into());
                args.push(m);
            }
            args.push(format!("-p={clean_prompt}"));
            Ok(("gemini", args))
        }
        "opencode-sub" => {
            let mut args = vec!["run".into()];
            if let Some(m) = clean_model {
                args.push("-m".into());
                args.push(m);
            }
            args.push("--".into());
            args.push(clean_prompt.into());
            Ok(("opencode", args))
        }
        other => Err(format!(
            "Provider '{other}' is not a supported subscription CLI (use claude-sub, codex-sub, gemini-sub, or opencode-sub)"
        )),
    }
}

fn max_tokens_for_effort(effort: Option<&str>) -> u64 {
    match effort
        .unwrap_or("medium")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "low" => 1024,
        "medium" => 2048,
        "high" => 4096,
        "extra" | "max" => 8192,
        _ => 2048,
    }
}

fn protocol_and_default_base(provider: &str) -> Result<(ApiProtocol, String), String> {
    let key = provider.trim().to_ascii_lowercase();
    if matches!(key.as_str(), "anthropic" | "anthropic-api" | "claude") {
        return Ok((
            ApiProtocol::Anthropic,
            "https://api.anthropic.com/v1".into(),
        ));
    }
    if matches!(key.as_str(), "gemini" | "gemini-api" | "google") {
        return Ok((
            ApiProtocol::Gemini,
            "https://generativelanguage.googleapis.com/v1beta".into(),
        ));
    }
    let canonical = match key.as_str() {
        "qwen" => "dashscope",
        "kimi" => "moonshot",
        "github" => "github-models",
        "lm-studio" => "lmstudio",
        "opencode" => "opencode-zen",
        "token-harbor" | "token_harbor" => "tokenharbor",
        "kilo" | "kilo-code" | "kilo_code" => "kilocode",
        other => other,
    };
    if let Some(cfg) = default_providers()
        .into_iter()
        .find(|p| p.id == canonical || p.id.starts_with(&format!("{canonical}-")))
    {
        if let Some(base) = cfg.base_url {
            return Ok((ApiProtocol::OpenAiCompat, base));
        }
    }
    let base = lookup_provider_base_url(canonical).ok_or_else(|| {
        format!(
            "Unsupported direct API provider '{key}'. Add any OpenAI-compatible endpoint in Settings → Providers."
        )
    })?;
    Ok((ApiProtocol::OpenAiCompat, base))
}

fn redact_secret(text: &str, secret: Option<&str>) -> String {
    let Some(s) = secret else {
        return text.to_string();
    };
    if s.is_empty() {
        return text.to_string();
    }
    text.replace(s, "[REDACTED]")
}

fn escape_curl_value(raw: &str) -> Result<String, String> {
    if raw.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
        return Err("Request value contains invalid control characters".into());
    }
    Ok(raw.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn build_http_request(
    route: &RouteEntry,
    prompt: &str,
    effort: Option<&str>,
    secret: Option<&str>,
) -> Result<HttpRequestPlan, String> {
    let clean_prompt = prompt.trim();
    if clean_prompt.is_empty() || clean_prompt.contains('\0') {
        return Err("Prompt must be non-empty and free of NUL bytes".into());
    }
    if clean_prompt.len() > MAX_PROMPT_BYTES {
        return Err(format!("Prompt exceeds {MAX_PROMPT_BYTES} byte limit"));
    }

    let (protocol, raw_base) = protocol_and_default_base(&route.provider)?;
    let base = validate_base_url(&raw_base)?;
    let is_loopback_http = base.starts_with("http://");
    validate_opencode_model(&base, &route.model)?;
    let max_tokens = max_tokens_for_effort(effort);

    let mut headers = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "text/event-stream".to_string()),
    ];

    if is_opencode_inference(&base) {
        let mut nonce = [0u8; 16];
        getrandom::getrandom(&mut nonce)
            .map_err(|e| format!("Session ID generation failed: {e}"))?;
        if let Some(header) = opencode_session_header(&base, &format!("{nonce:?}")) {
            headers.push(header);
        }
    }
    let (url, body) = match protocol {
        ApiProtocol::Anthropic => {
            let key = secret.filter(|s| !s.is_empty()).ok_or("Missing Vault API key for Anthropic route. Save it in Settings → Providers or Vault.")?;
            headers.push(("x-api-key".into(), key.to_string()));
            headers.push(("anthropic-version".into(), "2023-06-01".into()));
            (
                format!("{base}/messages"),
                json!({
                    "model": route.model,
                    "max_tokens": max_tokens,
                    "stream": true,
                    "messages": [{ "role": "user", "content": clean_prompt }]
                })
                .to_string(),
            )
        }
        ApiProtocol::Gemini => {
            let key = secret.filter(|s| !s.is_empty()).ok_or(
                "Missing Vault API key for Gemini route. Save it in Settings → Providers or Vault.",
            )?;
            if route
                .model
                .bytes()
                .any(|b| !(b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')))
            {
                return Err("Invalid Gemini model name".into());
            }
            // Key goes in header, NEVER in URL query string.
            headers.push(("x-goog-api-key".into(), key.to_string()));
            (
                format!(
                    "{base}/models/{}:streamGenerateContent?alt=sse",
                    route.model
                ),
                json!({
                    "contents": [{ "role": "user", "parts": [{ "text": clean_prompt }] }],
                    "generationConfig": { "maxOutputTokens": max_tokens }
                })
                .to_string(),
            )
        }
        ApiProtocol::OpenAiCompat => {
            if let Some(key) = secret.filter(|s| !s.is_empty()) {
                headers.push(("Authorization".into(), format!("Bearer {key}")));
            } else if !is_loopback_http && !is_kilo_auto_free(&base, &route.model) {
                return Err(format!(
                    "Missing Vault API key for provider '{}'. Save it in Settings → Providers or Vault.",
                    route.provider
                ));
            }
            let mut payload = json!({
                "model": route.model,
                "max_tokens": max_tokens,
                "stream": true,
                "messages": [{ "role": "user", "content": clean_prompt }]
            });
            if !is_loopback_http {
                payload["stream_options"] = json!({ "include_usage": true });
            }
            (format!("{base}/chat/completions"), payload.to_string())
        }
    };

    Ok(HttpRequestPlan {
        protocol,
        url,
        is_loopback_http,
        headers,
        body,
    })
}

pub fn should_trip_direct_breaker(err: &str) -> bool {
    let lower = err.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const CLIENT_STATUS_CODES: &[&str] = &["400", "401", "403", "404", "405", "413", "415", "422"];
    let bytes = lower.as_bytes();
    for code in CLIENT_STATUS_CODES {
        let cb = code.as_bytes();
        let mut idx = 0usize;
        while idx + cb.len() <= bytes.len() {
            if &bytes[idx..idx + cb.len()] == cb {
                let prev_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
                let next_ok =
                    idx + cb.len() == bytes.len() || !bytes[idx + cb.len()].is_ascii_alphanumeric();
                if prev_ok && next_ok {
                    return false;
                }
            }
            idx += 1;
        }
    }
    const NON_TRIP_SUBSTRINGS: &[&str] = &[
        "missing vault api key",
        "invalid api key",
        "incorrect api key",
        "authentication failed",
        "authentication_error",
        "unauthorized",
        "forbidden",
        "bad request",
        "invalid_request_error",
        "invalid gemini model",
        "invalid model",
        "model not found",
        "not_found_error",
        "payload too large",
        "unsupported media type",
        "unprocessable",
        "failed starting https client",
        "failed writing request config",
        "failed creating temp",
        "temp body",
        "private temp",
        "prompt must be non-empty",
        "request value contains invalid",
        "returned an empty response",
        "unsupported direct api provider",
    ];
    !NON_TRIP_SUBSTRINGS.iter().any(|pat| lower.contains(pat))
}

pub fn build_curl_config(plan: &HttpRequestPlan, timeout_secs: u64) -> Result<String, String> {
    let mut cfg = String::new();
    cfg.push_str("silent\nshow-error\nno-buffer\nfail-with-body\n");
    cfg.push_str(&format!("max-time = {timeout_secs}\n"));
    cfg.push_str("connect-timeout = 10\n");
    cfg.push_str("speed-limit = 1\n");
    cfg.push_str("speed-time = 20\n");
    cfg.push_str("max-redirs = 0\n");
    if plan.is_loopback_http {
        cfg.push_str("proto = \"=http\"\n");
        cfg.push_str("noproxy = \"127.0.0.1,localhost,::1\"\n");
    } else {
        cfg.push_str("proto = \"=https\"\n");
        cfg.push_str("tlsv1.2\n");
    }
    cfg.push_str("request = \"POST\"\n");
    for (k, v) in &plan.headers {
        let ek = escape_curl_value(k)?;
        let ev = escape_curl_value(v)?;
        cfg.push_str(&format!("header = \"{ek}: {ev}\"\n"));
    }
    let eurl = escape_curl_value(&plan.url)?;
    cfg.push_str(&format!("url = \"{eurl}\"\n"));
    Ok(cfg)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ParsedSseChunk {
    pub delta: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub done: bool,
    /// Provider emitted a completion signal (stop reason, finish reason, [DONE], message_stop).
    pub terminal: bool,
    pub error: Option<String>,
}

fn extract_json_error_text(val: &Value) -> Option<String> {
    let err_field = val.get("error").filter(|v| !v.is_null());
    let is_error_type = val.get("type").and_then(Value::as_str) == Some("error");
    if err_field.is_none() && !is_error_type {
        return None;
    }
    let extracted = err_field
        .and_then(|e| {
            e.get("message")
                .and_then(Value::as_str)
                .or_else(|| e.as_str())
        })
        .or_else(|| val.get("message").and_then(Value::as_str))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| err_field.map(|e| e.to_string()))
        .unwrap_or_else(|| "Direct API stream returned an error".to_string());
    Some(extracted.chars().take(400).collect())
}

/// Parses a single SSE `data: ...` payload across Anthropic, OpenAI-compatible, and Gemini.
pub fn parse_sse_data_line(protocol: ApiProtocol, line: &str) -> ParsedSseChunk {
    let trimmed = line.trim();
    let Some(data) = trimmed.strip_prefix("data:") else {
        return ParsedSseChunk::default();
    };
    let payload = data.trim();
    if payload.is_empty() || payload == "[DONE]" {
        return ParsedSseChunk {
            done: payload == "[DONE]",
            terminal: payload == "[DONE]",
            ..ParsedSseChunk::default()
        };
    }
    let Ok(val) = serde_json::from_str::<Value>(payload) else {
        return ParsedSseChunk::default();
    };

    if let Some(err_msg) = extract_json_error_text(&val) {
        return ParsedSseChunk {
            done: true,
            error: Some(err_msg),
            ..ParsedSseChunk::default()
        };
    }

    let mut out = ParsedSseChunk::default();
    match protocol {
        ApiProtocol::Anthropic => {
            if val.get("type").and_then(Value::as_str) == Some("content_block_delta") {
                if let Some(t) = val
                    .get("delta")
                    .and_then(|d| d.get("text"))
                    .and_then(Value::as_str)
                {
                    out.delta.push_str(t);
                }
            } else if val.get("type").and_then(Value::as_str) == Some("message_stop") {
                out.done = true;
                out.terminal = true;
            } else if val.get("type").and_then(Value::as_str) == Some("message_delta")
                && val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                out.terminal = true;
            }
            if let Some(u) = val
                .get("message")
                .and_then(|m| m.get("usage"))
                .or_else(|| val.get("usage"))
            {
                out.input_tokens = u.get("input_tokens").and_then(Value::as_u64);
                out.output_tokens = u.get("output_tokens").and_then(Value::as_u64);
            }
        }
        ApiProtocol::OpenAiCompat => {
            if let Some(choice) = val
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
            {
                if let Some(t) = choice
                    .get("delta")
                    .and_then(|d| d.get("content"))
                    .and_then(Value::as_str)
                {
                    out.delta.push_str(t);
                }
                if choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    out.terminal = true;
                }
            }
            if let Some(u) = val.get("usage") {
                out.input_tokens = u.get("prompt_tokens").and_then(Value::as_u64);
                out.output_tokens = u.get("completion_tokens").and_then(Value::as_u64);
            }
        }
        ApiProtocol::Gemini => {
            if let Some(cand) = val
                .get("candidates")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
            {
                if cand
                    .get("finishReason")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    out.terminal = true;
                }
                if let Some(parts) = cand
                    .get("content")
                    .and_then(|c| c.get("parts"))
                    .and_then(Value::as_array)
                {
                    for part in parts {
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            out.delta.push_str(t);
                        }
                    }
                }
            }
            if let Some(u) = val.get("usageMetadata") {
                out.input_tokens = u.get("promptTokenCount").and_then(Value::as_u64);
                out.output_tokens = u.get("candidatesTokenCount").and_then(Value::as_u64);
            }
        }
    }
    out
}

fn append_capped(buf: &mut RunBuffer, bytes: &[u8]) {
    if bytes.is_empty() || buf.output.len() >= MAX_OUTPUT_BYTES {
        return;
    }
    let text = String::from_utf8_lossy(bytes);
    append_text_capped(buf, &text);
}

fn append_text_capped(buf: &mut RunBuffer, text: &str) {
    if text.is_empty() || buf.output.len() >= MAX_OUTPUT_BYTES {
        return;
    }
    let remaining = MAX_OUTPUT_BYTES - buf.output.len();
    if text.len() <= remaining {
        buf.output.push_str(text);
    } else {
        let mut cut = remaining;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        buf.output.push_str(&text[..cut]);
        buf.output.push_str("\n…[output capped at 256 KB]");
    }
}

fn slice_output_from(full: &str, offset: usize) -> (String, usize) {
    if offset >= full.len() {
        return (String::new(), full.len());
    }
    let mut start = offset;
    while start < full.len() && !full.is_char_boundary(start) {
        start += 1;
    }
    (full[start..].to_string(), full.len())
}

fn snapshot_from_buffer(run_id: &str, b: &RunBuffer, offset: Option<usize>) -> AgentRunPoll {
    let off = offset.unwrap_or(0);
    let (chunk, next_offset) = slice_output_from(&b.output, off);
    AgentRunPoll {
        cli_session: b.cli_session.clone(),
        run_id: run_id.to_string(),
        status: b.status.clone(),
        text: b.output.clone(),
        usage: b.usage.clone(),
        chunk,
        next_offset,
        done: b.done,
        exit_code: b.exit_code,
        error: b.error.clone(),
    }
}

fn prune_finished_runs(runs: &mut HashMap<String, ActiveRun>) {
    if runs.len() < MAX_STORED_RUNS {
        return;
    }
    let finished: Vec<String> = runs
        .iter()
        .filter(|(_, r)| r.buf.lock().map(|b| b.done).unwrap_or(false))
        .map(|(k, _)| k.clone())
        .collect();
    for id in finished {
        runs.remove(&id);
        if runs.len() < MAX_STORED_RUNS {
            break;
        }
    }
}

fn start_direct_api_run(
    state: State<'_, AgentExecState>,
    workspace_id: String,
    route_id: String,
    prompt: String,
    effort: Option<String>,
) -> Result<AgentRunHandle, String> {
    let ws = workspace_id.trim();
    if ws.is_empty()
        || ws.len() > 64
        || !ws
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("Invalid workspace ID".into());
    }
    let cfg = load_router_config_internal()?;
    let route = cfg
        .routes
        .into_iter()
        .find(|r| r.id == route_id.trim())
        .ok_or_else(|| format!("Unknown route: {route_id}"))?;
    if !route.enabled {
        return Err(format!("Route '{}' is disabled", route.id));
    }

    // Governor circuit-breaker guard.
    let open = open_breaker_ids();
    if open
        .iter()
        .any(|id| id == &route.id || id == &route.provider)
    {
        return Err(format!(
            "Circuit breaker is open for '{}'; reset it in Governor before retrying.",
            route.provider
        ));
    }

    // Governor budget guard (conservative estimate matching requested effort).
    let est_in = (prompt.len() / 4).max(1);
    let est_out = max_tokens_for_effort(effort.as_deref()) as usize;
    let est_cost = estimate_cost_usd(&route, est_in, est_out);
    if let Ok(budget) = harness_budget_check(1, 0.0, est_cost) {
        if !budget.allowed {
            return Err(format!("Budget exceeded: {}", budget.reason));
        }
    }

    // Bind enabled MCP servers / plugins / skills metadata (redacted, bounded).
    let ext_ctx = build_session_extensions_context(MAX_EXTENSIONS_CONTEXT_BYTES);
    let bound_prompt = bind_prompt_with_extensions(&prompt, ext_ctx.as_deref(), MAX_PROMPT_BYTES);

    // Read API key in-process only; never expose to renderer or logs.
    let secret = route.secret_name.as_deref().and_then(read_secret_internal);
    let plan = build_http_request(&route, &bound_prompt, effort.as_deref(), secret.as_deref())?;
    let curl_cfg = build_curl_config(&plan, HTTP_TIMEOUT_SECS)?;
    let body_file = PrivateTempBody::write(plan.body.as_bytes())?;
    let body_arg = body_file.curl_arg();

    let mut child = no_window(Command::new("curl"))
        .args(["--config", "-", "--data-binary", &body_arg])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed starting HTTPS client (curl): {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(curl_cfg.as_bytes())
            .map_err(|e| format!("Failed writing request config: {e}"))?;
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let run_id = format!("run-{}", RUN_SEQ.fetch_add(1, Ordering::Relaxed));
    let buf = Arc::new(Mutex::new(RunBuffer {
        cli_session: None,
        output: String::new(),
        status: AgentRunStatus::Running,
        usage: None,
        done: false,
        exit_code: None,
        error: None,
    }));
    let child_arc = Arc::new(Mutex::new(Some(child)));
    let cancelled = Arc::new(AtomicBool::new(false));

    {
        let mut runs = state.0.lock().map_err(|_| "agent exec lock poisoned")?;
        prune_finished_runs(&mut runs);
        runs.insert(
            run_id.clone(),
            ActiveRun {
                buf: Arc::clone(&buf),
                child: Arc::clone(&child_arc),
                cancelled: Arc::clone(&cancelled),
            },
        );
    }

    let started = std::time::Instant::now();
    let protocol = plan.protocol;
    let secret_owned = secret.clone();
    let route_for_thread = route.clone();
    let buf_out = Arc::clone(&buf);
    let buf_err = Arc::clone(&buf);
    let err_acc = Arc::new(Mutex::new(String::new()));

    let err_reader = stderr.map(|se| {
        let sig = ReaderSignal::new();
        let sig_w = Arc::clone(&sig);
        let err_acc_w = Arc::clone(&err_acc);
        let handle = thread::spawn(move || {
            let _done = DoneGuard(sig_w);
            let mut raw = Vec::new();
            let _ = se.take(16 * 1024).read_to_end(&mut raw);
            if let Ok(mut guard) = err_acc_w.lock() {
                *guard = String::from_utf8_lossy(&raw).trim().to_string();
            }
        });
        (handle, sig)
    });

    let child_wait = Arc::clone(&child_arc);
    let cancelled_w = Arc::clone(&cancelled);
    thread::spawn(move || {
        let _body_guard = body_file;
        let mut in_tok = 0u64;
        let mut out_tok = 0u64;
        let mut saw_usage = false;
        let mut non_sse_buf = String::new();
        let mut saw_delta = false;
        let mut saw_terminal = false;
        let mut sse_error: Option<String> = None;
        if let Some(so) = stdout {
            let reader = BufReader::new(so);
            for line_res in reader.lines() {
                if cancelled_w.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(line) = line_res else { break };
                let is_sse = line.trim_start().starts_with("data:");
                if !is_sse {
                    if non_sse_buf.len() < 4096 {
                        if !non_sse_buf.is_empty() {
                            non_sse_buf.push('\n');
                        }
                        let remain = 4096 - non_sse_buf.len();
                        let take_len = line.floor_char_boundary(remain.min(line.len()));
                        non_sse_buf.push_str(&line[..take_len]);
                    }
                    continue;
                }
                let parsed = parse_sse_data_line(protocol, &line);
                if parsed.terminal || parsed.done {
                    saw_terminal = true;
                }
                if let Some(err_msg) = parsed.error {
                    sse_error = Some(err_msg);
                    break;
                }
                if let Some(i) = parsed.input_tokens {
                    in_tok = i;
                    saw_usage = true;
                }
                if let Some(o) = parsed.output_tokens {
                    out_tok = o;
                    saw_usage = true;
                }
                if !parsed.delta.is_empty() {
                    saw_delta = true;
                    if let Ok(mut b) = buf_out.lock() {
                        append_text_capped(&mut b, &parsed.delta);
                    }
                }
                if parsed.done {
                    break;
                }
            }
        }

        let code = child_wait
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
            .and_then(|mut c| c.wait().ok())
            .and_then(|st| st.code());
        join_reader_bounded(err_reader, PIPE_JOIN_TIMEOUT);

        let was_cancelled = cancelled_w.load(Ordering::Relaxed);
        let stderr_raw = err_acc.lock().map(|s| s.clone()).unwrap_or_default();
        let err_raw = if let Some(ref e) = sse_error {
            e.clone()
        } else if code != Some(0) && !saw_delta {
            extract_http_error_message(&non_sse_buf).unwrap_or_else(|| stderr_raw.clone())
        } else if code == Some(0) && !saw_delta {
            extract_http_error_message(&non_sse_buf).unwrap_or_default()
        } else {
            stderr_raw.clone()
        };
        let ok = !was_cancelled && code == Some(0) && sse_error.is_none() && saw_delta;
        let latency_ms = started.elapsed().as_millis() as u64;
        let _ = record_route_outcome_internal(&route_for_thread.id, ok, latency_ms);
        if !was_cancelled {
            if ok {
                let _ = record_breaker_internal(
                    &route_for_thread.provider,
                    true,
                    Some(3),
                    Some(120_000),
                );
            } else {
                let breaker_ctx = if code == Some(28) {
                    "Direct API request timed out".to_string()
                } else {
                    format!("{err_raw}\n{stderr_raw}")
                };
                if should_trip_direct_breaker(&breaker_ctx) {
                    let _ = record_breaker_internal(
                        &route_for_thread.provider,
                        false,
                        Some(3),
                        Some(120_000),
                    );
                }
            }
        }

        if let Ok(mut b) = buf_err.lock() {
            let usage = if saw_usage {
                let cost = estimate_cost_usd(&route_for_thread, in_tok as usize, out_tok as usize);
                Some(AgentRunUsage {
                    input_tokens: in_tok,
                    output_tokens: out_tok,
                    total_tokens: in_tok.saturating_add(out_tok),
                    cost_usd: Some(cost),
                })
            } else {
                None
            };
            finalize_direct_run_buffer(
                &mut b,
                was_cancelled,
                code,
                &err_raw,
                secret_owned.as_deref(),
                usage,
                saw_terminal,
            );
        }
    });

    Ok(AgentRunHandle {
        run_id,
        provider_id: route.provider,
        bin: route.model,
        repo_cwd: ws.to_string(),
    })
}

fn start_cli_run(
    state: State<'_, AgentExecState>,
    harness_lock: State<'_, HarnessLock>,
    provider_id: String,
    repo_cwd: String,
    prompt: String,
    model: Option<String>,
    cli_session: Option<String>,
) -> Result<AgentRunHandle, String> {
    let ext_ctx = build_session_extensions_context(MAX_EXTENSIONS_CONTEXT_BYTES);
    let bound_prompt =
        bind_prompt_with_extensions(&prompt, ext_ctx.as_deref(), MAX_CLI_PROMPT_BYTES);
    let free_chat = provider_id == "opencode-sub"
        && model
            .as_deref()
            .is_some_and(crate::providers::is_opencode_cli_free_model);
    let (bin, mut args) =
        build_cli_invocation_with_model(&provider_id, &bound_prompt, model.as_deref())?;
    let trusted_repo = if free_chat {
        // Free models require OpenCode itself. Keep this chat tool-disabled.
        let dir = crate::util::hive_root()?.join("opencode-chat");
        crate::util::ensure_private_dir(&dir)?;
        crate::util::write_json_atomic(
            &dir.join("opencode.json"),
            &serde_json::json!({
                "agents": {"kova-chat": {"mode": "primary", "permissions": [{"action": "*", "resource": "*", "effect": "deny"}]}},
                "policies": [{"action": "tool.use", "resource": "*", "effect": "deny"}]
            }),
            16 * 1024,
        )?;
        args.splice(
            0..1,
            [
                "--standalone".into(),
                "run".into(),
                "--format".into(),
                "json".into(),
                "--agent".into(),
                "kova-chat".into(),
            ],
        );
        if let Some(session) = cli_session.as_deref().filter(|s| valid_opencode_session(s)) {
            args.splice(6..6, ["--session".into(), session.into()]);
        }
        dir
    } else {
        let _g = harness_lock.0.lock().map_err(|_| "harness lock poisoned")?;
        let trusted = read_trusted_repos()?;
        resolve_trusted_repo_with_list(Some(repo_cwd.clone()), &trusted)?
    };

    let mut child = no_window(Command::new(bin))
        .args(&args)
        .current_dir(&trusted_repo)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!("Failed starting '{bin}': {e}. Verify it is installed and signed in.")
        })?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let run_id = format!("run-{}", RUN_SEQ.fetch_add(1, Ordering::Relaxed));
    let buf = Arc::new(Mutex::new(RunBuffer {
        cli_session: None,
        output: String::new(),
        status: AgentRunStatus::Running,
        usage: None,
        done: false,
        exit_code: None,
        error: None,
    }));
    let child_arc = Arc::new(Mutex::new(Some(child)));
    let cancelled = Arc::new(AtomicBool::new(false));

    {
        let mut runs = state.0.lock().map_err(|_| "agent exec lock poisoned")?;
        prune_finished_runs(&mut runs);
        runs.insert(
            run_id.clone(),
            ActiveRun {
                buf: Arc::clone(&buf),
                child: Arc::clone(&child_arc),
                cancelled: Arc::clone(&cancelled),
            },
        );
    }

    let out_reader = stdout.map(|so| {
        let b = Arc::clone(&buf);
        let sig = ReaderSignal::new();
        let sig_w = Arc::clone(&sig);
        let handle = thread::spawn(move || {
            let _done = DoneGuard(sig_w);
            if free_chat {
                use std::io::BufRead;
                for line in std::io::BufReader::new(so).lines().map_while(Result::ok) {
                    let (text, error, session) = opencode_event(&line);
                    if let Ok(mut guard) = b.lock() {
                        if let Some(text) = text {
                            append_capped(&mut guard, text.as_bytes());
                        }
                        if let Some(error) = error {
                            guard.error = Some(error);
                        }
                        if session.is_some() {
                            guard.cli_session = session;
                        }
                    }
                }
                return;
            }
            let mut reader = so;
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = b.lock() {
                            append_capped(&mut guard, &chunk[..n]);
                        }
                    }
                }
            }
        });
        (handle, sig)
    });
    let err_reader = stderr.map(|se| {
        let b = Arc::clone(&buf);
        let sig = ReaderSignal::new();
        let sig_w = Arc::clone(&sig);
        let handle = thread::spawn(move || {
            let _done = DoneGuard(sig_w);
            let mut reader = se;
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if !free_chat {
                            if let Ok(mut guard) = b.lock() {
                                append_capped(&mut guard, &chunk[..n]);
                            }
                        }
                    }
                }
            }
        });
        (handle, sig)
    });

    let wait_buf = Arc::clone(&buf);
    let wait_child = Arc::clone(&child_arc);
    let wait_cancelled = Arc::clone(&cancelled);
    thread::spawn(move || {
        let code = wait_child
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
            .and_then(|mut c| c.wait().ok())
            .and_then(|st| st.code());
        join_reader_bounded(out_reader, PIPE_JOIN_TIMEOUT);
        join_reader_bounded(err_reader, PIPE_JOIN_TIMEOUT);
        if let Ok(mut guard) = wait_buf.lock() {
            guard.exit_code = code;
            guard.done = true;
            if wait_cancelled.load(Ordering::Relaxed) {
                guard.status = AgentRunStatus::Cancelled;
            } else if free_chat && (guard.error.is_some() || guard.output.is_empty()) {
                guard.status = AgentRunStatus::Failed;
                if guard.error.is_none() {
                    guard.error = Some(
                        "OpenCode returned no response. Check its connection and free usage limit."
                            .into(),
                    );
                }
            } else if code == Some(0) {
                guard.status = AgentRunStatus::Completed;
            } else {
                guard.status = AgentRunStatus::Failed;
                guard.error = Some(format!("Exited with code {}", code.unwrap_or(-1)));
            }
        }
    });

    Ok(AgentRunHandle {
        run_id,
        provider_id,
        bin: bin.to_string(),
        repo_cwd: trusted_repo.to_string_lossy().to_string(),
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_run_start(
    app: tauri::AppHandle,
    prompt: String,
    provider_id: Option<String>,
    repo_cwd: Option<String>,
    workspace_id: Option<String>,
    route_id: Option<String>,
    effort: Option<String>,
    model: Option<String>,
    cli_session: Option<String>,
) -> Result<AgentRunHandle, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || {
        let state = app.state::<AgentExecState>();
        let harness_lock = app.state::<HarnessLock>();
        if let (Some(ws), Some(route)) = (workspace_id, route_id) {
            if !ws.trim().is_empty() && !route.trim().is_empty() {
                return start_direct_api_run(state, ws, route, prompt, effort);
            }
        }
        let pid = provider_id.ok_or_else(|| "Provide routeId or providerId".to_string())?;
        let cwd = if pid == "opencode-sub"
            && model
                .as_deref()
                .is_some_and(crate::providers::is_opencode_cli_free_model)
        {
            repo_cwd.unwrap_or_default()
        } else {
            repo_cwd.ok_or_else(|| "Provide repoCwd for CLI execution".to_string())?
        };
        start_cli_run(state, harness_lock, pid, cwd, prompt, model, cli_session)
    }).await
}

#[tauri::command]
pub fn agent_run_poll(
    state: State<'_, AgentExecState>,
    run_id: String,
    offset: Option<usize>,
) -> Result<AgentRunPoll, String> {
    let runs = state.0.lock().map_err(|_| "agent exec lock poisoned")?;
    let run = runs
        .get(&run_id)
        .ok_or_else(|| format!("Unknown run_id: {run_id}"))?;
    let guard = run.buf.lock().map_err(|_| "run buffer lock poisoned")?;
    Ok(snapshot_from_buffer(&run_id, &guard, offset))
}

fn extract_http_error_message(raw_non_sse: &str) -> Option<String> {
    let trimmed = raw_non_sse.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(msg) = val
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(Value::as_str)
            .or_else(|| val.get("message").and_then(Value::as_str))
        {
            let clean = msg.trim();
            if !clean.is_empty() {
                return Some(clean.chars().take(400).collect());
            }
        }
    }
    Some(trimmed.chars().take(400).collect())
}

fn finalize_direct_run_buffer(
    b: &mut RunBuffer,
    was_cancelled: bool,
    code: Option<i32>,
    err_raw: &str,
    secret: Option<&str>,
    usage: Option<AgentRunUsage>,
    saw_terminal: bool,
) {
    b.exit_code = code;
    b.done = true;
    if usage.is_some() {
        b.usage = usage;
    }
    if was_cancelled {
        b.status = AgentRunStatus::Cancelled;
    } else if code == Some(0) && !err_raw.trim().is_empty() {
        b.status = AgentRunStatus::Failed;
        b.error = Some(redact_secret(err_raw.trim(), secret));
    } else if code == Some(0) && b.output.is_empty() {
        b.status = AgentRunStatus::Failed;
        b.error = Some("Direct API returned an empty response".into());
    } else if code == Some(0) && !saw_terminal {
        b.status = AgentRunStatus::Failed;
        b.error = Some(
            "Direct API stream ended before a terminal event; response marked incomplete.".into(),
        );
    } else if code == Some(0) {
        b.status = AgentRunStatus::Completed;
    } else {
        b.status = AgentRunStatus::Failed;
        let msg = if code == Some(28) {
            format!("Direct API request timed out after {HTTP_TIMEOUT_SECS}s")
        } else if !err_raw.is_empty() {
            err_raw.to_string()
        } else {
            format!("Direct API request failed (exit {})", code.unwrap_or(-1))
        };
        b.error = Some(redact_secret(&msg, secret));
    }
}

fn cancel_run_in_state(state: &AgentExecState, run_id: &str) -> Result<AgentRunPoll, String> {
    let (child_opt, buf_arc) = {
        let runs = state.0.lock().map_err(|_| "agent exec lock poisoned")?;
        let run = runs
            .get(run_id)
            .ok_or_else(|| format!("Unknown run_id: {run_id}"))?;
        run.cancelled.store(true, Ordering::Relaxed);
        let child = run.child.lock().ok().and_then(|mut g| g.take());
        (child, Arc::clone(&run.buf))
    };
    if let Some(mut child) = child_opt {
        let _ = child.kill();
        std::thread::spawn(move || { let _ = child.wait(); });
    }
    let mut guard = buf_arc.lock().map_err(|_| "run buffer lock poisoned")?;
    guard.done = true;
    guard.status = AgentRunStatus::Cancelled;
    Ok(snapshot_from_buffer(run_id, &guard, None))
}

#[tauri::command]
pub fn agent_run_cancel(
    state: State<'_, AgentExecState>,
    run_id: String,
) -> Result<AgentRunPoll, String> {
    cancel_run_in_state(&state, &run_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_json_stream_preserves_text_session_and_quota_errors() {
        let (text, error, session) =
            opencode_event(r#"{"type":"text","sessionID":"ses_abc123","part":{"text":"Hello"}}"#);
        assert_eq!(text.as_deref(), Some("Hello"));
        assert_eq!(session.as_deref(), Some("ses_abc123"));
        assert!(error.is_none());
        let (_, error, _) =
            opencode_event(r#"{"type":"error","error":{"message":"Free usage limit reached"}}"#);
        assert_eq!(error.as_deref(), Some("Free usage limit reached"));
        assert!(!valid_opencode_session("ses_--bad"));
        assert!(crate::providers::is_opencode_cli_free_model(
            "opencode/big-pickle"
        ));
        assert!(crate::providers::is_opencode_cli_free_model(
            "opencode/flint-v1.1-free"
        ));
        assert!(!crate::providers::is_opencode_cli_free_model(
            "opencode/paid"
        ));
    }
    use crate::router::ModelTier;

    fn sample_route(provider: &str, model: &str) -> RouteEntry {
        RouteEntry {
            id: "r-test".into(),
            provider: provider.into(),
            model: model.into(),
            tier: ModelTier::Balanced,
            input_cost_per_m: 1.0,
            output_cost_per_m: 2.0,
            secret_name: Some("test_api_key".into()),
            enabled: true,
            priority: 1,
            max_context_tokens: 128_000,
        }
    }

    #[test]
    fn allowlists_subscription_providers_and_rejects_empty_or_oversized() {
        let (bin, args) = build_cli_invocation("claude-sub", "fix bug").unwrap();
        assert_eq!(bin, "claude");
        assert_eq!(args, vec!["-p", "--", "fix bug"]);
        let (_, dash_args) = build_cli_invocation("claude-sub", "- bullet prompt").unwrap();
        assert_eq!(dash_args, vec!["-p", "--", "- bullet prompt"]);
        assert!(build_cli_invocation("codex-sub", "hi").is_ok());
        assert!(build_cli_invocation("gemini-sub", "hi").is_ok());
        assert!(build_cli_invocation("opencode-sub", "hi").is_ok());
        assert!(build_cli_invocation("bash", "rm -rf /").is_err());
        assert!(build_cli_invocation("claude-sub", "   ").is_err());
        assert!(build_cli_invocation("claude-sub", &"x".repeat(MAX_CLI_PROMPT_BYTES + 1)).is_err());

        // CLI model selector flag injection & valid opencode model test
        let (oc_bin, oc_args) =
            build_cli_invocation_with_model("opencode-sub", "hi", Some("opencode-go/kimi-k3"))
                .unwrap();
        assert_eq!(oc_bin, "opencode");
        assert_eq!(
            oc_args,
            vec!["run", "-m", "opencode-go/kimi-k3", "--", "hi"]
        );
        assert!(build_cli_invocation_with_model("opencode-sub", "hi", Some("--evil")).is_err());
        assert!(build_cli_invocation_with_model("opencode-sub", "hi", Some("a;rm -rf /")).is_err());
    }

    #[test]
    fn opencode_zen_uses_official_endpoint_and_bearer_header() {
        let key = "zen-secret-key-42";
        let plan = build_http_request(
            &sample_route("opencode-zen", "gpt-5.4-mini"),
            "hi",
            None,
            Some(key),
        )
        .unwrap();
        assert_eq!(
            plan.url,
            "https://opencode.ai/inference/openai/v1/chat/completions"
        );
        assert!(!plan.is_loopback_http);
        assert!(plan
            .headers
            .iter()
            .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {key}")));

        // Verify global OpenAI-compatible provider aliases resolve to official HTTPS endpoints.
        for (prov, expected_prefix) in [
            ("groq", "https://api.groq.com/openai/v1/"),
            ("deepseek", "https://api.deepseek.com/"),
            ("mistral", "https://api.mistral.ai/v1/"),
            ("xai", "https://api.x.ai/v1/"),
            ("together", "https://api.together.xyz/v1/"),
            ("fireworks", "https://api.fireworks.ai/inference/v1/"),
            ("perplexity", "https://api.perplexity.ai/"),
            ("cerebras", "https://api.cerebras.ai/v1/"),
            ("nvidia", "https://integrate.api.nvidia.com/v1/"),
            ("github", "https://models.github.ai/inference/"),
            (
                "qwen",
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/",
            ),
            ("kimi", "https://api.moonshot.ai/v1/"),
            ("token-harbor", "https://tokenharbor.ai/v1/"),
            ("kilo", "https://ai-gateway.kilo.ai/api/v1/"),
        ] {
            let p = build_http_request(&sample_route(prov, "demo-model"), "hi", None, Some("k"))
                .unwrap();
            assert!(p.url.starts_with(expected_prefix), "{prov} -> {}", p.url);
            assert!(!p.is_loopback_http);
        }
    }

    #[test]
    fn only_kilo_auto_free_allows_anonymous_kilo_requests() {
        let free = sample_route("kilocode-api", "kilo-auto/free");
        let anonymous = build_http_request(&free, "hi", None, None).unwrap();
        assert_eq!(
            anonymous.url,
            "https://ai-gateway.kilo.ai/api/v1/chat/completions"
        );
        assert!(!anonymous
            .headers
            .iter()
            .any(|(name, _)| name == "Authorization"));

        let authenticated = build_http_request(&free, "hi", None, Some("test-key")).unwrap();
        assert!(authenticated
            .headers
            .iter()
            .any(|(name, value)| { name == "Authorization" && value == "Bearer test-key" }));
        let paid = sample_route("kilocode-api", "anthropic/claude-sonnet-4");
        assert!(build_http_request(&paid, "hi", None, None).is_err());
        let other_provider = sample_route("openai", "kilo-auto/free");
        assert!(build_http_request(&other_provider, "hi", None, None).is_err());
    }

    #[test]
    fn http_request_places_keys_in_headers_only_and_never_in_urls() {
        let key = "secret-test-key-value-99";
        let anth = build_http_request(
            &sample_route("anthropic", "claude-sonnet-4"),
            "hi",
            Some("high"),
            Some(key),
        )
        .unwrap();
        assert!(!anth.url.contains(key));
        assert!(anth
            .headers
            .iter()
            .any(|(k, v)| k == "x-api-key" && v == key));
        assert!(!anth.is_loopback_http);

        let gem = build_http_request(
            &sample_route("gemini", "gemini-2.5-pro"),
            "hi",
            Some("low"),
            Some(key),
        )
        .unwrap();
        assert!(!gem.url.contains(key));
        assert!(gem
            .headers
            .iter()
            .any(|(k, v)| k == "x-goog-api-key" && v == key));

        let oai =
            build_http_request(&sample_route("openai", "gpt-4.1"), "hi", None, Some(key)).unwrap();
        assert!(oai
            .headers
            .iter()
            .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {key}")));

        let ollama =
            build_http_request(&sample_route("ollama", "llama3.1"), "hi", None, None).unwrap();
        assert!(ollama.is_loopback_http);
        assert!(ollama.url.starts_with("http://127.0.0.1:11434"));

        // Missing Vault key rejected cleanly for remote providers.
        assert!(build_http_request(&sample_route("openai", "gpt-4.1"), "hi", None, None).is_err());

        // Error scrubbing redacts secret value.
        assert_eq!(
            redact_secret(&format!("auth failed for {key}"), Some(key)),
            "auth failed for [REDACTED]"
        );
        let api_err =
            extract_http_error_message(&format!(r#"{{"error":{{"message":"Bad key {key}"}}}}"#))
                .unwrap();
        assert_eq!(redact_secret(&api_err, Some(key)), "Bad key [REDACTED]");
        let chutes = build_http_request(
            &sample_route("chutes-api", "deepseek-ai/DeepSeek-V3"),
            "hi",
            None,
            Some(key),
        )
        .unwrap();
        assert!(chutes.url.starts_with("https://llm.chutes.ai/v1/"));
        assert!(!chutes.is_loopback_http);
    }

    #[test]
    fn curl_config_enforces_tls_blocks_redirects_and_rejects_crlf() {
        let plan = build_http_request(
            &sample_route("anthropic", "claude-sonnet-4"),
            "hi",
            None,
            Some("abc"),
        )
        .unwrap();
        let cfg = build_curl_config(&plan, 30).unwrap();
        assert!(cfg.contains("proto = \"=https\""));
        assert!(cfg.contains("tlsv1.2"));
        assert!(cfg.contains("max-redirs = 0"));
        assert!(cfg.contains("max-time = 30"));
        assert!(cfg.contains("connect-timeout = 10"));
        assert!(cfg.contains("speed-limit = 1"));
        assert!(cfg.contains("speed-time = 20"));

        let bad_plan = build_http_request(
            &sample_route("anthropic", "claude-sonnet-4"),
            "hi",
            None,
            Some("abc\r\nX-Evil: 1"),
        )
        .unwrap();
        assert!(build_curl_config(&bad_plan, 30).is_err());
    }

    #[test]
    fn direct_breaker_filter_skips_client_and_local_errors() {
        for non_trip in [
            "",
            "curl: (22) The requested URL returned error: 400",
            "HTTP 401 Unauthorized",
            "403 Forbidden",
            "404 model not found",
            "HTTP 405 Method Not Allowed",
            "413 Payload Too Large",
            "415 Unsupported Media Type",
            "422 Unprocessable Entity",
            "Missing Vault API key for Anthropic route.",
            "Invalid Gemini model name",
            "Failed starting HTTPS client (curl): not found",
            "Failed writing request config: broken pipe",
            "Direct API returned an empty response",
        ] {
            assert!(
                !should_trip_direct_breaker(non_trip),
                "must not trip breaker: {non_trip:?}"
            );
        }
        for trip in [
            "curl: (28) timeout",
            "Direct API request timed out",
            "HTTP 429 rate limit exceeded",
            "HTTP 500 Internal Server Error",
            "502 Bad Gateway",
            "503 Service Unavailable",
            "curl: (56) Recv failure: Connection reset by peer",
            "error on port 4040 upstream unreachable",
        ] {
            assert!(
                should_trip_direct_breaker(trip),
                "must trip breaker: {trip:?}"
            );
        }
    }

    #[test]
    fn sse_parser_and_finalizer_handle_error_and_empty_200() {
        let oai_err = parse_sse_data_line(
            ApiProtocol::OpenAiCompat,
            r#"data: {"error":{"message":"rate limit reached"}}"#,
        );
        assert!(oai_err.done);
        assert_eq!(oai_err.error.as_deref(), Some("rate limit reached"));

        let anth_err = parse_sse_data_line(
            ApiProtocol::Anthropic,
            r#"data: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}"#,
        );
        assert!(anth_err.done);
        assert_eq!(anth_err.error.as_deref(), Some("overloaded"));

        let mut empty_200 = RunBuffer {
            cli_session: None,
            output: String::new(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(&mut empty_200, false, Some(0), "", None, None, true);
        assert_eq!(empty_200.status, AgentRunStatus::Failed);
        assert_eq!(
            empty_200.error.as_deref(),
            Some("Direct API returned an empty response")
        );

        let mut err_200 = RunBuffer {
            cli_session: None,
            output: "partial".into(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(
            &mut err_200,
            false,
            Some(0),
            "bad key sk-secret",
            Some("sk-secret"),
            None,
            true,
        );
        assert_eq!(err_200.status, AgentRunStatus::Failed);
        assert_eq!(err_200.error.as_deref(), Some("bad key [REDACTED]"));

        let mut ok_200 = RunBuffer {
            cli_session: None,
            output: "hello".into(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(&mut ok_200, false, Some(0), "", None, None, true);
        assert_eq!(ok_200.status, AgentRunStatus::Completed);
        assert_eq!(ok_200.error, None);
    }

    #[test]
    fn sse_parser_handles_anthropic_openai_and_gemini() {
        let a = parse_sse_data_line(
            ApiProtocol::Anthropic,
            r#"data: {"type":"content_block_delta","delta":{"text":"Hel"}}"#,
        );
        assert_eq!(a.delta, "Hel");
        let au = parse_sse_data_line(
            ApiProtocol::Anthropic,
            r#"data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":34}}}"#,
        );
        assert_eq!((au.input_tokens, au.output_tokens), (Some(12), Some(34)));

        let o = parse_sse_data_line(
            ApiProtocol::OpenAiCompat,
            r#"data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":5,"completion_tokens":7}}"#,
        );
        assert_eq!(o.delta, "lo");
        assert_eq!((o.input_tokens, o.output_tokens), (Some(5), Some(7)));
        let done = parse_sse_data_line(ApiProtocol::OpenAiCompat, "data: [DONE]");
        assert!(done.done);
        assert!(done.terminal);

        let o_finish = parse_sse_data_line(
            ApiProtocol::OpenAiCompat,
            r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
        );
        assert!(o_finish.terminal);
        assert!(!o_finish.done, "usage chunks can follow finish_reason");

        let a_stop =
            parse_sse_data_line(ApiProtocol::Anthropic, r#"data: {"type":"message_stop"}"#);
        assert!(a_stop.done && a_stop.terminal);

        let g = parse_sse_data_line(
            ApiProtocol::Gemini,
            r#"data: {"candidates":[{"content":{"parts":[{"text":"!"}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":11}}"#,
        );
        assert_eq!(g.delta, "!");
        assert!(!g.terminal);
        assert_eq!((g.input_tokens, g.output_tokens), (Some(9), Some(11)));
        let g_done = parse_sse_data_line(
            ApiProtocol::Gemini,
            r#"data: {"candidates":[{"finishReason":"STOP"}]}"#,
        );
        assert!(g_done.terminal);

        let mut partial = RunBuffer {
            cli_session: None,
            output: "partial reply".into(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(&mut partial, false, Some(0), "", None, None, false);
        assert_eq!(partial.status, AgentRunStatus::Failed);
        assert_eq!(partial.output, "partial reply");
        assert!(partial
            .error
            .as_deref()
            .unwrap_or("")
            .contains("incomplete"));
    }

    #[test]
    fn buffer_capping_and_snapshot_offsets_stay_utf8_safe() {
        let mut buf = RunBuffer {
            cli_session: None,
            output: String::new(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        append_capped(&mut buf, "héllo".as_bytes());
        let snap = snapshot_from_buffer("r1", &buf, Some(2));
        assert_eq!(snap.status, AgentRunStatus::Running);
        assert_eq!(snap.text, "héllo");
        assert!(!snap.chunk.is_empty());
        assert!(snap.next_offset <= buf.output.len());
    }

    #[test]
    fn bind_prompt_prepends_extensions_without_exceeding_limit() {
        assert_eq!(bind_prompt_with_extensions("hi", None, 100), "hi");
        assert_eq!(
            bind_prompt_with_extensions("fix auth", Some("[Active KOVA extensions]\n- ctx"), 100),
            "[Active KOVA extensions]\n- ctx\n\nfix auth"
        );
        // If prepending would exceed max_bytes, preserve the user prompt unmodified.
        assert_eq!(
            bind_prompt_with_extensions("fix auth", Some(&"x".repeat(80)), 40),
            "fix auth"
        );
    }

    #[test]
    fn timeout_exit_and_error_redaction_mark_run_failed() {
        let mut timed_out = RunBuffer {
            cli_session: None,
            output: String::new(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(
            &mut timed_out,
            false,
            Some(28),
            "curl: (28) timeout",
            Some("sk-secret"),
            None,
            false,
        );
        assert!(timed_out.done);
        assert_eq!(timed_out.status, AgentRunStatus::Failed);
        assert!(timed_out.error.as_deref().unwrap().contains("timed out"));

        let mut failed = RunBuffer {
            cli_session: None,
            output: String::new(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        };
        finalize_direct_run_buffer(
            &mut failed,
            false,
            Some(22),
            "401 bad key sk-secret-99",
            Some("sk-secret-99"),
            None,
            false,
        );
        assert_eq!(failed.status, AgentRunStatus::Failed);
        assert_eq!(failed.error.as_deref(), Some("401 bad key [REDACTED]"));
    }

    #[test]
    fn cancel_marks_run_cancelled_and_reaps_child() {
        let state = AgentExecState::default();
        let buf = Arc::new(Mutex::new(RunBuffer {
            cli_session: None,
            output: "partial".into(),
            status: AgentRunStatus::Running,
            usage: None,
            done: false,
            exit_code: None,
            error: None,
        }));
        let cancelled = Arc::new(AtomicBool::new(false));
        #[cfg(unix)]
        let child_opt = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok();
        #[cfg(not(unix))]
        let child_opt: Option<Child> = None;

        state.0.lock().unwrap().insert(
            "run-cancel-test".into(),
            ActiveRun {
                buf: Arc::clone(&buf),
                child: Arc::new(Mutex::new(child_opt)),
                cancelled: Arc::clone(&cancelled),
            },
        );

        let snap = cancel_run_in_state(&state, "run-cancel-test").unwrap();
        assert!(cancelled.load(Ordering::Relaxed));
        assert!(snap.done);
        assert_eq!(snap.status, AgentRunStatus::Cancelled);
        assert_eq!(snap.text, "partial");
        assert!(cancel_run_in_state(&state, "missing-run").is_err());
    }
}
