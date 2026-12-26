//! In-app MCP Client Registry and Plugins/Skills Manager (Issue #261).
//!
//! Security invariants:
//! - Stores Vault secret key *references* only; raw API keys/tokens are rejected
//!   in `secretName`, URLs, and redacted in manifest previews.
//! - `stdio` MCP commands allow binary names only (no paths, whitespace, or shell
//!   metacharacters); spawned via `Command::new` directly without a shell.
//! - Remote MCP URLs require `https://`; plain `http://` is restricted strictly
//!   to loopback hosts (`localhost`, `127.0.0.1`, `::1`).
//! - Local plugin/skill bundles are canonicalized and checked so manifest reads
//!   (`plugin.json` / `SKILL.md`) cannot escape the bundle root via `..` or
//!   symlinks. Zero install scripts are executed.

use crate::providers::validate_base_url;
use crate::secrets::read_secret_internal;
use crate::util::{hive_root, no_window, read_json_capped, write_json_atomic, PrivateTempBody};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{ChildStdout, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::State;

const MAX_STORE_BYTES: u64 = 256 * 1024;
const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_MCP_LINE_BYTES: usize = 1024 * 1024;
const MAX_MCP_CHANNEL_CAP: usize = 16;
const MAX_SERVERS: usize = 64;
const MAX_BUNDLES: usize = 128;
const MAX_NAME_CHARS: usize = 80;
const MAX_DESC_CHARS: usize = 500;
const MAX_COMMAND_CHARS: usize = 64;
const MAX_ARGS: usize = 32;
const MAX_ARG_CHARS: usize = 512;
const MAX_URL_CHARS: usize = 2048;
const MAX_SECRET_NAME_CHARS: usize = 96;
const MAX_BUNDLE_PATH_CHARS: usize = 1024;
const MAX_TOOLS: usize = 200;
const MAX_TOOL_NAME_CHARS: usize = 96;
const MAX_TOOL_DESC_CHARS: usize = 500;
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);

const RAW_SECRET_MARKERS: &[&str] = &[
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "github_pat_",
    "glpat-",
    "nvapi-",
    "xox",
    "aiza",
    "akia",
    "sk-live-",
    "sk_live_",
    "sk_test_",
    "pypi-",
    "-----begin",
];

const SENSITIVE_KEY_SUBSTRINGS: &[&str] = &[
    "token",
    "secret",
    "password",
    "apikey",
    "api_key",
    "authorization",
    "credential",
    "privatekey",
    "private_key",
];

#[derive(Default)]
pub struct ExtensionsLock(Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    Stdio,
    Https,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolMeta {
    pub name: String,
    pub description: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BundleKind {
    Plugin,
    Skill,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginBundle {
    pub id: String,
    pub name: String,
    pub kind: BundleKind,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub path: String,
    pub manifest_file: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInspection {
    pub id: String,
    pub kind: BundleKind,
    pub manifest_file: String,
    pub manifest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct ExtensionsStore {
    #[serde(default)]
    servers: Vec<McpServer>,
    #[serde(default)]
    bundles: Vec<PluginBundle>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct RemoveResult {
    pub removed: bool,
}

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '\u{0080}'..='\u{009f}'
                    | '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{feff}'
            )
    })
}

fn sanitize_single_line(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| {
            if c.is_control()
                || matches!(
                    c,
                    '\u{200b}'..='\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2060}'..='\u{206f}'
                        | '\u{feff}'
                )
            {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

pub fn looks_like_raw_secret(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let compact: String = lower
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{feff}'))
        .collect();
    if lower.contains("bearer ") || lower.contains("bearer\t") {
        return true;
    }
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(2) {
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_ok && bytes[i] == b's' && bytes[i + 1] == b'k' && matches!(bytes[i + 2], b'-' | b'_')
        {
            return true;
        }
    }
    RAW_SECRET_MARKERS.iter().any(|m| compact.contains(m))
}

pub fn validate_extension_id(raw: &str, label: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err(format!("{label} must be 1-64 characters"));
    }
    let mut bytes = id.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric() {
        return Err(format!("{label} must start with a letter or number"));
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) {
        return Err(format!(
            "{label} may only contain letters, numbers, '.', '_', and '-'"
        ));
    }
    Ok(id.to_string())
}

fn validate_text(raw: &str, label: &str, max_chars: usize) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("Enter {label}"));
    }
    if trimmed.chars().count() > max_chars {
        return Err(format!("{label} must be {max_chars} characters or fewer"));
    }
    if has_control_chars(trimmed) {
        return Err(format!("{label} must not contain control characters"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_mcp_command(raw: &str) -> Result<String, String> {
    let cmd = validate_text(raw, "a command binary name", MAX_COMMAND_CHARS)?;
    let mut bytes = cmd.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric()
        || !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
    {
        return Err(
            "Command must be a binary name only (no paths, whitespace, or shell characters)".into(),
        );
    }
    Ok(cmd)
}

pub fn validate_mcp_args(args: Vec<String>) -> Result<Vec<String>, String> {
    if args.len() > MAX_ARGS {
        return Err(format!("Use {MAX_ARGS} arguments or fewer"));
    }
    for arg in &args {
        if arg.chars().count() > MAX_ARG_CHARS {
            return Err(format!(
                "Each argument must be {MAX_ARG_CHARS} characters or fewer"
            ));
        }
        if has_control_chars(arg) {
            return Err("Arguments must not contain control characters".into());
        }
    }
    Ok(args)
}

pub fn validate_mcp_url(raw: &str) -> Result<String, String> {
    let trimmed = validate_text(raw, "a server URL", MAX_URL_CHARS)?;
    if trimmed.chars().any(char::is_whitespace) {
        return Err("Server URL must not contain spaces".into());
    }
    if looks_like_raw_secret(&trimmed) {
        return Err(
            "Do not put raw API keys or tokens in the server URL; reference a Vault key instead"
                .into(),
        );
    }
    validate_base_url(&trimmed)
}

pub fn validate_secret_name(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(s) = raw else { return Ok(None) };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_SECRET_NAME_CHARS {
        return Err(format!(
            "Secret reference must be {MAX_SECRET_NAME_CHARS} characters or fewer"
        ));
    }
    let mut bytes = trimmed.bytes();
    let first = bytes.next().unwrap_or(0);
    if !first.is_ascii_alphanumeric()
        || !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Secret reference must be a Vault key name (letters, numbers, ., _, -)".into());
    }
    if looks_like_raw_secret(trimmed) {
        return Err(
            "Do not paste a raw API key or token; save it in Vault and reference the key name"
                .into(),
        );
    }
    if !trimmed.contains('_') && !trimmed.contains('.') {
        return Err("Vault key names must contain '_' or '.' (e.g. mcp_github_token)".into());
    }
    Ok(Some(trimmed.to_string()))
}

fn store_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("extensions.json"))
}

pub(crate) fn format_session_context_from_store(
    servers: &[McpServer],
    bundles: &[PluginBundle],
    max_bytes: usize,
) -> Option<String> {
    if max_bytes == 0 {
        return None;
    }
    let active_servers: Vec<&McpServer> = servers.iter().filter(|s| s.enabled).collect();
    let active_bundles: Vec<&PluginBundle> = bundles.iter().filter(|b| b.enabled).collect();
    if active_servers.is_empty() && active_bundles.is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    lines.push("[Active KOVA extensions]".to_string());
    if !active_servers.is_empty() {
        lines.push("MCP servers:".to_string());
        for s in active_servers {
            let transport = match s.transport {
                McpTransport::Stdio => "stdio",
                McpTransport::Https => "https",
            };
            let safe_name = if looks_like_raw_secret(&s.name) {
                "[REDACTED]".to_string()
            } else {
                sanitize_single_line(&s.name, 64)
            };
            // Intentionally omits args, URLs, and secret_name references.
            lines.push(format!("- {} ({}, {})", s.id, safe_name, transport));
        }
    }
    if !active_bundles.is_empty() {
        lines.push("Plugins & skills:".to_string());
        for b in active_bundles {
            let kind = match b.kind {
                BundleKind::Plugin => "plugin",
                BundleKind::Skill => "skill",
            };
            let safe_name = if looks_like_raw_secret(&b.name) {
                "[REDACTED]".to_string()
            } else {
                sanitize_single_line(&b.name, 64)
            };
            let ver = b
                .version
                .as_deref()
                .map(|v| format!(" v{}", sanitize_single_line(v, 24)))
                .unwrap_or_default();
            let desc = if b.description.is_empty() {
                String::new()
            } else if looks_like_raw_secret(&b.description) {
                " — [REDACTED]".to_string()
            } else {
                format!(" — {}", sanitize_single_line(&b.description, 120))
            };
            if b.kind == BundleKind::Skill {
                let skill_file = Path::new(&b.path).join(&b.manifest_file);
                lines.push(format!(
                    "- {} ({}{}): {}{} [path: {}]",
                    b.id,
                    kind,
                    ver,
                    safe_name,
                    desc,
                    sanitize_single_line(&skill_file.to_string_lossy(), 200)
                ));
            } else {
                lines.push(format!("- {} ({}{}): {}{}", b.id, kind, ver, safe_name, desc));
            }
        }
    }
    let joined = lines.join("\n");
    if joined.len() <= max_bytes {
        return Some(joined);
    }
    let mut cut = max_bytes;
    while cut > 0 && !joined.is_char_boundary(cut) {
        cut -= 1;
    }
    Some(joined[..cut].to_string())
}

/// Builds a bounded, redacted summary of enabled MCP servers, plugins, and skills
/// for binding into active Kova Work prompts.
pub(crate) fn build_session_extensions_context(max_bytes: usize) -> Option<String> {
    let path = store_path().ok()?;
    let store = read_store_at(&path).ok()?;
    format_session_context_from_store(&store.servers, &store.bundles, max_bytes)
}

fn read_store_at(path: &Path) -> Result<ExtensionsStore, String> {
    let val = read_json_capped(path, MAX_STORE_BYTES, json!({ "servers": [], "bundles": [] }))?;
    serde_json::from_value(val).map_err(|e| format!("Invalid extensions store: {e}"))
}

fn write_store_at(path: &Path, store: &ExtensionsStore) -> Result<(), String> {
    let val = serde_json::to_value(store).map_err(|e| format!("Serialize error: {e}"))?;
    write_json_atomic(path, &val, MAX_STORE_BYTES)
}

fn redact_value(key: &str, value: Value) -> Value {
    let lower_key = key.to_ascii_lowercase();
    if SENSITIVE_KEY_SUBSTRINGS
        .iter()
        .any(|sub| lower_key.contains(sub))
    {
        return Value::String("[REDACTED]".into());
    }
    match value {
        Value::String(s) if looks_like_raw_secret(&s) => Value::String("[REDACTED]".into()),
        Value::Array(arr) => Value::Array(arr.into_iter().map(|v| redact_value("", v)).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                let redacted = redact_value(&k, v);
                out.insert(k, redacted);
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn slug_from_text(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "extension".into()
    } else {
        out
    }
}

fn parse_skill_frontmatter(md: &str) -> (String, String, Option<String>) {
    let mut name = String::new();
    let mut desc = String::new();
    let mut version = None;
    let body = md.trim_start();
    if let Some(rest) = body.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            for line in rest[..end].lines() {
                let trimmed = line.trim();
                if let Some((k, v)) = trimmed.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim().trim_matches('"').trim_matches('\'');
                    match key.as_str() {
                        "name" if !val.is_empty() => name = sanitize_single_line(val, MAX_NAME_CHARS),
                        "description" if !val.is_empty() => {
                            desc = sanitize_single_line(val, MAX_DESC_CHARS)
                        }
                        "version" if !val.is_empty() => {
                            version = Some(sanitize_single_line(val, 64))
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if name.is_empty() {
        for line in md.lines() {
            if let Some(h) = line.trim().strip_prefix("# ") {
                name = sanitize_single_line(h, MAX_NAME_CHARS);
                break;
            }
        }
    }
    (name, desc, version)
}

fn read_bounded_file(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("Failed opening manifest: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed stating manifest: {e}"))?;
    if !meta.is_file() {
        return Err("Manifest must be a regular file".into());
    }
    let mut buf = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading manifest: {e}"))?;
    if buf.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("Manifest exceeds 128 KB size limit".into());
    }
    String::from_utf8(buf).map_err(|_| "Manifest must be valid UTF-8".into())
}

/// Canonicalizes a local bundle path and validates that `plugin.json` or `SKILL.md`
/// resolves strictly inside the bundle directory (blocking `..` and symlink escapes).
pub fn inspect_bundle_path(raw: &str) -> Result<(PluginBundle, PluginInspection), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_BUNDLE_PATH_CHARS {
        return Err("Enter a valid local bundle path (1-1024 chars)".into());
    }
    if has_control_chars(trimmed) {
        return Err("Bundle path must not contain control characters".into());
    }
    let candidate = Path::new(trimmed);
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Parent-directory traversal ('..') is not allowed in bundle paths".into());
    }
    let canonical_dir = fs::canonicalize(candidate)
        .map_err(|e| format!("Bundle directory not accessible: {e}"))?;
    if !canonical_dir.is_dir() {
        return Err("Bundle path must point to a directory".into());
    }

    let plugin_path = canonical_dir.join("plugin.json");
    let skill_path = canonical_dir.join("SKILL.md");
    let (kind, manifest_name, raw_manifest_path) = if plugin_path.exists() {
        (BundleKind::Plugin, "plugin.json", plugin_path)
    } else if skill_path.exists() {
        (BundleKind::Skill, "SKILL.md", skill_path)
    } else {
        return Err("Bundle directory must contain plugin.json or SKILL.md".into());
    };

    // Symlink-escape check: canonical manifest file MUST remain inside canonical_dir.
    let canonical_manifest = fs::canonicalize(&raw_manifest_path)
        .map_err(|e| format!("Manifest path not accessible: {e}"))?;
    if !canonical_manifest.starts_with(&canonical_dir) {
        return Err("Manifest symlink escapes the bundle directory".into());
    }

    let content = read_bounded_file(&canonical_manifest)?;
    let dir_name = canonical_dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "extension".into());

    let (id, name, version, description, manifest_map) = match kind {
        BundleKind::Plugin => {
            let parsed: Value = serde_json::from_str(&content)
                .map_err(|e| format!("Invalid plugin.json: {e}"))?;
            let Some(obj) = parsed.as_object() else {
                return Err("plugin.json must be a JSON object".into());
            };
            let raw_name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&dir_name);
            let name = sanitize_single_line(raw_name, MAX_NAME_CHARS);
            let name = if name.is_empty() {
                sanitize_single_line(&dir_name, MAX_NAME_CHARS)
            } else {
                name
            };
            let raw_id = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| slug_from_text(&name));
            let id = validate_extension_id(&raw_id, "Plugin ID")?;
            let version = obj
                .get("version")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 64))
                .filter(|s| !s.is_empty());
            let description = obj
                .get("description")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, MAX_DESC_CHARS))
                .unwrap_or_default();
            let mut redacted = Map::new();
            for (k, v) in obj {
                redacted.insert(k.clone(), redact_value(k, v.clone()));
            }
            (id, name, version, description, redacted)
        }
        BundleKind::Skill => {
            let (parsed_name, desc, version) = parse_skill_frontmatter(&content);
            let name = if parsed_name.is_empty() {
                sanitize_single_line(&dir_name, MAX_NAME_CHARS)
            } else {
                parsed_name
            };
            let id = validate_extension_id(&slug_from_text(&name), "Skill ID")?;
            let preview: String = content.chars().take(1200).collect();
            let safe_preview = if looks_like_raw_secret(&preview) {
                "[REDACTED — manifest contains secret-like text]".to_string()
            } else {
                preview
            };
            let mut map = Map::new();
            map.insert("name".into(), Value::String(name.clone()));
            if let Some(ref v) = version {
                map.insert("version".into(), Value::String(v.clone()));
            }
            if !desc.is_empty() {
                map.insert("description".into(), Value::String(desc.clone()));
            }
            map.insert("preview".into(), Value::String(safe_preview));
            (id, name, version, desc, map)
        }
    };

    let bundle = PluginBundle {
        id: id.clone(),
        name,
        kind,
        version,
        description,
        enabled: true,
        path: canonical_dir.to_string_lossy().to_string(),
        manifest_file: manifest_name.into(),
    };
    let inspection = PluginInspection {
        id,
        kind,
        manifest_file: manifest_name.into(),
        manifest: manifest_map,
    };
    Ok((bundle, inspection))
}

fn parse_tools_json(val: &Value) -> Vec<McpToolMeta> {
    let items = val
        .get("result")
        .and_then(|r| r.get("tools"))
        .or_else(|| val.get("tools"))
        .and_then(Value::as_array);
    let Some(arr) = items else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(name_raw) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let name = sanitize_single_line(name_raw, MAX_TOOL_NAME_CHARS);
        if name.is_empty() {
            continue;
        }
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(|d| sanitize_single_line(d, MAX_TOOL_DESC_CHARS))
            .unwrap_or_default();
        out.push(McpToolMeta { name, description });
        if out.len() >= MAX_TOOLS {
            break;
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn read_line_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    buf.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if buf.is_empty() {
                Ok(None)
            } else {
                Ok(Some(String::from_utf8_lossy(buf).into_owned()))
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(take) > max_bytes {
                reader.consume(take);
                return Ok(None);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(Some(String::from_utf8_lossy(buf).into_owned()));
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Ok(None);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn spawn_capped_stdio_reader(stdout: ChildStdout) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::sync_channel::<String>(MAX_MCP_CHANNEL_CAP);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        while let Ok(Some(line)) = read_line_capped(&mut reader, &mut buf, MAX_MCP_LINE_BYTES) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    rx
}

fn build_mcp_curl_config(url: &str, secret: Option<&str>) -> Result<String, String> {
    let url = validate_mcp_url(url)?;
    let is_http = url.starts_with("http://");
    let mut cfg = String::new();
    cfg.push_str("silent\nshow-error\n");
    cfg.push_str(&format!("max-time = {}\n", PROBE_TIMEOUT.as_secs()));
    cfg.push_str("connect-timeout = 10\n");
    cfg.push_str("max-filesize = 1048576\n");
    cfg.push_str("max-redirs = 0\n");
    if is_http {
        cfg.push_str("proto = \"=http\"\n");
        cfg.push_str("noproxy = \"127.0.0.1,localhost,::1\"\n");
    } else {
        cfg.push_str("proto = \"=https\"\n");
        cfg.push_str("tlsv1.2\n");
    }
    cfg.push_str("request = \"POST\"\n");
    cfg.push_str("header = \"Content-Type: application/json\"\n");
    cfg.push_str("header = \"Accept: application/json\"\n");
    if let Some(val) = secret {
        if val.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
            return Err("Vault secret contains invalid header characters".into());
        }
        let escaped = val.replace('\\', "\\\\").replace('"', "\\\"");
        cfg.push_str(&format!("header = \"Authorization: Bearer {escaped}\"\n"));
    }
    let safe_url = url.replace('\\', "\\\\").replace('"', "\\\"");
    cfg.push_str(&format!("url = \"{safe_url}\"\n"));
    Ok(cfg)
}

fn probe_stdio_tools(server: &McpServer) -> Result<Vec<McpToolMeta>, String> {
    let cmd = server
        .command
        .as_deref()
        .ok_or_else(|| "stdio server is missing a command".to_string())?;
    let cmd = validate_mcp_command(cmd)?;
    let args = validate_mcp_args(server.args.clone())?;
    let mut command = no_window(Command::new(&cmd));
    command
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(ref secret_name) = server.secret_name {
        if let Some(val) = read_secret_internal(secret_name) {
            // Pass Vault secret via environment only, never in argv.
            command.env("KOVA_MCP_SECRET", val);
        }
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Failed spawning MCP server '{cmd}': {e}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed opening MCP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed opening MCP stdout".to_string())?;

    let rx = spawn_capped_stdio_reader(stdout);

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "kova-agent", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let _ = writeln!(stdin, "{init_req}");
    let _ = stdin.flush();
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let _ = wait_mcp_response(&rx, 1, deadline);
    let _ = writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    let list_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    });
    let _ = writeln!(stdin, "{list_req}");
    let _ = stdin.flush();
    let tools = wait_mcp_response(&rx, 2, deadline)
        .map(|val| parse_tools_json(&val))
        .unwrap_or_default();
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    Ok(tools)
}

fn wait_mcp_response(rx: &mpsc::Receiver<String>, target_id: i64, deadline: Instant) -> Option<Value> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let rem = deadline.saturating_duration_since(now);
        match rx.recv_timeout(rem) {
            Ok(line) => {
                if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                    if val.get("id").and_then(Value::as_i64) == Some(target_id) {
                        return Some(val);
                    }
                }
            }
            Err(_) => return None,
        }
    }
}

fn probe_https_tools(server: &McpServer) -> Result<Vec<McpToolMeta>, String> {
    let url = server
        .url
        .as_deref()
        .ok_or_else(|| "https server is missing a URL".to_string())?;
    let secret_val = server
        .secret_name
        .as_deref()
        .and_then(read_secret_internal);
    let cfg = build_mcp_curl_config(url, secret_val.as_deref())?;

    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/list",
        "params": {}
    })
    .to_string();
    let body_file = PrivateTempBody::write(payload.as_bytes())?;
    let body_arg = body_file.curl_arg();

    let mut child = no_window(Command::new("curl"))
        .args(["--config", "-", "--data-binary", &body_arg])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed invoking curl for MCP probe: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cfg.as_bytes())
            .map_err(|e| format!("Failed writing curl config: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("MCP probe failed: {e}"))?;
    drop(body_file);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let scrubbed = secret_val
            .as_deref()
            .map(|s| err.replace(s, "[REDACTED]"))
            .unwrap_or(err);
        return Err(if scrubbed.is_empty() {
            "MCP HTTPS endpoint returned an error".into()
        } else {
            scrubbed.chars().take(240).collect()
        });
    }
    let val: Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("Invalid MCP JSON: {e}"))?;
    Ok(parse_tools_json(&val))
}

fn format_mcp_call_result(val: &Value) -> Result<String, String> {
    if let Some(err) = val.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP tool call error");
        return Err(msg.to_string());
    }
    let result = val.get("result").unwrap_or(val);
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let body = if let Some(parts) = result.get("content").and_then(Value::as_array) {
        let mut texts = Vec::new();
        for p in parts {
            if let Some(t) = p.get("text").and_then(Value::as_str) {
                texts.push(t.to_string());
            }
        }
        if !texts.is_empty() {
            texts.join("\n")
        } else {
            serde_json::to_string_pretty(result).map_err(|e| format!("Format error: {e}"))?
        }
    } else {
        serde_json::to_string_pretty(result).map_err(|e| format!("Format error: {e}"))?
    };
    if is_error {
        Err(body)
    } else {
        Ok(body)
    }
}

/// Calls a tool on an enabled MCP server (stdio or HTTPS/loopback HTTP).
/// Secret values are resolved strictly in-process and passed via env / stdin header config.
pub(crate) fn call_enabled_mcp_tool(
    server_id: &str,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    let sid = validate_extension_id(server_id, "Server ID")?;
    let tname = validate_text(tool_name, "a tool name", MAX_TOOL_NAME_CHARS)?;
    let store = read_store_at(&store_path()?)?;
    let server = store
        .servers
        .into_iter()
        .find(|s| s.id == sid)
        .ok_or_else(|| format!("Unknown MCP server: {sid}"))?;
    if !server.enabled {
        return Err(format!("MCP server '{sid}' is disabled"));
    }
    let secret = server.secret_name.as_deref().and_then(read_secret_internal);
    let raw_out = match server.transport {
        McpTransport::Stdio => {
            let cmd = validate_mcp_command(server.command.as_deref().unwrap_or(""))?;
            let args = validate_mcp_args(server.args.clone())?;
            let mut command = no_window(Command::new(&cmd));
            command
                .args(&args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            if let Some(ref s) = secret {
                command.env("KOVA_MCP_SECRET", s);
            }
            let mut child = command
                .spawn()
                .map_err(|e| format!("Failed spawning MCP server '{cmd}': {e}"))?;
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| "Failed opening MCP stdin".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "Failed opening MCP stdout".to_string())?;
            let init_req = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "kova-agent", "version": env!("CARGO_PKG_VERSION") }
                }
            });
            let rx = spawn_capped_stdio_reader(stdout);
            let _ = writeln!(stdin, "{init_req}");
            let _ = stdin.flush();
            let deadline = Instant::now() + PROBE_TIMEOUT;
            let _ = wait_mcp_response(&rx, 1, deadline);
            let _ = writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
            let call_req = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": tname, "arguments": arguments }
            });
            let _ = writeln!(stdin, "{call_req}");
            let _ = stdin.flush();
            let matched = wait_mcp_response(&rx, 2, deadline);
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            let val = matched.ok_or_else(|| format!("MCP server '{sid}' timed out calling '{tname}'"))?;
            format_mcp_call_result(&val)?
        }
        McpTransport::Https => {
            let cfg = build_mcp_curl_config(server.url.as_deref().unwrap_or(""), secret.as_deref())?;
            let payload = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": tname, "arguments": arguments }
            })
            .to_string();
            let body_file = PrivateTempBody::write(payload.as_bytes())?;
            let body_arg = body_file.curl_arg();
            let mut child = no_window(Command::new("curl"))
                .args(["--config", "-", "--data-binary", &body_arg])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Failed invoking curl for MCP call: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(cfg.as_bytes())
                    .map_err(|e| format!("Failed writing curl config: {e}"))?;
            }
            let out = child
                .wait_with_output()
                .map_err(|e| format!("MCP call failed: {e}"))?;
            drop(body_file);
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let scrubbed = secret
                    .as_deref()
                    .map(|s| err.replace(s, "[REDACTED]"))
                    .unwrap_or(err);
                return Err(if scrubbed.is_empty() {
                    "MCP HTTPS call failed".into()
                } else {
                    scrubbed
                });
            }
            let val: Value =
                serde_json::from_slice(&out.stdout).map_err(|e| format!("Invalid MCP JSON: {e}"))?;
            format_mcp_call_result(&val)?
        }
    };
    Ok(secret
        .as_deref()
        .map(|s| raw_out.replace(s, "[REDACTED]"))
        .unwrap_or(raw_out))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MountedMcpTool {
    pub fn_name: String,
    pub server_id: String,
    pub tool_name: String,
    pub description: String,
}

fn sanitize_fn_segment(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= max_len {
            break;
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "tool".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Formats a provider-safe function name (`^[a-zA-Z0-9_-]{1,64}$`) for a
/// dynamically mounted MCP tool: `mcp__<serverId>__<toolName>`.
pub(crate) fn dynamic_mcp_tool_name(server_id: &str, tool_name: &str) -> String {
    let sid = sanitize_fn_segment(server_id, 24);
    let max_tool = 64usize.saturating_sub(5 + sid.len() + 2).max(1);
    let tname = sanitize_fn_segment(tool_name, max_tool);
    format!("mcp__{sid}__{tname}")
}

/// Parses `mcp__<serverId>__<toolName>` strictly into validated segments.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn parse_dynamic_mcp_tool_name(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix("mcp__")?;
    let (sid, tname) = rest.split_once("__")?;
    if sid.is_empty() || tname.is_empty() || sid.len() > 64 || tname.len() > 64 {
        return None;
    }
    let valid_seg = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    };
    if !valid_seg(sid) || !valid_seg(tname) {
        return None;
    }
    Some((sid.to_string(), tname.to_string()))
}

/// Probes enabled MCP servers and returns up to `max_total` dynamically
/// mountable tools for a single agent run. Unreachable servers are skipped
/// gracefully so runs never stall when an optional server is offline.
pub(crate) fn discover_enabled_mcp_tools(max_total: usize) -> Vec<MountedMcpTool> {
    if max_total == 0 {
        return Vec::new();
    }
    let Ok(path) = store_path() else {
        return Vec::new();
    };
    let Ok(store) = read_store_at(&path) else {
        return Vec::new();
    };
    let mut mounted = Vec::new();
    let mut seen_names = std::collections::HashSet::new();

    for server in store.servers.into_iter().filter(|s| s.enabled) {
        if mounted.len() >= max_total {
            break;
        }
        let tools = match server.transport {
            McpTransport::Stdio => probe_stdio_tools(&server),
            McpTransport::Https => probe_https_tools(&server),
        };
        let Ok(discovered) = tools else {
            continue;
        };
        for tool in discovered {
            if mounted.len() >= max_total {
                break;
            }
            let base_name = dynamic_mcp_tool_name(&server.id, &tool.name);
            if !seen_names.insert(base_name.clone()) {
                continue;
            }
            let desc = if tool.description.trim().is_empty() {
                format!("MCP tool '{}/{}'.", server.id, tool.name)
            } else {
                format!("[MCP {}] {}", server.id, tool.description.trim())
            };
            mounted.push(MountedMcpTool {
                fn_name: base_name,
                server_id: server.id.clone(),
                tool_name: tool.name,
                description: desc.chars().take(MAX_TOOL_DESC_CHARS).collect(),
            });
        }
    }
    mounted
}

// ---------------------------------------------------------------------------
// Tauri IPC commands (exact camelCase payloads matching PR #266)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn mcp_server_list(lock: State<'_, ExtensionsLock>) -> Result<Vec<McpServer>, String> {
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    Ok(read_store_at(&store_path()?)?.servers)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn mcp_server_add(
    lock: State<'_, ExtensionsLock>,
    id: String,
    name: String,
    transport: McpTransport,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    secret_name: Option<String>,
) -> Result<McpServer, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let name = validate_text(&name, "a server name", MAX_NAME_CHARS)?;
    let secret_name = validate_secret_name(secret_name)?;
    let server = match transport {
        McpTransport::Stdio => {
            let cmd = validate_mcp_command(command.as_deref().unwrap_or(""))?;
            let clean_args = validate_mcp_args(args.unwrap_or_default())?;
            McpServer {
                id,
                name,
                transport,
                command: Some(cmd),
                args: clean_args,
                url: None,
                secret_name,
                enabled: true,
            }
        }
        McpTransport::Https => {
            if command.as_deref().is_some_and(|c| !c.trim().is_empty()) {
                return Err("HTTPS servers use a URL, not a command".into());
            }
            let clean_url = validate_mcp_url(url.as_deref().unwrap_or(""))?;
            McpServer {
                id,
                name,
                transport,
                command: None,
                args: Vec::new(),
                url: Some(clean_url),
                secret_name,
                enabled: true,
            }
        }
    };

    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    if let Some(pos) = store.servers.iter().position(|s| s.id == server.id) {
        store.servers[pos] = server.clone();
    } else {
        if store.servers.len() >= MAX_SERVERS {
            return Err(format!("Maximum of {MAX_SERVERS} MCP servers reached"));
        }
        store.servers.push(server.clone());
    }
    write_store_at(&path, &store)?;
    Ok(server)
}

#[tauri::command]
pub fn mcp_server_set_enabled(
    lock: State<'_, ExtensionsLock>,
    id: String,
    enabled: bool,
) -> Result<McpServer, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    let Some(server) = store.servers.iter_mut().find(|s| s.id == id) else {
        return Err(format!("Unknown MCP server: {id}"));
    };
    server.enabled = enabled;
    let updated = server.clone();
    write_store_at(&path, &store)?;
    Ok(updated)
}

#[tauri::command]
pub fn mcp_server_remove(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<RemoveResult, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let path = store_path()?;
    let mut store = read_store_at(&path)?;
    let before = store.servers.len();
    store.servers.retain(|s| s.id != id);
    let removed = store.servers.len() != before;
    if removed {
        write_store_at(&path, &store)?;
    }
    Ok(RemoveResult { removed })
}

#[tauri::command]
pub async fn mcp_server_tools(app: tauri::AppHandle, id: String) -> Result<Vec<McpToolMeta>, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || mcp_server_tools_blocking(app.state::<ExtensionsLock>(), id)).await
}

fn mcp_server_tools_blocking(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<Vec<McpToolMeta>, String> {
    let id = validate_extension_id(&id, "Server ID")?;
    let server = {
        let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
        let store = read_store_at(&store_path()?)?;
        store
            .servers
            .into_iter()
            .find(|s| s.id == id)
            .ok_or_else(|| format!("Unknown MCP server: {id}"))?
    };
    if !server.enabled {
        return Ok(Vec::new());
    }
    match server.transport {
        McpTransport::Stdio => probe_stdio_tools(&server),
        McpTransport::Https => probe_https_tools(&server),
    }
}

#[tauri::command]
pub fn plugin_bundle_list(lock: State<'_, ExtensionsLock>) -> Result<Vec<PluginBundle>, String> {
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    Ok(read_store_at(&store_path()?)?.bundles)
}

#[tauri::command]
pub fn plugin_bundle_inspect(path: String) -> Result<PluginInspection, String> {
    let (_bundle, inspection) = inspect_bundle_path(&path)?;
    Ok(inspection)
}

#[tauri::command]
pub fn plugin_bundle_add(
    lock: State<'_, ExtensionsLock>,
    path: String,
) -> Result<PluginBundle, String> {
    let (bundle, _inspection) = inspect_bundle_path(&path)?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    if let Some(pos) = store.bundles.iter().position(|b| b.id == bundle.id) {
        store.bundles[pos] = bundle.clone();
    } else {
        if store.bundles.len() >= MAX_BUNDLES {
            return Err(format!("Maximum of {MAX_BUNDLES} bundles reached"));
        }
        store.bundles.push(bundle.clone());
    }
    write_store_at(&store_file, &store)?;
    Ok(bundle)
}

#[tauri::command]
pub fn plugin_bundle_set_enabled(
    lock: State<'_, ExtensionsLock>,
    id: String,
    enabled: bool,
) -> Result<PluginBundle, String> {
    let id = validate_extension_id(&id, "Bundle ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    let Some(bundle) = store.bundles.iter_mut().find(|b| b.id == id) else {
        return Err(format!("Unknown bundle: {id}"));
    };
    bundle.enabled = enabled;
    let updated = bundle.clone();
    write_store_at(&store_file, &store)?;
    Ok(updated)
}

#[tauri::command]
pub fn plugin_bundle_remove(
    lock: State<'_, ExtensionsLock>,
    id: String,
) -> Result<RemoveResult, String> {
    let id = validate_extension_id(&id, "Bundle ID")?;
    let _g = lock.0.lock().map_err(|_| "extensions lock poisoned")?;
    let store_file = store_path()?;
    let mut store = read_store_at(&store_file)?;
    let before = store.bundles.len();
    store.bundles.retain(|b| b.id != id);
    let removed = store.bundles.len() != before;
    if removed {
        write_store_at(&store_file, &store)?;
    }
    Ok(RemoveResult { removed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("kova-ext-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn command_validation_blocks_paths_and_shell_chars() {
        assert_eq!(validate_mcp_command("npx").unwrap(), "npx");
        assert_eq!(validate_mcp_command("ox-ctx").unwrap(), "ox-ctx");
        for bad in ["../bin/sh", "/usr/bin/node", "node;id", "npx && whoami", "cmd|cat", ""] {
            assert!(validate_mcp_command(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn url_and_secret_validation_reject_raw_secrets_and_remote_http() {
        assert!(validate_mcp_url("https://mcp.example.com/rpc").is_ok());
        assert!(validate_mcp_url("http://127.0.0.1:8787/mcp").is_ok());
        assert!(validate_mcp_url("http://evil.example.com/mcp").is_err());
        assert!(validate_mcp_url("https://user:pass@mcp.example.com").is_err());
        assert!(validate_mcp_url("https://mcp.example.com/?key=sk-123456").is_err());

        assert_eq!(validate_secret_name(Some("mcp_github_token".into())).unwrap(), Some("mcp_github_token".into()));
        assert!(validate_secret_name(Some("sk-ant-api03-secret".into())).is_err());
        assert!(validate_secret_name(Some("ghp_1234567890".into())).is_err());
        assert!(validate_secret_name(Some("noseparator".into())).is_err());
    }

    #[test]
    fn bundle_inspection_blocks_traversal_and_redacts_manifest_secrets() {
        let dir = temp_dir("plugin");
        let manifest = json!({
            "id": "demo-plugin",
            "name": "Demo Plugin",
            "version": "1.0.0",
            "description": "Safe read-only helper",
            "apiKey": "should-not-leak",
            "note": "contains ghp_secretvalue123"
        });
        fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();

        let (bundle, insp) = inspect_bundle_path(&dir.to_string_lossy()).unwrap();
        assert_eq!(bundle.id, "demo-plugin");
        assert_eq!(bundle.kind, BundleKind::Plugin);
        assert_eq!(insp.manifest.get("apiKey").and_then(Value::as_str), Some("[REDACTED]"));
        assert_eq!(insp.manifest.get("note").and_then(Value::as_str), Some("[REDACTED]"));

        assert!(inspect_bundle_path(&format!("{}/../other", dir.display())).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skill_bundle_parses_frontmatter_and_rejects_missing_manifest() {
        let dir = temp_dir("skill");
        fs::write(
            dir.join("SKILL.md"),
            "---\nname: Clean Diff\nversion: 0.2.0\ndescription: Reviews git diffs cleanly\n---\n# Clean Diff\n",
        )
        .unwrap();
        let (bundle, insp) = inspect_bundle_path(&dir.to_string_lossy()).unwrap();
        assert_eq!(bundle.kind, BundleKind::Skill);
        assert_eq!(bundle.id, "clean-diff");
        assert_eq!(bundle.version.as_deref(), Some("0.2.0"));
        assert_eq!(insp.manifest_file, "SKILL.md");

        let empty = temp_dir("empty");
        assert!(inspect_bundle_path(&empty.to_string_lossy()).is_err());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty);
    }

    #[cfg(unix)]
    #[test]
    fn bundle_inspection_blocks_symlink_escape() {
        use std::os::unix::fs::symlink;
        let bundle_dir = temp_dir("sym-bundle");
        let outside = temp_dir("sym-outside");
        fs::write(outside.join("plugin.json"), r#"{"name":"escaped"}"#).unwrap();
        symlink(outside.join("plugin.json"), bundle_dir.join("plugin.json")).unwrap();

        let err = inspect_bundle_path(&bundle_dir.to_string_lossy()).unwrap_err();
        assert!(err.contains("escape"), "unexpected error: {err}");

        let _ = fs::remove_dir_all(&bundle_dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn session_context_binds_enabled_only_redacts_secrets_and_caps_bytes() {
        let servers = vec![
            McpServer {
                id: "ctx".into(),
                name: "Context Server".into(),
                transport: McpTransport::Stdio,
                command: Some("ox-ctx".into()),
                args: vec!["--secret-arg".into(), "super_internal_arg".into()],
                url: None,
                secret_name: Some("mcp_ctx_token".into()),
                enabled: true,
            },
            McpServer {
                id: "off".into(),
                name: "Disabled Server".into(),
                transport: McpTransport::Https,
                command: None,
                args: Vec::new(),
                url: Some("https://mcp.example.com".into()),
                secret_name: None,
                enabled: false,
            },
        ];
        let bundles = vec![
            PluginBundle {
                id: "diff-skill".into(),
                name: "Diff Helper".into(),
                kind: BundleKind::Skill,
                version: Some("1.0.0".into()),
                description: "Contains ghp_leakyvalue999".into(),
                enabled: true,
                path: "/safe/diff-skill".into(),
                manifest_file: "SKILL.md".into(),
            },
            PluginBundle {
                id: "off-plugin".into(),
                name: "Off Plugin".into(),
                kind: BundleKind::Plugin,
                version: None,
                description: "Should not appear".into(),
                enabled: false,
                path: "/safe/off".into(),
                manifest_file: "plugin.json".into(),
            },
        ];

        assert!(format_session_context_from_store(&[], &[], 2048).is_none());
        let ctx = format_session_context_from_store(&servers, &bundles, 2048).unwrap();
        assert!(ctx.contains("ctx (Context Server, stdio)"));
        assert!(!ctx.contains("Disabled Server"));
        assert!(!ctx.contains("Off Plugin"));
        assert!(!ctx.contains("mcp_ctx_token"));
        assert!(!ctx.contains("super_internal_arg"));
        assert!(!ctx.contains("ghp_leakyvalue999"));
        assert!(ctx.contains("[REDACTED]"));

        let capped = format_session_context_from_store(&servers, &bundles, 48).unwrap();
        assert!(capped.len() <= 48);
    }

    #[test]
    fn format_mcp_call_result_honors_is_error_flag() {
        let ok_res = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "content": [{ "type": "text", "text": "all good" }]
            }
        });
        assert_eq!(format_mcp_call_result(&ok_res).unwrap(), "all good");

        let err_res = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "isError": true,
                "content": [{ "type": "text", "text": "permission denied" }]
            }
        });
        assert_eq!(format_mcp_call_result(&err_res).unwrap_err(), "permission denied");

        let bare_err = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": { "isError": true }
        });
        assert!(format_mcp_call_result(&bare_err).is_err());
    }

    #[test]
    fn mcp_curl_config_and_stdio_line_reader_enforce_limits() {
        let cfg = build_mcp_curl_config("https://mcp.example.com/rpc", Some("tok")).unwrap();
        assert!(cfg.contains("max-filesize = 1048576"));
        assert!(cfg.contains("connect-timeout = 10"));
        assert!(cfg.contains("max-redirs = 0"));

        let mut reader = BufReader::new(b"hello\nworld\n".as_slice());
        let mut buf = Vec::new();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap().as_deref(), Some("hello\n"));
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap().as_deref(), Some("world\n"));
        assert_eq!(read_line_capped(&mut reader, &mut buf, 16).unwrap(), None);

        let huge = format!("{}\n", "a".repeat(64));
        let mut huge_reader = BufReader::new(huge.as_bytes());
        assert_eq!(read_line_capped(&mut huge_reader, &mut buf, 16).unwrap(), None);
    }

    #[test]
    fn registry_parser_sanitizes_control_chars_and_requires_https_urls() {
        let root = json!({
            "servers": [{
                "server": {
                    "name": "io.example/demo\u{0007}\u{202e}",
                    "title": "Demo\n\tTitle\u{200b}",
                    "description": "Line1\r\nLine2\x1b[31m",
                    "version": "1.0.0\x00",
                    "remotes": [{ "url": "https://mcp.example.com/sse" }],
                    "packages": [{ "registryType": "npm", "identifier": "@org/pkg\n" }],
                    "websiteUrl": "http://insecure.example.com"
                }
            }, {
                "server": {
                    "name": "io.example/secure",
                    "websiteUrl": "https://secure.example.com"
                }
            }]
        });
        let items = parse_registry_servers(&root);
        assert_eq!(items.len(), 2);
        assert!(!items[0].title.chars().any(char::is_control));
        assert!(!items[0].description.chars().any(char::is_control));
        assert!(!items[0].version.chars().any(char::is_control));
        assert_eq!(items[0].package_name.as_deref(), Some("@org/pkg"));
        assert_eq!(items[0].website_url, None);
        assert_eq!(items[1].website_url.as_deref(), Some("https://secure.example.com"));
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryServerItem {
    pub id: String,
    pub name: String,
    pub title: String,
    pub description: String,
    pub version: String,
    pub url: Option<String>,
    pub package_name: Option<String>,
    pub website_url: Option<String>,
}

fn registry_encode_query(q: &str) -> String {
    let mut out = String::with_capacity(q.len() * 2);
    for b in q.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn slug_registry_id(name: &str) -> String {
    let mut s = String::with_capacity(name.len().min(60));
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            s.push(ch.to_ascii_lowercase());
        } else if !s.ends_with('-') && !s.is_empty() {
            s.push('-');
        }
        if s.len() >= 48 {
            break;
        }
    }
    s.trim_matches('-').to_string()
}

fn parse_registry_servers(root: &Value) -> Vec<RegistryServerItem> {
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(arr) = root.get("servers").and_then(Value::as_array) {
        for entry in arr {
            let srv = entry.get("server").unwrap_or(entry);
            let raw_name = srv.get("name").and_then(Value::as_str).unwrap_or("");
            let name = sanitize_single_line(raw_name, 160);
            if name.is_empty() || !seen.insert(name.clone()) {
                continue;
            }
            let raw_title = srv
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| name.split('/').next_back().unwrap_or(&name));
            let title = sanitize_single_line(raw_title, 80);
            let description = srv
                .get("description")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 240))
                .unwrap_or_default();
            let version = srv
                .get("version")
                .and_then(Value::as_str)
                .map(|s| sanitize_single_line(s, 32))
                .unwrap_or_default();
            let remote_url = srv
                .get("remotes")
                .and_then(Value::as_array)
                .and_then(|rs| rs.iter().find_map(|r| r.get("url").and_then(Value::as_str)))
                .map(str::trim)
                .filter(|u| {
                    u.starts_with("https://")
                        && !has_control_chars(u)
                        && !u.chars().any(char::is_whitespace)
                })
                .map(str::to_string);
            let package_name = srv
                .get("packages")
                .and_then(Value::as_array)
                .and_then(|ps| {
                    ps.iter().find_map(|p| {
                        let reg = p.get("registryType").and_then(Value::as_str)?;
                        if reg == "npm" {
                            p.get("identifier")
                                .and_then(Value::as_str)
                                .map(|s| sanitize_single_line(s, 160))
                                .filter(|s| !s.is_empty())
                        } else {
                            None
                        }
                    })
                });
            let website_url = srv
                .get("websiteUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|u| {
                    u.starts_with("https://")
                        && !has_control_chars(u)
                        && !u.chars().any(char::is_whitespace)
                })
                .map(str::to_string);
            let id = slug_registry_id(&name);
            if id.is_empty() {
                continue;
            }
            items.push(RegistryServerItem {
                id,
                name,
                title,
                description,
                version,
                url: remote_url,
                package_name,
                website_url,
            });
        }
    }
    items
}

/// Searches the official Model Context Protocol Registry (thousands of live servers).
#[tauri::command]
pub async fn mcp_registry_search(query: String, limit: Option<usize>) -> Result<Vec<RegistryServerItem>, String> {
    crate::util::run_blocking(move || mcp_registry_search_blocking(query, limit)).await
}

fn mcp_registry_search_blocking(query: String, limit: Option<usize>) -> Result<Vec<RegistryServerItem>, String> {
    let q = query.trim();
    let cap = limit.unwrap_or(24).clamp(1, 50);
    let url = if q.is_empty() {
        format!("https://registry.modelcontextprotocol.io/v0/servers?limit={cap}")
    } else {
        format!(
            "https://registry.modelcontextprotocol.io/v0/servers?search={}&limit={cap}",
            registry_encode_query(q)
        )
    };
    let output = no_window(Command::new("curl"))
        .args([
            "-fsSL",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--max-redirs",
            "3",
            "--connect-timeout",
            "10",
            "--max-time",
            "10",
            "--max-filesize",
            "1048576",
            "-A",
            "Mozilla/5.0 (compatible; KovaWork/1.0)",
            &url,
        ])
        .output()
        .map_err(|e| format!("curl unavailable: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "MCP Registry request failed (exit {})",
            output.status.code().unwrap_or(-1)
        ));
    }
    let root: Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid registry JSON: {e}"))?;
    Ok(parse_registry_servers(&root))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveredSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub source: &'static str,
}

const MAX_DISCOVERED_SKILLS: usize = 48;
const MAX_SKILL_CATALOG_BYTES: usize = 1500;
const MAX_LOADED_SKILLS: usize = 2;

fn contains_skill_word(haystack: &str, needle: &str) -> bool {
    if needle.len() < 4 {
        return false;
    }
    let needle_lower = needle.to_ascii_lowercase();
    if let Some(pos) = haystack.find(&needle_lower) {
        let before_ok = haystack[..pos]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        let after_ok = haystack[pos + needle_lower.len()..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric() && c != '_');
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

pub(crate) fn skill_matches_prompt(prompt_lower: &str, id: &str, name: &str) -> bool {
    let id_lower = id.to_ascii_lowercase();
    if prompt_lower.contains(&format!("@skill:{id_lower}")) {
        return true;
    }
    if contains_skill_word(prompt_lower, &id_lower) {
        return true;
    }
    if !name.is_empty() && name.to_ascii_lowercase() != id_lower {
        return contains_skill_word(prompt_lower, name);
    }
    false
}

fn scan_skills_dir(
    dir: &Path,
    source: &'static str,
    out: &mut Vec<DiscoveredSkill>,
    seen: &mut std::collections::HashSet<String>,
) {
    if out.len() >= MAX_DISCOVERED_SKILLS {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|x| x.path()))
        .collect();
    children.sort();
    for child in children {
        if out.len() >= MAX_DISCOVERED_SKILLS {
            break;
        }
        let Ok(canon_child) = fs::canonicalize(&child) else {
            continue;
        };
        if !canon_child.is_dir() {
            continue;
        }
        let skill_md = canon_child.join("SKILL.md");
        if skill_md.exists() {
            let Ok(canon_skill) = fs::canonicalize(&skill_md) else {
                continue;
            };
            // Block symlink escapes outside the skill directory.
            if !canon_skill.starts_with(&canon_child) || !canon_skill.is_file() {
                continue;
            }
            let raw_id = canon_child
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("skill");
            let id = slug_from_text(raw_id);
            let key = id.to_ascii_lowercase();
            if seen.contains(&key) {
                continue;
            }
            let Ok(content) = read_bounded_file(&canon_skill) else {
                continue;
            };
            let (parsed_name, parsed_desc, _ver) = parse_skill_frontmatter(&content);
            let name = if parsed_name.is_empty() {
                id.clone()
            } else {
                parsed_name
            };
            seen.insert(key);
            out.push(DiscoveredSkill {
                id,
                name,
                description: parsed_desc,
                path: canon_skill,
                source,
            });
        } else if canon_child.file_name().and_then(|s| s.to_str()) == Some("auto") {
            scan_skills_dir(&canon_child, source, out, seen);
        }
    }
}

/// Discovers skills from registered enabled bundles, `<repo>/skills/`, and global user skill dirs.
pub(crate) fn discover_available_skills(repo_root: &Path) -> Vec<DiscoveredSkill> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // 1. Registered enabled SKILL.md bundles (highest precedence).
    if let Ok(path) = store_path() {
        if let Ok(store) = read_store_at(&path) {
            for b in store.bundles {
                if !b.enabled || b.kind != BundleKind::Skill {
                    continue;
                }
                let Ok(canon_dir) = fs::canonicalize(&b.path) else {
                    continue;
                };
                let skill_path = canon_dir.join(&b.manifest_file);
                let Ok(canon_skill) = fs::canonicalize(&skill_path) else {
                    continue;
                };
                if !canon_skill.starts_with(&canon_dir) || !canon_skill.is_file() {
                    continue;
                }
                let key = b.id.to_ascii_lowercase();
                if seen.insert(key) {
                    out.push(DiscoveredSkill {
                        id: b.id,
                        name: b.name,
                        description: b.description,
                        path: canon_skill,
                        source: "registered",
                    });
                }
            }
        }
    }

    // 2. Repo-local skills (<repo>/skills/<slug>/SKILL.md and skills/auto/<slug>/SKILL.md).
    scan_skills_dir(&repo_root.join("skills"), "repo", &mut out, &mut seen);

    // 3. Global user skills (~/.agents/skills/ and ~/.gemini/skills/).
    if let Some(home) = dirs::home_dir() {
        scan_skills_dir(&home.join(".agents").join("skills"), "global", &mut out, &mut seen);
        scan_skills_dir(&home.join(".gemini").join("skills"), "global", &mut out, &mut seen);
    }

    out
}

fn format_skills_prompt_from_list(
    skills: &[DiscoveredSkill],
    prompt: &str,
    max_body_bytes: usize,
) -> Option<String> {
    if skills.is_empty() {
        return None;
    }
    let prompt_lower = prompt.to_ascii_lowercase();
    let mut lines = vec!["Available skills (use read_file on [path] or @skill:<id> to load):".to_string()];
    let mut used = lines[0].len();
    for s in skills {
        let safe_name = if looks_like_raw_secret(&s.name) {
            "[REDACTED]".to_string()
        } else {
            sanitize_single_line(&s.name, 64)
        };
        let desc = if s.description.is_empty() {
            String::new()
        } else if looks_like_raw_secret(&s.description) {
            " — [REDACTED]".to_string()
        } else {
            format!(" — {}", sanitize_single_line(&s.description, 100))
        };
        let line = format!(
            "- {} ({}): {}{} [path: {}]",
            s.id,
            s.source,
            safe_name,
            desc,
            sanitize_single_line(&s.path.to_string_lossy(), 180)
        );
        if used + line.len() + 1 > MAX_SKILL_CATALOG_BYTES {
            break;
        }
        used += line.len() + 1;
        lines.push(line);
    }

    // Progressive disclosure: inline full SKILL.md bodies for explicitly matched skills.
    let mut loaded = 0usize;
    for s in skills {
        if loaded >= MAX_LOADED_SKILLS {
            break;
        }
        if !skill_matches_prompt(&prompt_lower, &s.id, &s.name) {
            continue;
        }
        let Ok(body) = read_bounded_file(&s.path) else {
            continue;
        };
        let mut cut = body.len().min(max_body_bytes);
        while cut > 0 && !body.is_char_boundary(cut) {
            cut -= 1;
        }
        let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
        lines.push(format!(
            "\n### Loaded skill: {} ({})\n{}{}",
            s.id,
            s.path.to_string_lossy(),
            &body[..cut],
            truncated
        ));
        loaded += 1;
    }

    Some(lines.join("\n"))
}

/// Builds a progressive-disclosure skills catalog + inline `SKILL.md` body for matching skills.
pub(crate) fn build_skills_prompt_context(
    repo_root: &Path,
    prompt: &str,
    max_body_bytes: usize,
) -> Option<String> {
    let skills = discover_available_skills(repo_root);
    format_skills_prompt_from_list(&skills, prompt, max_body_bytes)
}

/// Loads a single skill's `SKILL.md` instructions by ID (matching OpenCode's on-demand `skill` tool).
pub(crate) fn load_skill_by_id(
    repo_root: &Path,
    raw_id: &str,
    max_bytes: usize,
) -> Result<(String, String, String), String> {
    let wanted = raw_id.trim().to_ascii_lowercase();
    if wanted.is_empty() || wanted.len() > 80 {
        return Err("Skill ID must be 1..80 characters".into());
    }
    let skills = discover_available_skills(repo_root);
    let skill = skills
        .into_iter()
        .find(|s| s.id.to_ascii_lowercase() == wanted || s.name.to_ascii_lowercase() == wanted)
        .ok_or_else(|| format!("Skill '{raw_id}' not found. Check available skills in the prompt."))?;
    let body = read_bounded_file(&skill.path)?;
    let mut cut = body.len().min(max_bytes);
    while cut > 0 && !body.is_char_boundary(cut) {
        cut -= 1;
    }
    let truncated = if cut < body.len() { "\n[...truncated]" } else { "" };
    Ok((
        skill.id,
        skill.path.to_string_lossy().to_string(),
        format!("{}{}", &body[..cut], truncated),
    ))
}

#[cfg(test)]
mod skill_loader_tests {
    use super::*;

    #[test]
    fn skill_discovery_loads_body_on_match_and_blocks_symlink_escape() {
        let base = std::env::temp_dir().join(format!("kova-skills-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let skill_dir = base.join("skills").join("rust-audit");
        let auto_dir = base.join("skills").join("auto").join("deploy-check");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::create_dir_all(&auto_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: Rust Audit\ndescription: Checks clippy and safety\n---\n# Steps\nRun cargo clippy --all-targets.\n",
        )
        .unwrap();
        fs::write(
            auto_dir.join("SKILL.md"),
            "---\nname: Deploy Check\ndescription: Verifies release assets\n---\nVerify checksums.\n",
        )
        .unwrap();

        #[cfg(unix)]
        {
            let outside = base.join("outside-secret.md");
            fs::write(&outside, "SECRET_OUTSIDE").unwrap();
            let escaped = base.join("skills").join("escaped");
            fs::create_dir_all(&escaped).unwrap();
            let _ = std::os::unix::fs::symlink(&outside, escaped.join("SKILL.md"));
        }

        let mut found = Vec::new();
        let mut seen = std::collections::HashSet::new();
        scan_skills_dir(&base.join("skills"), "repo", &mut found, &mut seen);
        assert_eq!(found.len(), 2, "expected rust-audit + deploy-check, symlink escape rejected");

        // Unrelated prompt lists metadata + path without inlining SKILL.md bodies.
        let catalog_only = format_skills_prompt_from_list(&found, "hello world", 4096).unwrap();
        assert!(catalog_only.contains("rust-audit"));
        assert!(catalog_only.contains("SKILL.md"));
        assert!(!catalog_only.contains("Run cargo clippy"));

        // Explicit @skill:<id> loads the full SKILL.md body.
        let loaded = format_skills_prompt_from_list(&found, "please use @skill:rust-audit", 4096).unwrap();
        assert!(loaded.contains("### Loaded skill: rust-audit"));
        assert!(loaded.contains("Run cargo clippy --all-targets."));

        // Word-boundary match loads body; max_body_bytes truncates cleanly.
        let trunc = format_skills_prompt_from_list(&found, "run deploy-check now", 32).unwrap();
        assert!(trunc.contains("### Loaded skill: deploy-check"));
        assert!(trunc.contains("[...truncated]"));

        let _ = fs::remove_dir_all(&base);
    }
}
