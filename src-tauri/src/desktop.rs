use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopToolStatus {
    pub id: String,
    pub installed: bool,
    pub path: Option<String>,
    /// True only when the tool is installed AND its read-only diagnostic
    /// reported a clean/healthy result. A successful process exit code alone
    /// is NOT sufficient (DeskDive can exit 0 with status "issues"), and an
    /// empty/unparseable payload is never considered healthy.
    pub doctor_ok: bool,
    /// Raw status string reported by the diagnostic (e.g. "ok", "issues"),
    /// when available.
    pub doctor_status: Option<String>,
    /// Failed diagnostic checks / actionable guidance surfaced to the UI.
    pub doctor_issues: Vec<String>,
    pub doctor_summary: Option<String>,
    /// Whether the diagnostic reports DeskDive's MCP tools as available.
    /// Defaults to false when the payload is empty/unparseable or explicitly
    /// reports no tools.
    pub mcp_available: bool,
    /// True only when installed + healthy + MCP tools available.
    pub usable: bool,
    pub install_hint: String,
}

fn find_in_path(bin: &str) -> Option<String> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{bin}.exe"));
            if exe.is_file() {
                return Some(exe.to_string_lossy().to_string());
            }
        }
    }
    None
}

fn install_hint_for(id: &str) -> String {
    if id == "deskdive" {
        if cfg!(windows) {
            "irm https://raw.githubusercontent.com/lymvista/DeskDive/main/scripts/install.ps1 | iex".to_string()
        } else {
            "curl -fsSL https://raw.githubusercontent.com/lymvista/DeskDive/main/scripts/install.sh | sh".to_string()
        }
    } else {
        "Install from https://github.com/walidboulanouar/freefall and add `freefall` to PATH".to_string()
    }
}

/// Parse a DeskDive `doctor --json` payload into (status, failed-check
/// messages). Accepts either an object with `status`/`checks`/`issues` or a
/// bare array of checks. Unknown shapes yield no issues and `None` status.
fn parse_deskdive_doctor(raw: &str) -> (Option<String>, Vec<String>, bool) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        // Empty payload can never be considered healthy/usable.
        return (None, vec!["empty doctor output".to_string()], false);
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return (None, vec!["invalid doctor output".to_string()], false);
    };
    let mut status = None;
    let mut issues = Vec::new();
    // MCP tool availability: default true when the diagnostic is healthy and
    // reports no tool information (older DeskDive builds). Explicit empty tool
    // lists or an explicit false flag mark tools unavailable.
    let mut mcp_available = true;

    let obj = val.as_object();
    if let Some(o) = obj {
        if let Some(s) = o.get("status").and_then(|v| v.as_str()) {
            status = Some(s.to_string());
        }
        // Collect failed checks from common field names.
        for key in ["checks", "diagnostics", "results"] {
            if let Some(arr) = o.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    let ok = item
                        .get("ok")
                        .or_else(|| item.get("passed"))
                        .or_else(|| item.get("success"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    if !ok {
                        let msg = item
                            .get("message")
                            .or_else(|| item.get("detail"))
                            .or_else(|| item.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("diagnostic check failed")
                            .to_string();
                        issues.push(msg);
                    }
                }
            }
        }
        // Top-level failed-issue lists.
        for key in ["issues", "errors", "failed"] {
            if let Some(arr) = o.get(key).and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        issues.push(s.to_string());
                    } else if let Some(msg) = item.get("message").and_then(|v| v.as_str()) {
                        issues.push(msg.to_string());
                    }
                }
            }
        }

        // MCP tool availability (best-effort, schema-tolerant).
        for key in ["tools", "mcp_tools", "capabilities", "mcp"] {
            if let Some(v) = o.get(key) {
                if let Some(b) = v.as_bool() {
                    if !b {
                        mcp_available = false;
                    }
                } else if let Some(arr) = v.as_array() {
                    mcp_available = !arr.is_empty();
                }
            }
        }
        for key in ["tools_available", "mcp_available", "toolsEnabled", "mcpEnabled"] {
            if let Some(b) = o.get(key).and_then(|v| v.as_bool()) {
                if !b {
                    mcp_available = false;
                }
            }
        }
        if let Some(msg) = o.get("message").and_then(|v| v.as_str()) {
            if status.as_deref() != Some("ok") && status.as_deref() != Some("healthy") {
                // Only surface a top-level message when the status is not clean.
                if !issues.iter().any(|i| i == msg) {
                    issues.push(msg.to_string());
                }
            }
        }
    } else if let Some(arr) = val.as_array() {
        for item in arr {
            let ok = item
                .get("ok")
                .or_else(|| item.get("passed"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if !ok {
                let msg = item
                    .get("message")
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("diagnostic check failed")
                    .to_string();
                issues.push(msg);
            }
        }
    }

    // Deduplicate while preserving order.
    let mut seen = std::collections::HashSet::new();
    issues.retain(|i| seen.insert(i.clone()));

    (status, issues, mcp_available)
}

/// Determines whether a DeskDive diagnostic is healthy. Exit 0 alone is not
/// enough: the JSON status must be "ok"/"healthy"/"ready" (or absent with no
/// failed checks) and there must be no failed checks.
fn deskdive_healthy(exit_ok: bool, status: Option<&str>, issues: &[String], mcp_available: bool) -> bool {
    if !exit_ok {
        return false;
    }
    if !issues.is_empty() {
        return false;
    }
    if !mcp_available {
        return false;
    }
    match status {
        None => true,
        Some(s) => matches!(s.to_ascii_lowercase().as_str(), "ok" | "healthy" | "ready" | "pass" | "passed"),
    }
}

/// Checks whether `deskdive` or `freefall` is installed on PATH and (for
/// `deskdive`) runs the read-only `deskdive doctor --json` diagnostic.
#[tauri::command]
pub fn desktop_control_status(id: String) -> Result<DesktopToolStatus, String> {
    let bin = match id.as_str() {
        "deskdive" => "deskdive",
        "freefall" => "freefall",
        _ => return Err("unknown desktop control tool".to_string()),
    };

    let found = find_in_path(bin);
    let mut doctor_ok = false;
    let mut doctor_status = None;
    let mut doctor_issues = Vec::new();
    let mut doctor_summary = None;
    let mut mcp_available = false;

    if id == "deskdive" {
        if let Some(ref exe) = found {
            match Command::new(exe).args(["doctor", "--json"]).output() {
                Ok(out) => {
                    let exit_ok = out.status.success();
                    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let fallback = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let text = if !raw.is_empty() { raw } else { fallback };
                    let (status, issues, mcp) = parse_deskdive_doctor(&text);
                    doctor_status = status;
                    doctor_issues = issues;
                    doctor_ok = deskdive_healthy(exit_ok, doctor_status.as_deref(), &doctor_issues, mcp);
                    mcp_available = mcp;
                    doctor_summary = Some(text.chars().take(400).collect());
                }
                Err(e) => {
                    doctor_summary = Some(format!("doctor failed: {e}"));
                    doctor_issues.push(format!("doctor failed: {e}"));
                }
            }
        }
    } else {
        // freefall has no structured doctor; treat presence as usable.
        doctor_ok = found.is_some();
        mcp_available = found.is_some();
    }

    let usable = found.is_some() && (id != "deskdive" || (doctor_ok && mcp_available));

    Ok(DesktopToolStatus {
        id: id.clone(),
        installed: found.is_some(),
        path: found,
        doctor_ok,
        doctor_status,
        doctor_issues,
        doctor_summary,
        mcp_available,
        usable,
        install_hint: install_hint_for(&id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn healthy_doctor_requires_ok_status_and_no_issues() {
        let (status, issues, mcp) = parse_deskdive_doctor(r#"{"status":"ok"}"#);
        assert_eq!(status.as_deref(), Some("ok"));
        assert!(issues.is_empty());
        assert!(mcp);
        assert!(deskdive_healthy(true, status.as_deref(), &issues, mcp));

        // Exit 0 but status "issues" with a failed check must NOT be ready.
        let (status, issues, mcp) = parse_deskdive_doctor(
            r#"{"status":"issues","checks":[{"name":"x11_frame","ok":false,"message":"black frame; try --session wayland"}]}"#,
        );
        assert_eq!(status.as_deref(), Some("issues"));
        assert_eq!(issues, vec!["black frame; try --session wayland".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));

        // Exit code nonzero fails regardless.
        assert!(!deskdive_healthy(false, Some("ok"), &[], true));
    }

    #[test]
    fn top_level_issues_are_surfaced() {
        let (status, issues, mcp) = parse_deskdive_doctor(
            r#"{"status":"issues","issues":["X11 image check reported a black frame"]}"#,
        );
        assert_eq!(issues, vec!["X11 image check reported a black frame".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));
    }

    #[test]
    fn empty_or_invalid_doctor_output_is_not_ready() {
        // Empty payload must never be Ready.
        let (status, issues, mcp) = parse_deskdive_doctor("");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!mcp);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));

        // Unparseable payload must never be Ready, even on exit 0.
        let (status, issues, mcp) = parse_deskdive_doctor("not json");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!mcp);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));
    }

    #[test]
    fn unavailable_mcp_tools_make_diagnostic_unhealthy() {
        // Explicit empty tool list -> not usable.
        let (status, issues, mcp) = parse_deskdive_doctor(
            r#"{"status":"ok","tools":[]}"#,
        );
        assert_eq!(status.as_deref(), Some("ok"));
        assert!(!mcp);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));

        // Explicit false flag -> not usable.
        let (status, issues, mcp) = parse_deskdive_doctor(
            r#"{"status":"ok","tools_available":false}"#,
        );
        assert!(!mcp);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues, mcp));

        // Non-empty tool list -> usable.
        let (status, issues, mcp) = parse_deskdive_doctor(
            r#"{"status":"ok","tools":["observe","click"]}"#,
        );
        assert!(mcp);
        assert!(deskdive_healthy(true, status.as_deref(), &issues, mcp));
    }
}
