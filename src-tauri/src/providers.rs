//! Provider & Auth Registry — supports existing CLI subscriptions (`claude`,
//! `codex`, `gemini`, `opencode`), Vault-backed API keys (Anthropic, OpenAI,
//! Gemini, OpenRouter, Chutes, custom OpenAI-compatible), OAuth/CLI login
//! hints, and zero-key local endpoints (Ollama, LM Studio).
//!
//! Security invariants:
//! - Raw API keys are stored only in `secrets.rs` (OS keychain / 0600 file vault),
//!   never written into `providers.json`, and never returned to the renderer.
//! - Subscription auth checks test file/env *existence* only — token files are never read.
//! - Plain `http://` base URLs are restricted strictly to loopback hosts.
//! - CLI binary names disallow paths and shell metacharacters.

use crate::secrets::{present_secret_names, read_secret_internal, write_secret_internal, SecretVaultLock};
use crate::util::{hive_root, read_json_capped, write_json_atomic, no_window};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::State;

const MAX_PROVIDERS_JSON_BYTES: u64 = 256 * 1024;
const MAX_CUSTOM_PROVIDERS: usize = 32;
const KILO_GATEWAY_URL: &str = "https://ai-gateway.kilo.ai/api/v1";

pub(crate) fn is_opencode_inference(base: &str) -> bool {
    matches!(base.trim_end_matches('/'),
        "https://opencode.ai/inference/openai/v1" | "https://opencode.ai/inference/go/openai/v1")
}

pub(crate) fn is_opencode_cli_free_model(id: &str) -> bool {
    id.strip_prefix("opencode/").is_some_and(|m| m == "big-pickle" || m.ends_with("-free"))
        && crate::agent_exec::validate_cli_model(id).is_ok()
}

fn opencode_cli_free_models() -> Vec<RemoteModelItem> {
    let Ok(mut child) = no_window(Command::new("opencode"))
        .arg("models").stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return vec![] };
    let stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut output = String::new();
        let _ = stdout.take(1024 * 1024).read_to_string(&mut output);
        output
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return vec![],
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => { let _ = child.kill(); let _ = child.wait(); return vec![]; }
        }
    }
    reader.join().unwrap_or_default().lines().filter(|id| is_opencode_cli_free_model(id))
        .take(MAX_MODELS_PER_PROVIDER).map(|id| RemoteModelItem {
            provider_id: "opencode-sub".into(), provider_label: "OpenCode CLI (free chat)".into(),
            id: id.into(), name: id.trim_start_matches("opencode/").into(), free: true,
        }).collect()
}

pub(crate) fn validate_opencode_model(base: &str, model: &str) -> Result<(), String> {
    if is_opencode_inference(base) && (model == "big-pickle" || model.ends_with("-free") || model.ends_with(":free") || model.ends_with("/free")) {
        return Err("OpenCode free-tier models require OpenCode CLI. Select a model under OpenCode CLI (free chat), or use Zen/Go for paid API runs.".into());
    }
    Ok(())
}

pub(crate) fn opencode_session_header(base: &str, session: &str) -> Option<(String, String)> {
    is_opencode_inference(base).then(|| (
        "x-opencode-session".into(),
        format!("ses_{}", <sha2::Sha256 as sha2::Digest>::digest(session.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()),
    ))
}

pub(crate) fn is_kilo_auto_free(base_url: &str, model: &str) -> bool {
    base_url.trim_end_matches('/') == KILO_GATEWAY_URL && model == "kilo-auto/free"
}

#[derive(Default)]
pub struct ProvidersLock(pub Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthMethod {
    Subscription,
    ApiKey,
    Oauth,
    Local,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub cli_bin: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    #[serde(default)]
    pub model_hint: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub custom: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct ProvidersStore {
    #[serde(default)]
    overrides: HashMap<String, bool>,
    #[serde(default)]
    custom_providers: Vec<ProviderConfig>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    pub base_url: Option<String>,
    pub cli_bin: Option<String>,
    pub secret_name: Option<String>,
    pub env_var: Option<String>,
    pub login_command: Option<String>,
    pub model_hint: Option<String>,
    pub enabled: bool,
    pub custom: bool,
    pub cli_installed: bool,
    pub vault_key_present: bool,
    pub env_var_present: bool,
    pub auth_file_present: bool,
    pub ready: bool,
    pub status_summary: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeResult {
    pub id: String,
    pub ok: bool,
    pub kind: &'static str,
    pub summary: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderInput {
    pub id: String,
    pub label: String,
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub cli_bin: Option<String>,
    #[serde(default)]
    pub secret_name: Option<String>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    #[serde(default)]
    pub model_hint: Option<String>,
}

fn providers_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("providers.json"))
}

pub fn default_providers() -> Vec<ProviderConfig> {
    vec![
        ProviderConfig {
            id: "claude-sub".into(),
            label: "Claude (Subscription)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("claude".into()),
            secret_name: None,
            env_var: Some("ANTHROPIC_API_KEY".into()),
            login_command: Some("claude auth login".into()),
            model_hint: Some("claude-sonnet-4".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "codex-sub".into(),
            label: "Codex / ChatGPT (Subscription)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("codex".into()),
            secret_name: None,
            env_var: Some("OPENAI_API_KEY".into()),
            login_command: Some("codex login".into()),
            model_hint: Some("gpt-5".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "gemini-sub".into(),
            label: "Gemini CLI (Subscription)".into(),
            auth_method: AuthMethod::Oauth,
            base_url: None,
            cli_bin: Some("gemini".into()),
            secret_name: None,
            env_var: Some("GEMINI_API_KEY".into()),
            login_command: Some("gemini".into()),
            model_hint: Some("gemini-2.5-pro".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-sub".into(),
            label: "OpenCode (Subscription / Go)".into(),
            auth_method: AuthMethod::Subscription,
            base_url: None,
            cli_bin: Some("opencode".into()),
            secret_name: None,
            env_var: None,
            login_command: Some("opencode auth login".into()),
            model_hint: Some("opencode-go/kimi-k3".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "anthropic-api".into(),
            label: "Anthropic API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.anthropic.com/v1".into()),
            cli_bin: None,
            secret_name: Some("anthropic_api_key".into()),
            env_var: Some("ANTHROPIC_API_KEY".into()),
            login_command: None,
            model_hint: Some("claude-sonnet-4".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "openai-api".into(),
            label: "OpenAI API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.openai.com/v1".into()),
            cli_bin: None,
            secret_name: Some("openai_api_key".into()),
            env_var: Some("OPENAI_API_KEY".into()),
            login_command: None,
            model_hint: Some("gpt-4.1".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "gemini-api".into(),
            label: "Google Gemini API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://generativelanguage.googleapis.com/v1beta".into()),
            cli_bin: None,
            secret_name: Some("gemini_api_key".into()),
            env_var: Some("GEMINI_API_KEY".into()),
            login_command: None,
            model_hint: Some("gemini-2.5-flash".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "openrouter-api".into(),
            label: "OpenRouter API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://openrouter.ai/api/v1".into()),
            cli_bin: None,
            secret_name: Some("openrouter_api_key".into()),
            env_var: Some("OPENROUTER_API_KEY".into()),
            login_command: None,
            model_hint: Some("anthropic/claude-sonnet-4".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "chutes-api".into(),
            label: "Chutes AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://llm.chutes.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("chutes_api_key".into()),
            env_var: Some("CHUTES_API_KEY".into()),
            login_command: None,
            model_hint: Some("deepseek-ai/DeepSeek-V3".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-zen".into(),
            label: "OpenCode Zen (API Key)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://opencode.ai/inference/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("opencode_api_key".into()),
            env_var: Some("OPENCODE_API_KEY".into()),
            login_command: None,
            model_hint: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "opencode-go".into(),
            label: "OpenCode Go (API Key)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://opencode.ai/inference/go/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("opencode_api_key".into()),
            env_var: Some("OPENCODE_API_KEY".into()),
            login_command: None,
            model_hint: None,
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "groq-api".into(),
            label: "Groq".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.groq.com/openai/v1".into()),
            cli_bin: None,
            secret_name: Some("groq_api_key".into()),
            env_var: Some("GROQ_API_KEY".into()),
            login_command: None,
            model_hint: Some("llama-3.3-70b-versatile".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "deepseek-api".into(),
            label: "DeepSeek".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.deepseek.com".into()),
            cli_bin: None,
            secret_name: Some("deepseek_api_key".into()),
            env_var: Some("DEEPSEEK_API_KEY".into()),
            login_command: None,
            model_hint: Some("deepseek-chat".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "mistral-api".into(),
            label: "Mistral AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.mistral.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("mistral_api_key".into()),
            env_var: Some("MISTRAL_API_KEY".into()),
            login_command: None,
            model_hint: Some("mistral-large-latest".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "xai-api".into(),
            label: "xAI (Grok)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.x.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("xai_api_key".into()),
            env_var: Some("XAI_API_KEY".into()),
            login_command: None,
            model_hint: Some("grok-3".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "together-api".into(),
            label: "Together AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.together.xyz/v1".into()),
            cli_bin: None,
            secret_name: Some("together_api_key".into()),
            env_var: Some("TOGETHER_API_KEY".into()),
            login_command: None,
            model_hint: Some("meta-llama/Llama-3.3-70B-Instruct-Turbo".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "fireworks-api".into(),
            label: "Fireworks AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.fireworks.ai/inference/v1".into()),
            cli_bin: None,
            secret_name: Some("fireworks_api_key".into()),
            env_var: Some("FIREWORKS_API_KEY".into()),
            login_command: None,
            model_hint: Some("accounts/fireworks/models/deepseek-v3".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "perplexity-api".into(),
            label: "Perplexity AI".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.perplexity.ai".into()),
            cli_bin: None,
            secret_name: Some("perplexity_api_key".into()),
            env_var: Some("PERPLEXITY_API_KEY".into()),
            login_command: None,
            model_hint: Some("sonar-pro".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "cerebras-api".into(),
            label: "Cerebras".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.cerebras.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("cerebras_api_key".into()),
            env_var: Some("CEREBRAS_API_KEY".into()),
            login_command: None,
            model_hint: Some("llama-3.3-70b".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "nvidia-api".into(),
            label: "NVIDIA NIM".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://integrate.api.nvidia.com/v1".into()),
            cli_bin: None,
            secret_name: Some("nvidia_api_key".into()),
            env_var: Some("NVIDIA_API_KEY".into()),
            login_command: None,
            model_hint: Some("meta/llama-3.3-70b-instruct".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "github-models".into(),
            label: "GitHub Models".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://models.github.ai/inference".into()),
            cli_bin: None,
            secret_name: Some("github_models_token".into()),
            env_var: Some("GITHUB_TOKEN".into()),
            login_command: None,
            model_hint: Some("openai/gpt-4.1".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "dashscope-api".into(),
            label: "Qwen / DashScope (Intl)".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://dashscope-intl.aliyuncs.com/compatible-mode/v1".into()),
            cli_bin: None,
            secret_name: Some("dashscope_api_key".into()),
            env_var: Some("DASHSCOPE_API_KEY".into()),
            login_command: None,
            model_hint: Some("qwen-plus".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "moonshot-api".into(),
            label: "Moonshot / Kimi".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.moonshot.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("moonshot_api_key".into()),
            env_var: Some("MOONSHOT_API_KEY".into()),
            login_command: None,
            model_hint: Some("kimi-k2-0711-preview".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "tokenharbor-api".into(),
            label: "Token Harbor".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://tokenharbor.ai/v1".into()),
            cli_bin: None,
            secret_name: Some("tokenharbor_api_key".into()),
            env_var: Some("TOKEN_HARBOR_API_KEY".into()),
            login_command: None,
            model_hint: Some("gpt-4.1".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "kilocode-api".into(),
            label: "Kilo Code Gateway".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some(KILO_GATEWAY_URL.into()),
            cli_bin: None,
            secret_name: Some("kilocode_api_key".into()),
            env_var: Some("KILO_API_KEY".into()),
            login_command: None,
            model_hint: Some("anthropic/claude-sonnet-4".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "ollama-local".into(),
            label: "Ollama (Local)".into(),
            auth_method: AuthMethod::Local,
            base_url: Some("http://127.0.0.1:11434/v1".into()),
            cli_bin: Some("ollama".into()),
            secret_name: None,
            env_var: None,
            login_command: Some("ollama serve".into()),
            model_hint: Some("llama3.1".into()),
            enabled: true,
            custom: false,
        },
        ProviderConfig {
            id: "lmstudio-local".into(),
            label: "LM Studio (Local)".into(),
            auth_method: AuthMethod::Local,
            base_url: Some("http://127.0.0.1:1234/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: Some("local-model".into()),
            enabled: true,
            custom: false,
        },
    ]
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

fn extract_host_port(url: &str) -> Result<(&str, String, u16), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err("Base URL must be 1-256 characters".into());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("Base URL must not contain whitespace or control characters".into());
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("Base URL must start with https:// (or http:// for localhost)".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("Base URL is missing a host".into());
    }
    if authority.contains('@') {
        return Err("Base URL must not embed credentials".into());
    }
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| "Invalid IPv6 host in base URL".to_string())?;
        let host = &authority[..=end + 1];
        let after = &bracketed[end + 1..];
        let port = if after.is_empty() {
            if scheme == "https" { 443 } else { 80 }
        } else if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| "Invalid port in base URL".to_string())?
        } else {
            return Err("Invalid authority in base URL".into());
        };
        (host.to_string(), port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p.parse::<u16>().map_err(|_| "Invalid port in base URL".to_string())?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), if scheme == "https" { 443 } else { 80 })
    };
    if host.is_empty() || host.contains("..") {
        return Err("Invalid host in base URL".into());
    }
    if scheme == "http" && !is_loopback_host(&host) {
        return Err("Plain http:// is only allowed for loopback hosts (127.0.0.1, localhost, ::1)".into());
    }
    Ok((scheme, host, port))
}

pub fn validate_base_url(url: &str) -> Result<String, String> {
    extract_host_port(url)?;
    Ok(url.trim().trim_end_matches('/').to_string())
}

pub fn validate_provider_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty() || id.len() > 48 {
        return Err("Provider ID must be 1-48 characters".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    {
        return Err("Provider ID may only contain a-z, 0-9, '-' and '_'".into());
    }
    Ok(id)
}

pub fn validate_cli_bin(raw: &str) -> Result<String, String> {
    let bin = raw.trim();
    if bin.is_empty() || bin.len() > 32 {
        return Err("CLI binary name must be 1-32 characters".into());
    }
    if !bin
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("CLI binary name cannot contain paths or shell characters".into());
    }
    Ok(bin.to_string())
}

pub fn validate_secret_ref(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Secret name must be 1-64 characters".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err("Secret name may only contain letters, digits, '_', '-', '.'".into());
    }
    let lower = name.to_ascii_lowercase();
    let lb = lower.as_bytes();
    for (idx, _) in lower.match_indices("sk") {
        let prev_ok = idx == 0 || !lb[idx - 1].is_ascii_alphanumeric();
        let next = &lower[idx + 2..];
        if prev_ok && (next.starts_with('-') || next.starts_with('_')) {
            return Err("Secret name must be a Vault key ID, not a raw API key".into());
        }
    }
    for bad in ["ghp_", "gho_", "aiza", "akia", "xox", "nvapi-", "bearer"] {
        if lower.contains(bad) {
            return Err("Secret name must be a Vault key ID, not a raw API key".into());
        }
    }
    Ok(name.to_string())
}

fn validate_env_var(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 64 {
        return Err("Environment variable name must be 1-64 characters".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("Environment variable name must use A-Z, 0-9, and '_'".into());
    }
    Ok(name.to_string())
}

fn cli_on_path(bin: &str) -> bool {
    let Ok(valid) = validate_cli_bin(bin) else {
        return false;
    };
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| {
        dir.join(&valid).is_file()
            || cfg!(windows)
                && ["exe", "cmd", "bat"]
                    .iter()
                    .any(|ext| dir.join(format!("{valid}.{ext}")).is_file())
    })
}

/// Safe existence-only check for known subscription CLI auth files (never reads content).
fn auth_file_exists(cli_bin: Option<&str>) -> bool {
    let Some(bin) = cli_bin else { return false };
    let Some(home) = dirs::home_dir() else { return false };
    let candidates: Vec<PathBuf> = match bin {
        "claude" => vec![
            home.join(".claude").join(".credentials.json"),
            home.join(".claude.json"),
        ],
        "codex" => vec![home.join(".codex").join("auth.json")],
        "gemini" => vec![
            home.join(".gemini").join("oauth_creds.json"),
            home.join(".gemini").join("settings.json"),
        ],
        "opencode" => vec![
            home.join(".local").join("share").join("opencode").join("auth.json"),
            home.join(".config").join("opencode").join("opencode.json"),
        ],
        _ => Vec::new(),
    };
    candidates.iter().any(|p| p.is_file())
}

fn load_store() -> ProvidersStore {
    let Ok(path) = providers_path() else {
        return ProvidersStore::default();
    };
    if !path.exists() {
        return ProvidersStore::default();
    }
    read_json_capped(&path, MAX_PROVIDERS_JSON_BYTES, serde_json::json!({}))
        .ok()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn save_store(store: &ProvidersStore) -> Result<(), String> {
    let path = providers_path()?;
    let value = serde_json::to_value(store).map_err(|e| format!("Serialize providers error: {e}"))?;
    write_json_atomic(&path, &value, MAX_PROVIDERS_JSON_BYTES)
}

fn merged_configs(store: &ProvidersStore) -> Vec<ProviderConfig> {
    let mut list = default_providers();
    for custom in &store.custom_providers {
        list.push(custom.clone());
    }
    for item in &mut list {
        if let Some(flag) = store.overrides.get(&item.id) {
            item.enabled = *flag;
        }
    }
    list
}

/// Rust-only lookup for built-in and custom OpenAI-compatible provider configs.
pub(crate) fn lookup_provider_config(provider: &str) -> Option<ProviderConfig> {
    let key = provider.trim().to_ascii_lowercase();
    let store = load_store();
    merged_configs(&store)
        .into_iter()
        .find(|p| p.enabled && (p.id == key || p.id.starts_with(&format!("{key}-"))))
}

/// Rust-only lookup for built-in and custom OpenAI-compatible provider base URLs.
pub(crate) fn lookup_provider_base_url(provider: &str) -> Option<String> {
    lookup_provider_config(provider).and_then(|p| p.base_url)
}

fn status_from_config(cfg: ProviderConfig, vault_names: &HashSet<String>) -> ProviderStatus {
    let cli_installed = cfg.cli_bin.as_deref().map(cli_on_path).unwrap_or(false);
    let vault_key_present = cfg
        .secret_name
        .as_deref()
        .map(|name| vault_names.contains(name))
        .unwrap_or(false);
    let env_var_present = cfg
        .env_var
        .as_deref()
        .map(|k| std::env::var_os(k).map(|v| !v.is_empty()).unwrap_or(false))
        .unwrap_or(false);
    let auth_file_present = auth_file_exists(cfg.cli_bin.as_deref());

    let (ready, status_summary) = match cfg.auth_method {
        AuthMethod::Subscription | AuthMethod::Oauth => {
            if cli_installed && (auth_file_present || env_var_present) {
                (true, "CLI ready & signed in".into())
            } else if cli_installed {
                (false, "CLI installed — run login command".into())
            } else if env_var_present {
                (true, "API env var detected".into())
            } else {
                (false, "CLI not found on PATH".into())
            }
        }
        AuthMethod::ApiKey => {
            if vault_key_present {
                (true, "API key saved in Vault".into())
            } else if env_var_present {
                (true, "API key detected in env".into())
            } else {
                (false, "Add API key to enable".into())
            }
        }
        AuthMethod::Local => {
            if cli_installed {
                (true, "Local runtime detected — click Test".into())
            } else {
                (false, "Local endpoint — click Test to probe".into())
            }
        }
    };

    ProviderStatus {
        id: cfg.id,
        label: cfg.label,
        auth_method: cfg.auth_method,
        base_url: cfg.base_url,
        cli_bin: cfg.cli_bin,
        secret_name: cfg.secret_name,
        env_var: cfg.env_var,
        login_command: cfg.login_command,
        model_hint: cfg.model_hint,
        enabled: cfg.enabled,
        custom: cfg.custom,
        cli_installed,
        vault_key_present,
        env_var_present,
        auth_file_present,
        ready,
        status_summary,
    }
}

fn find_provider(store: &ProvidersStore, id: &str) -> Result<ProviderConfig, String> {
    let target = id.trim().to_ascii_lowercase();
    merged_configs(store)
        .into_iter()
        .find(|p| p.id == target)
        .ok_or_else(|| format!("Unknown provider '{id}'"))
}

fn probe_loopback_url(url: &str) -> ProviderProbeResult {
    let (_scheme, host, port) = match extract_host_port(url) {
        Ok(parts) => parts,
        Err(err) => {
            return ProviderProbeResult {
                id: String::new(),
                ok: false,
                kind: "local-tcp",
                summary: err,
            };
        }
    };
    let clean_host = host.trim_matches(['[', ']']);
    let addr_str = format!("{clean_host}:{port}");
    let mut addrs = match addr_str.to_socket_addrs() {
        Ok(iter) => iter,
        Err(err) => {
            return ProviderProbeResult {
                id: String::new(),
                ok: false,
                kind: "local-tcp",
                summary: format!("Resolve failed: {err}"),
            };
        }
    };
    let Some(sock) = addrs.next() else {
        return ProviderProbeResult {
            id: String::new(),
            ok: false,
            kind: "local-tcp",
            summary: "No loopback address resolved".into(),
        };
    };
    match TcpStream::connect_timeout(&sock, Duration::from_millis(500)) {
        Ok(_) => ProviderProbeResult {
            id: String::new(),
            ok: true,
            kind: "local-tcp",
            summary: format!("Reachable at {host}:{port}"),
        },
        Err(_) => ProviderProbeResult {
            id: String::new(),
            ok: false,
            kind: "local-tcp",
            summary: format!("Not listening on {host}:{port}"),
        },
    }
}

fn normalize_custom_input(input: CustomProviderInput) -> Result<ProviderConfig, String> {
    let id = validate_provider_id(&input.id)?;
    let builtin_ids: HashSet<String> = default_providers().into_iter().map(|p| p.id).collect();
    if builtin_ids.contains(&id) {
        return Err(format!("Provider ID '{id}' is reserved for a built-in provider"));
    }
    let label = input.label.trim();
    if label.is_empty() || label.len() > 64 {
        return Err("Label must be 1-64 characters".into());
    }
    let base_url = match input.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) => Some(validate_base_url(url)?),
        None => None,
    };
    let cli_bin = match input.cli_bin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(bin) => Some(validate_cli_bin(bin)?),
        None => None,
    };
    let secret_name = match input.secret_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sec) => Some(validate_secret_ref(sec)?),
        None if input.auth_method == AuthMethod::ApiKey => Some(format!("provider_{id}_api_key")),
        None => None,
    };
    let env_var = match input.env_var.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ev) => Some(validate_env_var(ev)?),
        None => None,
    };
    let login_command = input
        .login_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 96 && !s.bytes().any(|b| matches!(b, b';' | b'&' | b'|' | b'`' | b'$' | b'>' | b'<')))
        .map(ToString::to_string);
    let model_hint = input
        .model_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 80)
        .map(ToString::to_string);

    match input.auth_method {
        AuthMethod::ApiKey | AuthMethod::Local if base_url.is_none() => {
            return Err("Base URL is required for API key and local providers".into());
        }
        AuthMethod::Subscription | AuthMethod::Oauth if cli_bin.is_none() => {
            return Err("CLI binary name is required for subscription and OAuth providers".into());
        }
        _ => {}
    }

    Ok(ProviderConfig {
        id,
        label: label.to_string(),
        auth_method: input.auth_method,
        base_url,
        cli_bin,
        secret_name,
        env_var,
        login_command,
        model_hint,
        enabled: true,
        custom: true,
    })
}

#[tauri::command]
pub fn providers_list(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
) -> Result<Vec<ProviderStatus>, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    let store = load_store();
    Ok(merged_configs(&store)
        .into_iter()
        .map(|cfg| status_from_config(cfg, &vault_names))
        .collect())
}

#[tauri::command]
pub fn providers_set_api_key(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
    api_key: String,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let store = load_store();
    let cfg = find_provider(&store, &id)?;
    let secret_name = cfg
        .secret_name
        .clone()
        .unwrap_or_else(|| format!("provider_{}_api_key", cfg.id));
    let key_trimmed = api_key.trim();
    if key_trimmed.is_empty() {
        return Err("API key cannot be empty".into());
    }
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        write_secret_internal(&secret_name, key_trimmed)?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_toggle(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
    enabled: bool,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let mut store = load_store();
    let mut cfg = find_provider(&store, &id)?;
    cfg.enabled = enabled;
    store.overrides.insert(cfg.id.clone(), enabled);
    save_store(&store)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_upsert_custom(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    input: CustomProviderInput,
) -> Result<ProviderStatus, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let cfg = normalize_custom_input(input)?;
    let mut store = load_store();
    if let Some(pos) = store.custom_providers.iter().position(|p| p.id == cfg.id) {
        store.custom_providers[pos] = cfg.clone();
    } else {
        if store.custom_providers.len() >= MAX_CUSTOM_PROVIDERS {
            return Err("Custom provider limit reached (32)".into());
        }
        store.custom_providers.push(cfg.clone());
    }
    save_store(&store)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    Ok(status_from_config(cfg, &vault_names))
}

#[tauri::command]
pub fn providers_remove_custom(
    lock: State<'_, ProvidersLock>,
    id: String,
) -> Result<bool, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let target = id.trim().to_ascii_lowercase();
    let mut store = load_store();
    let before = store.custom_providers.len();
    store.custom_providers.retain(|p| p.id != target);
    store.overrides.remove(&target);
    let removed = store.custom_providers.len() < before;
    if removed {
        save_store(&store)?;
    }
    Ok(removed)
}

#[tauri::command]
pub async fn providers_test(app: tauri::AppHandle, id: String) -> Result<ProviderProbeResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || providers_test_blocking(app.state::<ProvidersLock>(), app.state::<SecretVaultLock>(), id)).await
}

fn providers_test_blocking(
    lock: State<'_, ProvidersLock>,
    vault_lock: State<'_, SecretVaultLock>,
    id: String,
) -> Result<ProviderProbeResult, String> {
    let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
    let store = load_store();
    let cfg = find_provider(&store, &id)?;
    let vault_names = {
        let _v = vault_lock.0.lock().map_err(|_| "vault lock poisoned")?;
        present_secret_names().unwrap_or_default()
    };
    let status = status_from_config(cfg.clone(), &vault_names);
    let mut result = match cfg.auth_method {
        AuthMethod::Local => {
            if let Some(url) = cfg.base_url.as_deref() {
                if let Ok((_, host, _)) = extract_host_port(url) {
                    if is_loopback_host(&host) {
                        probe_loopback_url(url)
                    } else {
                        ProviderProbeResult {
                            id: cfg.id.clone(),
                            ok: false,
                            kind: "local-tcp",
                            summary: "TCP probe only runs on loopback addresses".into(),
                        }
                    }
                } else {
                    ProviderProbeResult {
                        id: cfg.id.clone(),
                        ok: false,
                        kind: "local-tcp",
                        summary: "Invalid base URL".into(),
                    }
                }
            } else {
                ProviderProbeResult {
                    id: cfg.id.clone(),
                    ok: false,
                    kind: "local-tcp",
                    summary: "No base URL configured".into(),
                }
            }
        }
        AuthMethod::Subscription | AuthMethod::Oauth => ProviderProbeResult {
            id: cfg.id.clone(),
            ok: status.ready,
            kind: "cli-auth",
            summary: status.status_summary,
        },
        AuthMethod::ApiKey => {
            let url_ok = cfg.base_url.as_deref().map(|u| validate_base_url(u).is_ok()).unwrap_or(false);
            let ok = status.ready && url_ok;
            let summary = if ok {
                "Vault/env key present and HTTPS endpoint valid".into()
            } else if !url_ok {
                "Invalid endpoint URL".into()
            } else {
                "Missing API key in Vault or environment".into()
            };
            ProviderProbeResult {
                id: cfg.id.clone(),
                ok,
                kind: "vault-key",
                summary,
            }
        }
    };
    result.id = cfg.id;
    Ok(result)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelItem {
    pub provider_id: String,
    pub provider_label: String,
    pub id: String,
    pub name: String,
    pub free: bool,
}

const MAX_MODELS_PER_PROVIDER: usize = 1000;
const MAX_MODELS_TOTAL: usize = 4000;
const MODELS_FETCH_TIMEOUT_SECS: u64 = 20;

fn escape_curl_cfg_val(raw: &str) -> Result<String, String> {
    if raw.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
        return Err("Header or URL contains invalid control characters".into());
    }
    Ok(raw.replace('\\', "\\\\").replace('"', "\\\""))
}

fn is_zero_price(val: Option<&Value>) -> bool {
    match val {
        Some(Value::String(s)) => s.trim().parse::<f64>().map(|n| n == 0.0).unwrap_or(false),
        Some(Value::Number(n)) => n.as_f64().map(|v| v == 0.0).unwrap_or(false),
        _ => false,
    }
}

fn models_url_for_provider(provider_id: &str, base: &str) -> String {
    let key_lower = provider_id.to_ascii_lowercase();
    if base == "https://opencode.ai/inference/openai/v1" {
        "https://opencode.ai/inference/v1/models".into()
    } else if base == "https://opencode.ai/inference/go/openai/v1" {
        "https://opencode.ai/inference/go/v1/models".into()
    } else if key_lower == "ollama-local" {
        let root = base.strip_suffix("/v1").unwrap_or(base);
        format!("{root}/api/tags")
    } else if matches!(key_lower.as_str(), "anthropic" | "anthropic-api") {
        format!("{base}/models?limit={MAX_MODELS_PER_PROVIDER}")
    } else if matches!(key_lower.as_str(), "gemini" | "gemini-api" | "google") {
        format!("{base}/models?pageSize={MAX_MODELS_PER_PROVIDER}")
    } else {
        format!("{base}/models")
    }
}

fn entry_supports_generation(entry: &Value) -> bool {
    let Some(methods) = entry
        .get("supportedGenerationMethods")
        .and_then(Value::as_array)
    else {
        return true;
    };
    if methods.is_empty() {
        return true;
    }
    methods
        .iter()
        .any(|m| m.as_str().map(|s| s == "generateContent").unwrap_or(false))
}

fn parse_models_response(
    provider_id: &str,
    provider_label: &str,
    raw_json: &str,
) -> Result<Vec<RemoteModelItem>, String> {
    let val: Value =
        serde_json::from_str(raw_json).map_err(|e| format!("Invalid models JSON: {e}"))?;
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    let (entries, is_models_shape) = if let Some(arr) = val.get("data").and_then(Value::as_array) {
        (Some(arr), false)
    } else if let Some(arr) = val.get("models").and_then(Value::as_array) {
        (Some(arr), true)
    } else if let Some(arr) = val.as_array() {
        (Some(arr), false)
    } else {
        (None, false)
    };

    if let Some(arr) = entries {
        for entry in arr {
            if !entry_supports_generation(entry) {
                continue;
            }
            let raw_id = if is_models_shape {
                entry.get("name").or_else(|| entry.get("id"))
            } else {
                entry.get("id").or_else(|| entry.get("name"))
            }
            .and_then(Value::as_str)
            .map(str::trim);
            let Some(raw_id) = raw_id else {
                continue;
            };
            let id = raw_id.strip_prefix("models/").unwrap_or(raw_id);
            if matches!(provider_id, "opencode-zen" | "opencode-go") {
                let chat = entry.get("type").and_then(Value::as_str).is_none_or(|t| t == "chat");
                let cost = entry.pointer("/cost/text");
                let free_tier = provider_id == "opencode-zen" && (id == "big-pickle"
                    || id.ends_with("-free")
                    || cost.is_some_and(|c| is_zero_price(c.pointer("/input/price")) && is_zero_price(c.pointer("/output/price"))));
                if !chat || free_tier { continue; }
            }
            if id.is_empty() || !seen.insert(id.to_string()) {
                continue;
            }
            let name = entry
                .get("display_name")
                .or_else(|| entry.get("displayName"))
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .map(|s| s.strip_prefix("models/").unwrap_or(s))
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let pricing = entry.get("pricing");
            let price_free = pricing
                .map(|p| is_zero_price(p.get("prompt")) && is_zero_price(p.get("completion")))
                .unwrap_or(false);
            let free = provider_id == "ollama-local"
                || price_free
                || id.ends_with(":free")
                || id.contains("/free")
                || id.ends_with("-free")
                || name.to_ascii_lowercase().contains("(free)");
            items.push(RemoteModelItem {
                provider_id: provider_id.to_string(),
                provider_label: provider_label.to_string(),
                id: id.to_string(),
                name,
                free,
            });
        }
    }

    items.sort_by(|a, b| {
        b.free
            .cmp(&a.free)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    if items.len() > MAX_MODELS_PER_PROVIDER {
        items.truncate(MAX_MODELS_PER_PROVIDER);
    }
    Ok(items)
}

fn resolve_provider_secret(cfg: &ProviderConfig) -> Option<String> {
    cfg.secret_name
        .as_deref()
        .and_then(read_secret_internal)
        .or_else(|| {
            cfg.env_var
                .as_deref()
                .and_then(|ev| std::env::var(ev).ok())
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
}

fn fetch_models_for_provider(cfg: &ProviderConfig, secret: Option<&str>) -> Result<Vec<RemoteModelItem>, String> {
    let base = validate_base_url(cfg.base_url.as_deref().unwrap_or(""))?;
    let is_loopback_http = base.starts_with("http://");
    let key_lower = cfg.id.to_ascii_lowercase();
    let url = models_url_for_provider(&cfg.id, &base);

    let mut cfg_txt = String::new();
    cfg_txt.push_str("silent\nshow-error\nfail\n");
    cfg_txt.push_str(&format!("max-time = {MODELS_FETCH_TIMEOUT_SECS}\n"));
    cfg_txt.push_str("max-redirs = 0\n");
    if is_loopback_http {
        cfg_txt.push_str("proto = \"=http\"\nnoproxy = \"127.0.0.1,localhost,::1\"\n");
    } else {
        cfg_txt.push_str("proto = \"=https\"\ntlsv1.2\n");
    }
    cfg_txt.push_str("header = \"Accept: application/json\"\n");

    if matches!(key_lower.as_str(), "anthropic" | "anthropic-api") {
        let key = secret.filter(|s| !s.is_empty()).ok_or("Missing Anthropic key")?;
        cfg_txt.push_str(&format!("header = \"x-api-key: {}\"\n", escape_curl_cfg_val(key)?));
        cfg_txt.push_str("header = \"anthropic-version: 2023-06-01\"\n");
    } else if matches!(key_lower.as_str(), "gemini" | "gemini-api" | "google") {
        let key = secret.filter(|s| !s.is_empty()).ok_or("Missing Gemini key")?;
        cfg_txt.push_str(&format!("header = \"x-goog-api-key: {}\"\n", escape_curl_cfg_val(key)?));
    } else if let Some(key) = secret.filter(|s| !s.is_empty()) {
        cfg_txt.push_str(&format!("header = \"Authorization: Bearer {}\"\n", escape_curl_cfg_val(key)?));
    } else if !is_loopback_http {
        return Err("Missing API key".into());
    }
    cfg_txt.push_str(&format!("url = \"{}\"\n", escape_curl_cfg_val(&url)?));

    let mut child = no_window(Command::new("curl"))
        .args(["--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed invoking curl: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cfg_txt.as_bytes())
            .map_err(|e| format!("Failed writing curl config: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("Model fetch failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let scrubbed = secret.map(|s| err.replace(s, "[REDACTED]")).unwrap_or(err);
        return Err(if scrubbed.is_empty() {
            format!("HTTP model list failed (exit {})", out.status.code().unwrap_or(-1))
        } else {
            scrubbed
        });
    }
    let body = String::from_utf8_lossy(&out.stdout);
    parse_models_response(&cfg.id, &cfg.label, &body)
}

#[tauri::command]
pub async fn providers_fetch_models(app: tauri::AppHandle, provider_id: Option<String>) -> Result<Vec<RemoteModelItem>, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || providers_fetch_models_blocking(app.state::<ProvidersLock>(), provider_id)).await
}

fn providers_fetch_models_blocking(
    lock: State<'_, ProvidersLock>,
    provider_id: Option<String>,
) -> Result<Vec<RemoteModelItem>, String> {
    let targets: Vec<(ProviderConfig, Option<String>)> = {
        let _guard = lock.0.lock().map_err(|_| "providers lock poisoned")?;
        let store = load_store();
        let configs = if let Some(ref pid) = provider_id {
            vec![find_provider(&store, pid)?]
        } else {
            merged_configs(&store)
                .into_iter()
                .filter(|p| {
                    p.enabled
                        && p.base_url.is_some()
                        && matches!(p.auth_method, AuthMethod::ApiKey | AuthMethod::Local)
                })
                .collect()
        };
        configs
            .into_iter()
            .filter_map(|cfg| {
                let sec = resolve_provider_secret(&cfg);
                if cfg.auth_method == AuthMethod::Local || sec.is_some() {
                    Some((cfg, sec))
                } else {
                    None
                }
            })
            .collect()
    };

    let mut all_models = Vec::new();
    if provider_id.as_deref().is_none_or(|id| id == "opencode-sub") {
        all_models.extend(opencode_cli_free_models());
    }
    std::thread::scope(|s| {
        let handles: Vec<_> = targets
            .iter()
            .map(|(cfg, sec)| s.spawn(move || fetch_models_for_provider(cfg, sec.as_deref())))
            .collect();
        for h in handles {
            if let Ok(Ok(mut list)) = h.join() {
                all_models.append(&mut list);
                if all_models.len() >= MAX_MODELS_TOTAL {
                    all_models.truncate(MAX_MODELS_TOTAL);
                    break;
                }
            }
        }
    });

    Ok(all_models)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_catalog_and_session_use_current_endpoints() {
        let base = "https://opencode.ai/inference/go/openai/v1";
        assert!(validate_opencode_model(base, "big-pickle").is_err());
        assert!(validate_opencode_model(base, "gpt-5.4-mini").is_ok());
        let header = opencode_session_header(base, "session-a").unwrap();
        assert_eq!(header.0, "x-opencode-session");
        assert_eq!(Some(header.clone()), opencode_session_header(base, "session-a"));
        assert_ne!(Some(header), opencode_session_header(base, "session-b"));
        assert!(opencode_session_header("https://example.com/v1", "session-a").is_none());
        let list = r#"{"data":[{"id":"big-pickle","type":"chat"},{"id":"paid","type":"chat"},{"id":"image","type":"image"},{"id":"free","type":"chat","cost":{"text":{"input":{"price":0},"output":{"price":0}}}}]}"#;
        let models = parse_models_response("opencode-zen", "OpenCode", list).unwrap();
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["paid"]);
    }

    #[test]
    fn base_url_allows_https_and_loopback_http_only() {
        assert_eq!(
            validate_base_url("https://api.openai.com/v1/").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            validate_base_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert!(validate_base_url("http://localhost:1234/v1").is_ok());
        assert!(validate_base_url("http://[::1]:11434/v1").is_ok());
        assert!(validate_base_url("http://api.openai.com/v1").is_err());
        assert!(validate_base_url("https://user:pass@api.openai.com/v1").is_err());
        assert!(validate_base_url("ftp://example.com").is_err());
    }

    #[test]
    fn secret_ref_rejects_raw_api_keys() {
        assert!(validate_secret_ref("anthropic_api_key").is_ok());
        assert!(validate_secret_ref("provider_my_llm_api_key").is_ok());
        assert!(validate_secret_ref("task_api_key").is_ok());
        assert!(validate_secret_ref("desk_key").is_ok());
        assert!(validate_secret_ref("sk-proj-1234567890").is_err());
        assert!(validate_secret_ref("sk_1234567890").is_err());
        assert!(validate_secret_ref("ghp_1234567890").is_err());
        assert!(validate_secret_ref("has spaces").is_err());
    }

    #[test]
    fn cli_bin_blocks_paths_and_shell_metachars() {
        assert_eq!(validate_cli_bin("claude").unwrap(), "claude");
        assert!(validate_cli_bin("/bin/sh").is_err());
        assert!(validate_cli_bin("claude;whoami").is_err());
        assert!(validate_cli_bin("codex && id").is_err());
    }

    #[test]
    fn normalize_custom_provider_validates_and_never_stores_keys() {
        let cfg = normalize_custom_input(CustomProviderInput {
            id: "acme-custom-api".into(),
            label: "Acme LLM API".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://api.acme-llm.example/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: Some("ACME_API_KEY".into()),
            login_command: None,
            model_hint: Some("acme-chat".into()),
        })
        .unwrap();
        assert_eq!(cfg.secret_name.as_deref(), Some("provider_acme-custom-api_api_key"));
        assert!(cfg.custom);

        let serialized = serde_json::to_string(&cfg).unwrap();
        assert!(!serialized.contains("sk-"));
    }

    #[test]
    fn custom_provider_rejects_builtin_id_collision() {
        let err = normalize_custom_input(CustomProviderInput {
            id: "openai-api".into(),
            label: "Fake".into(),
            auth_method: AuthMethod::ApiKey,
            base_url: Some("https://example.com/v1".into()),
            cli_bin: None,
            secret_name: None,
            env_var: None,
            login_command: None,
            model_hint: None,
        })
        .unwrap_err();
        assert!(err.contains("reserved"));
    }

    #[test]
    fn parse_models_response_handles_openai_gemini_and_ollama() {
        let oai = r#"{"data":[{"id":"paid/model","name":"Paid"},{"id":"kilo-auto/free","name":"Kilo Auto","pricing":{"prompt":"0","completion":"0"}}]}"#;
        let list = parse_models_response("openrouter-api", "OpenRouter API", oai).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].free && list[0].id == "kilo-auto/free");

        let gem = r#"{"models":[{"name":"models/gemini-2.5-flash","displayName":"Gemini 2.5 Flash"}]}"#;
        let gl = parse_models_response("gemini-api", "Google Gemini API", gem).unwrap();
        assert_eq!(gl[0].id, "gemini-2.5-flash");
        assert_eq!(gl[0].name, "Gemini 2.5 Flash");

        let ollama = r#"{"models":[{"name":"llama3.1:latest"}]}"#;
        let ol = parse_models_response("ollama-local", "Ollama (Local)", ollama).unwrap();
        assert_eq!(ol[0].id, "llama3.1:latest");
        assert!(ol[0].free);
    }

    #[test]
    fn parse_models_response_handles_bare_array_and_generation_methods() {
        let bare = r#"[{"id":"custom/model-a","name":"Model A"},{"id":"custom/model-b:free"}]"#;
        let list = parse_models_response("custom-api", "Custom", bare).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].free && list[0].id == "custom/model-b:free");

        let gem = r#"{"models":[
            {"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","supportedGenerationMethods":["generateContent"]},
            {"name":"models/text-embedding-004","displayName":"Embedding","supportedGenerationMethods":["embedContent"]},
            {"id":"alt-model-id","displayName":"Alt Model"}
        ]}"#;
        let gl = parse_models_response("gemini-api", "Google Gemini API", gem).unwrap();
        assert_eq!(gl.len(), 2);
        assert!(gl.iter().any(|m| m.id == "gemini-2.5-pro"));
        assert!(gl.iter().any(|m| m.id == "alt-model-id"));
        assert!(!gl.iter().any(|m| m.id == "text-embedding-004"));
    }

    #[test]
    fn parse_models_response_preserves_over_200_models_and_sorts_before_truncating() {
        let mut entries = Vec::new();
        for i in 0..250 {
            entries.push(format!(r#"{{"id":"vendor/model-{i:03}","name":"Model {i:03}"}}"#));
        }
        let body = format!(r#"{{"data":[{}]}}"#, entries.join(","));
        let list = parse_models_response("openrouter-api", "OpenRouter API", &body).unwrap();
        assert_eq!(list.len(), 250);

        let mut big = Vec::new();
        for i in 0..(MAX_MODELS_PER_PROVIDER + 25) {
            big.push(format!(r#"{{"id":"vendor/paid-{i:04}","name":"Paid {i:04}"}}"#));
        }
        big.push(r#"{"id":"vendor/late-free:free","name":"Late Free"}"#.to_string());
        let big_body = format!(r#"{{"data":[{}]}}"#, big.join(","));
        let big_list = parse_models_response("openrouter-api", "OpenRouter API", &big_body).unwrap();
        assert_eq!(big_list.len(), MAX_MODELS_PER_PROVIDER);
        assert!(big_list[0].free && big_list[0].id == "vendor/late-free:free");
    }

    #[test]
    fn models_url_for_provider_uses_high_limits_and_ollama_tags() {
        assert_eq!(
            models_url_for_provider("anthropic-api", "https://api.anthropic.com/v1"),
            "https://api.anthropic.com/v1/models?limit=1000"
        );
        assert_eq!(
            models_url_for_provider("gemini-api", "https://generativelanguage.googleapis.com/v1beta"),
            "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
        );
        assert_eq!(
            models_url_for_provider("ollama-local", "http://127.0.0.1:11434/v1"),
            "http://127.0.0.1:11434/api/tags"
        );
        assert_eq!(
            models_url_for_provider("openrouter-api", "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/models"
        );
    }
}
