//! Normalized LSP-style Compiler Diagnostics Runner.
//!
//! Runs lightweight local toolchain checks (`cargo check --message-format=short`,
//! `tsc --noEmit`, `ruff check --output-format concise`, `pyright --outputjson`)
//! inside `repo_cwd` and parses line-accurate diagnostics into a uniform JSON
//! shape so agents fix real compiler errors instead of guessing.

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::process::Command;

const MAX_DIAGNOSTICS: usize = 60;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnostic {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub severity: String, // error | warning
    pub message: String,
    pub source: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsReport {
    pub ok: bool,
    pub repo_cwd: String,
    pub tools_run: Vec<String>,
    pub tools_skipped: Vec<String>,
    pub error_count: usize,
    pub warning_count: usize,
    pub diagnostics: Vec<LspDiagnostic>,
}

/// Parses `cargo check --message-format=short` lines:
/// `src/foo.rs:12:5: error[E0425]: cannot find value`
pub fn parse_cargo_short(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let severity = if t.contains(": error") {
            "error"
        } else if t.contains(": warning") {
            "warning"
        } else {
            continue;
        };
        let mut parts = t.splitn(4, ':');
        let Some(file) = parts.next() else { continue };
        let Some(ln_str) = parts.next() else { continue };
        let Some(col_str) = parts.next() else { continue };
        let Some(msg) = parts.next() else { continue };
        let Ok(line_no) = ln_str.trim().parse::<usize>() else {
            continue;
        };
        let col_no = col_str.trim().parse::<usize>().unwrap_or(1);
        hits.push(LspDiagnostic {
            file: file.trim().replace('\\', "/"),
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message: msg.trim().chars().take(240).collect(),
            source: "rustc".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Parses `tsc --noEmit` lines:
/// `src/App.tsx(14,7): error TS2322: Type 'number' is not assignable...`
pub fn parse_tsc_output(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let Some((head, msg_part)) = t.split_once("): error ") else {
            continue;
        };
        let Some((file, coords)) = head.rsplit_once('(') else {
            continue;
        };
        let mut num_parts = coords.split(',');
        let line_no = num_parts
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        let col_no = num_parts
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        hits.push(LspDiagnostic {
            file: file.trim().replace('\\', "/"),
            line: line_no,
            column: col_no,
            severity: "error".to_string(),
            message: msg_part.trim().chars().take(240).collect(),
            source: "tsc".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

fn run_cargo_diag(root: &Path) -> Option<(bool, Vec<LspDiagnostic>)> {
    let manifest = if root.join("src-tauri/Cargo.toml").is_file() {
        root.join("src-tauri/Cargo.toml")
    } else if root.join("Cargo.toml").is_file() {
        root.join("Cargo.toml")
    } else {
        return None;
    };
    let out = Command::new("cargo")
        .args([
            "check",
            "--manifest-path",
            &manifest.to_string_lossy(),
            "--message-format=short",
        ])
        .current_dir(root)
        .output()
        .ok()?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Some((out.status.success(), parse_cargo_short(&combined)))
}

fn run_tsc_diag(root: &Path) -> Option<(bool, Vec<LspDiagnostic>)> {
    let project_dir = if root.join("frontend-upgrade/tsconfig.json").is_file() {
        root.join("frontend-upgrade")
    } else if root.join("tsconfig.json").is_file() {
        root.to_path_buf()
    } else {
        return None;
    };
    // Windows: `npx` is a .cmd/.ps1 shim that CreateProcess cannot spawn
    // directly, so prefer the project's local TypeScript compiler via node,
    // then fall back to npx.cmd / npx.
    let tsc_js = project_dir
        .join("node_modules")
        .join("typescript")
        .join("bin")
        .join("tsc");
    let out = if tsc_js.is_file() {
        match Command::new("node")
            .args([tsc_js.to_string_lossy().as_ref(), "--noEmit"])
            .current_dir(&project_dir)
            .output()
        {
            Ok(o) => o,
            Err(_) => Command::new("npx.cmd")
                .args(["--no-install", "tsc", "--noEmit"])
                .current_dir(&project_dir)
                .output()
                .ok()?,
        }
    } else {
        match Command::new("npx.cmd")
            .args(["--no-install", "tsc", "--noEmit"])
            .current_dir(&project_dir)
            .output()
        {
            Ok(o) => o,
            Err(_) => Command::new("npx")
                .args(["--no-install", "tsc", "--noEmit"])
                .current_dir(&project_dir)
                .output()
                .ok()?,
        }
    };
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Some((out.status.success(), parse_tsc_output(&combined)))
}

/// Parses `ruff check --output-format concise` lines:
/// `evals/run.py:12:5: F821 Undefined name 'foo'`
pub fn parse_ruff_concise(output: &str) -> Vec<LspDiagnostic> {
    let mut hits = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        let mut parts = t.splitn(4, ':');
        let Some(file) = parts.next() else { continue };
        let Some(ln_str) = parts.next() else { continue };
        let Some(col_str) = parts.next() else { continue };
        let Some(msg) = parts.next() else { continue };
        let Ok(line_no) = ln_str.trim().parse::<usize>() else {
            continue;
        };
        let Ok(col_no) = col_str.trim().parse::<usize>() else {
            continue;
        };
        let msg_trim = msg.trim();
        if msg_trim.is_empty() {
            continue;
        }
        let code = msg_trim.split_whitespace().next().unwrap_or("");
        let severity = if matches!(code, "E999" | "F821" | "F822" | "F823")
            || msg_trim.contains("invalid-syntax")
            || msg_trim.contains("SyntaxError")
        {
            "error"
        } else {
            "warning"
        };
        hits.push(LspDiagnostic {
            file: file.trim().replace('\\', "/"),
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message: msg_trim.chars().take(240).collect(),
            source: "ruff".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Parses `pyright --outputjson` stdout into normalized diagnostics.
pub fn parse_pyright_json(output: &str) -> Vec<LspDiagnostic> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(output) else {
        return Vec::new();
    };
    let Some(arr) = val.get("generalDiagnostics").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for item in arr {
        let file = item
            .get("file")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .replace('\\', "/");
        let start = item.get("range").and_then(|r| r.get("start"));
        let line_no = start
            .and_then(|s| s.get("line"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize + 1)
            .unwrap_or(1);
        let col_no = start
            .and_then(|s| s.get("character"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize + 1)
            .unwrap_or(1);
        let sev_raw = item
            .get("severity")
            .and_then(|v| v.as_str())
            .unwrap_or("warning");
        let severity = if sev_raw.eq_ignore_ascii_case("error") {
            "error"
        } else {
            "warning"
        };
        let message = item
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(240)
            .collect::<String>();
        if file.is_empty() || message.is_empty() {
            continue;
        }
        hits.push(LspDiagnostic {
            file,
            line: line_no,
            column: col_no,
            severity: severity.to_string(),
            message,
            source: "pyright".to_string(),
        });
        if hits.len() >= MAX_DIAGNOSTICS {
            break;
        }
    }
    hits
}

/// Fast zero-subprocess parser that extracts structured diagnostics from a
/// captured compiler/linter error excerpt (rustc, tsc, ruff, or pyright JSON).
pub fn parse_error_excerpt(raw: &str) -> Vec<LspDiagnostic> {
    let mut out = parse_cargo_short(raw);
    if out.is_empty() {
        out = parse_tsc_output(raw);
    }
    if out.is_empty() && raw.trim_start().starts_with('{') {
        out = parse_pyright_json(raw);
    }
    if out.is_empty() {
        out = parse_ruff_concise(raw);
    }
    out.truncate(MAX_DIAGNOSTICS);
    out
}

/// Filters diagnostics by optional relative file substring and severity (`error` | `warning` | `all`).
pub fn filter_diagnostics(
    diags: Vec<LspDiagnostic>,
    file_filter: Option<&str>,
    severity_filter: Option<&str>,
) -> Vec<LspDiagnostic> {
    let file_q = file_filter
        .map(|s| s.trim().replace('\\', "/").to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let sev_q = severity_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "all");
    diags
        .into_iter()
        .filter(|d| {
            let file_ok = file_q
                .as_deref()
                .is_none_or(|q| d.file.to_ascii_lowercase().contains(q));
            let sev_ok = sev_q
                .as_deref()
                .is_none_or(|s| d.severity.eq_ignore_ascii_case(s));
            file_ok && sev_ok
        })
        .collect()
}

fn has_python_files(root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if matches!(name, ".git" | "node_modules" | "target" | "dist" | "__pycache__") {
            continue;
        }
        if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("py") {
            return true;
        }
        if path.is_dir() {
            if let Ok(sub) = fs::read_dir(&path) {
                if sub
                    .filter_map(|e| e.ok())
                    .any(|s| s.path().extension().and_then(|e| e.to_str()) == Some("py"))
                {
                    return true;
                }
            }
        }
    }
    false
}

fn run_python_diag(root: &Path) -> Option<(String, bool, Vec<LspDiagnostic>)> {
    if !has_python_files(root) {
        return None;
    }
    if let Ok(out) = Command::new("ruff")
        .args(["check", "--output-format", "concise", "."])
        .current_dir(root)
        .output()
    {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        return Some(("ruff".to_string(), out.status.success(), parse_ruff_concise(&combined)));
    }
    if let Ok(out) = Command::new("pyright")
        .args(["--outputjson"])
        .current_dir(root)
        .output()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        return Some(("pyright".to_string(), out.status.success(), parse_pyright_json(&stdout)));
    }
    None
}

pub(crate) fn run_lsp_diagnostics_with_trusted(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
    trusted: &[String],
) -> Result<LspDiagnosticsReport, String> {
    // Subprocess trust gate (#198): `cargo check` (build.rs), `node tsc`,
    // `ruff`, and `pyright` can execute repo-controlled config/build code, so
    // require explicit allowlisting in `trusted-repos.json` just like `harness_verify`.
    let root = crate::harness::resolve_trusted_repo_with_list(repo_cwd, trusted)?;
    // Windows: fs::canonicalize returns verbatim paths (`\\?\C:\...`) which
    // break child tools that realpath their arguments (node/tsc dies with
    // EISDIR on 'C:' and produces no diagnostics). Strip the prefix so
    // subprocesses (cargo/node/ruff) receive ordinary absolute paths.
    let root = crate::harness::strip_windows_verbatim(&root);
    let mode = lang.unwrap_or_else(|| "all".to_string()).to_ascii_lowercase();
    let mut tools_run = Vec::new();
    let mut tools_skipped = Vec::new();
    let mut diagnostics = Vec::new();
    let mut all_ok = true;

    if mode == "all" || mode == "rust" || mode == "rs" {
        match run_cargo_diag(&root) {
            Some((ok, mut diags)) => {
                tools_run.push("rustc".to_string());
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("rustc".to_string()),
        }
    }
    if mode == "all" || mode == "ts" || mode == "typescript" {
        match run_tsc_diag(&root) {
            Some((ok, mut diags)) => {
                tools_run.push("tsc".to_string());
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("tsc".to_string()),
        }
    }
    if mode == "all" || mode == "py" || mode == "python" {
        match run_python_diag(&root) {
            Some((tool, ok, mut diags)) => {
                tools_run.push(tool);
                if !ok {
                    all_ok = false;
                }
                diagnostics.append(&mut diags);
            }
            None => tools_skipped.push("python".to_string()),
        }
    }

    let mut diagnostics = filter_diagnostics(
        diagnostics,
        file_filter.as_deref(),
        severity_filter.as_deref(),
    );
    diagnostics.truncate(MAX_DIAGNOSTICS);
    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics.iter().filter(|d| d.severity == "warning").count();

    Ok(LspDiagnosticsReport {
        ok: all_ok && error_count == 0,
        repo_cwd: root.to_string_lossy().to_string(),
        tools_run,
        tools_skipped,
        error_count,
        warning_count,
        diagnostics,
    })
}

/// Runs available local compiler checks (`rust`, `ts`, `python`, or `all`) ONLY
/// inside explicitly trusted repositories (`trusted-repos.json`), returning
/// normalized line-accurate diagnostics capped at 60 items.
#[tauri::command]
pub async fn harness_lsp_diagnostics(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
) -> Result<LspDiagnosticsReport, String> {
    crate::util::run_blocking(move || harness_lsp_diagnostics_blocking(repo_cwd, lang, file_filter, severity_filter)).await
}

pub fn harness_lsp_diagnostics_blocking(
    repo_cwd: Option<String>,
    lang: Option<String>,
    file_filter: Option<String>,
    severity_filter: Option<String>,
) -> Result<LspDiagnosticsReport, String> {
    let trusted = crate::harness::read_trusted_repos()?;
    run_lsp_diagnostics_with_trusted(repo_cwd, lang, file_filter, severity_filter, &trusted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cargo_short_and_tsc_diagnostics() {
        let cargo = "src/lib.rs:42:9: error[E0425]: cannot find value `foo`\n\
                     src/main.rs:7:1: warning: unused import\n";
        let cd = parse_cargo_short(cargo);
        assert_eq!(cd.len(), 2);
        assert_eq!(cd[0].file, "src/lib.rs");
        assert_eq!(cd[0].line, 42);
        assert_eq!(cd[0].column, 9);
        assert_eq!(cd[0].severity, "error");
        assert_eq!(cd[1].severity, "warning");

        let tsc = "src/screens/RelayChat.tsx(18,4): error TS2322: Type 'number' is not assignable to type 'string'.\n";
        let td = parse_tsc_output(tsc);
        assert_eq!(td.len(), 1);
        assert_eq!(td[0].file, "src/screens/RelayChat.tsx");
        assert_eq!(td[0].line, 18);
        assert_eq!(td[0].column, 4);
        assert_eq!(td[0].source, "tsc");
    }

    #[test]
    fn parses_ruff_pyright_and_filters_by_file_and_severity() {
        let ruff = "evals/check.py:12:5: F821 Undefined name `foo`\n\
                    evals/check.py:20:1: E501 Line too long\n";
        let rd = parse_ruff_concise(ruff);
        assert_eq!(rd.len(), 2);
        assert_eq!(rd[0].severity, "error");
        assert_eq!(rd[0].source, "ruff");
        assert_eq!(rd[1].severity, "warning");

        let pyright = r#"{"generalDiagnostics":[{"file":"scripts/bot.py","severity":"error","message":"Cannot assign int to str","range":{"start":{"line":4,"character":2}}}]}"#;
        let pd = parse_pyright_json(pyright);
        assert_eq!(pd.len(), 1);
        assert_eq!(pd[0].line, 5);
        assert_eq!(pd[0].column, 3);
        assert_eq!(pd[0].source, "pyright");

        let excerpt = parse_error_excerpt(ruff);
        assert_eq!(excerpt.len(), 2);
        let errors_only = filter_diagnostics(excerpt, Some("check.py"), Some("error"));
        assert_eq!(errors_only.len(), 1);
        assert_eq!(errors_only[0].line, 12);
    }

    #[test]
    fn lsp_diagnostics_rejects_untrusted_repo_before_spawning_toolchains() {
        let dir = std::env::temp_dir().join(format!(
            "kova-lsp-untrusted-{}-{}",
            std::process::id(),
            crate::util::now_epoch_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        let err = run_lsp_diagnostics_with_trusted(
            Some(dir.to_string_lossy().to_string()),
            Some("all".to_string()),
            None,
            None,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("repository is not trusted"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
