use serde::{Deserialize, Serialize};
use std::process::Command;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopToolStatus {
    pub id: String,
    pub installed: bool,
    pub path: Option<String>,
    /// True only when the tool is installed AND its read-only diagnostic
    /// reported a recognized healthy status ("ok"/"healthy"/"ready"/"pass")
    /// with no failed checks. A successful process exit code alone is NOT
    /// sufficient (DeskDive can exit 0 with status "issues"), and an
    /// empty/unparseable payload is never considered healthy.
    pub doctor_ok: bool,
    /// Raw status string reported by the diagnostic (e.g. "ok", "issues"),
    /// when available.
    pub doctor_status: Option<String>,
    /// Failed diagnostic checks / actionable guidance surfaced to the UI.
    pub doctor_issues: Vec<String>,
    pub doctor_summary: Option<String>,
    pub failed_checks: Vec<String>,
    /// Whether DeskDive MCP tools are discovered among globally enabled MCP
    /// servers (`extensions::discover_enabled_mcp_tools`). This is global
    /// discovery state, NOT proof that the selected run mounted those tools.
    pub mcp_discovered: bool,
    /// True only when installed + healthy diagnostic + MCP tools actually
    /// available in the active run.
    pub usable: bool,
    pub install_hint: String,
}

#[derive(Deserialize)]
struct DoctorCheck {
    name: String,
    ok: bool,
}

#[derive(Deserialize)]
struct DoctorReport {
    status: String,
    #[serde(default)]
    checks: Vec<DoctorCheck>,
}

/// Parses the JSON emitted by `deskdive doctor --json`. Returns `None` when the
/// payload is not the documented report (the caller then falls back to the exit
/// code so a non-JSON doctor never silently claims "healthy").
fn parse_doctor_report(raw: &str) -> Option<DoctorReport> {
    serde_json::from_str(raw).ok()
}

/// Evaluates a parsed report into the badge data: health flag, raw status, and
/// the names of failed checks. Health requires `status: ok` AND no failed checks.
fn evaluate_doctor_report(report: &DoctorReport) -> (bool, String, Vec<String>) {
    let failed_checks: Vec<String> = report.checks.iter().filter(|c| !c.ok).map(|c| c.name.clone()).collect();
    let ok = report.status == "ok" && failed_checks.is_empty();
    (ok, report.status.clone(), failed_checks)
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

/// Default per-user install location for DeskDive (not always on PATH).
fn default_deskdive_path() -> Option<String> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    let candidate = std::path::Path::new(&local)
        .join("DeskDive")
        .join("bin")
        .join(if cfg!(windows) { "deskdive.exe" } else { "deskdive" });
    candidate.is_file().then(|| candidate.to_string_lossy().to_string())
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
/// bare array of checks. Unknown/empty/unparseable shapes yield no status
/// and a single issue so they can never be marked healthy.
fn parse_deskdive_doctor(raw: &str) -> (Option<String>, Vec<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, vec!["empty doctor output".to_string()]);
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return (None, vec!["invalid doctor output".to_string()]);
    };
    let mut status = None;
    let mut issues = Vec::new();

    let obj = val.as_object();
    if let Some(o) = obj {
        if let Some(s) = o.get("status").and_then(|v| v.as_str()) {
            status = Some(s.to_string());
        }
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
        if let Some(msg) = o.get("message").and_then(|v| v.as_str()) {
            if status.as_deref() != Some("ok")
                && status.as_deref() != Some("healthy")
                && !issues.iter().any(|i| i == msg)
            {
                issues.push(msg.to_string());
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

    let mut seen = std::collections::HashSet::new();
    issues.retain(|i| seen.insert(i.clone()));

    (status, issues)
}

/// Require the DeskDive server's complete control and stop interface.
pub(crate) fn deskdive_mcp_discovered(mounted: &[crate::extensions::MountedMcpTool]) -> bool {
    ["desktop_observe", "desktop_act", "overlay_annotate", "session_status", "session_resume", "session_stop"]
        .iter()
        .all(|name| mounted.iter().any(|tool| tool.server_id.eq_ignore_ascii_case("deskdive") && tool.tool_name == *name))
}

/// Determines whether a DeskDive diagnostic is healthy. A recognized healthy
/// status is REQUIRED (no implicit pass on missing status), and there must be
/// no failed checks.
fn deskdive_healthy(exit_ok: bool, status: Option<&str>, issues: &[String]) -> bool {
    if !exit_ok {
        return false;
    }
    if !issues.is_empty() {
        return false;
    }
    match status {
        Some(s) => matches!(s.to_ascii_lowercase().as_str(), "ok" | "healthy" | "ready" | "pass" | "passed"),
        None => false,
    }
}

/// Checks whether `deskdive` or `freefall` is installed on PATH and (for
/// `deskdive`) runs the read-only `deskdive doctor --json` diagnostic.
#[tauri::command]
pub async fn desktop_control_status(id: String) -> Result<DesktopToolStatus, String> {
    crate::util::run_blocking(move || desktop_control_status_blocking(id)).await
}

fn desktop_control_status_blocking(id: String) -> Result<DesktopToolStatus, String> {
    let bin = match id.as_str() {
        "deskdive" => "deskdive",
        "freefall" => "freefall",
        _ => return Err("unknown desktop control tool".to_string()),
    };

    let found = find_in_path(bin).or_else(|| {
        // DeskDive ships a per-user install that is not always on PATH.
        if bin == "deskdive" {
            default_deskdive_path()
        } else {
            None
        }
    });
    let mut doctor_ok = false;
    let mut doctor_status = None;
    let mut doctor_issues = Vec::new();
    let mut doctor_summary = None;
    let mut failed_checks: Vec<String> = Vec::new();

    if id == "deskdive" {
        if let Some(ref exe) = found {
            match Command::new(exe).args(["doctor", "--json"]).output() {
                Ok(out) => {
                    let exit_ok = out.status.success();
                    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let fallback = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let text = if !raw.is_empty() { raw } else { fallback };
                    let (status, issues) = parse_deskdive_doctor(&text);
                    doctor_status = status;
                    doctor_issues = issues;
                    doctor_ok = deskdive_healthy(exit_ok, doctor_status.as_deref(), &doctor_issues);
                    doctor_summary = Some(text.chars().take(400).collect());

                    match parse_doctor_report(&text) {
                        Some(report) => {
                            let (ok, status, failed) = evaluate_doctor_report(&report);
                            doctor_ok = ok;
                            doctor_status = Some(status);
                            failed_checks = failed;
                            for check in &failed_checks {
                                if !doctor_issues.iter().any(|issue| issue == check) {
                                    doctor_issues.push(check.clone());
                                }
                            }
                        }
                        None => {
                            // Never infer health from an exit code when JSON cannot be parsed.
                            doctor_ok = false;
                            if doctor_status.is_none() {
                                doctor_status = Some("unknown".to_string());
                            }
                        }
                    }
                }
                Err(e) => {
                    doctor_summary = Some(format!("doctor failed: {e}"));
                    doctor_issues.push(format!("doctor failed: {e}"));
                    doctor_status = Some("unknown".to_string());
                }
            }
        }
    } else {
        // freefall has no structured doctor; treat presence as usable.
        doctor_ok = found.is_some();
    }

    // MCP tool availability is determined from globally enabled MCP server
    // discovery (extensions::discover_enabled_mcp_tools), NOT from the
    // doctor's self-report. This is global discovery state and does not prove
    // the selected KOVA run mounted those tools.
    let mcp_discovered = if id == "deskdive" && found.is_some() {
        let mounted = crate::extensions::discover_enabled_mcp_tools(1000);
        deskdive_mcp_discovered(&mounted)
    } else {
        found.is_some()
    };

    let usable = found.is_some() && (id != "deskdive" || (doctor_ok && mcp_discovered));

    Ok(DesktopToolStatus {
        id: id.clone(),
        installed: found.is_some(),
        path: found,
        doctor_ok,
        doctor_status,
        doctor_issues,
        doctor_summary,
        failed_checks,
        mcp_discovered,
        usable,
        install_hint: install_hint_for(&id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEALTHY: &str = r#"{"checks":[{"detail":"active","fix":null,"name":"Physical input monitoring","ok":true},{"detail":"available","fix":null,"name":"Input injection","ok":true}],"next_steps":["deskdive run --text-only"],"status":"ok"}"#;

    const WITH_FAILURES: &str = r#"{"checks":[{"detail":"active","fix":null,"name":"Physical input monitoring","ok":true},{"detail":"missing","fix":"re-enable injection","name":"Input injection","ok":false}],"next_steps":["deskdive ..."],"status":"issues"}"#;

    #[test]
    fn parses_healthy_report() {
        let report = parse_doctor_report(HEALTHY).expect("valid JSON");
        assert_eq!(report.status, "ok");
        assert!(report.checks.iter().all(|c| c.ok));
    }

    #[test]
    fn extracts_failed_checks() {
        let report = parse_doctor_report(WITH_FAILURES).expect("valid JSON");
        assert_eq!(report.status, "issues");
        let failed: Vec<&str> = report.checks.iter().filter(|c| !c.ok).map(|c| c.name.as_str()).collect();
        assert_eq!(failed, vec!["Input injection"]);
    }

    #[test]
    fn rejects_non_json_payload() {
        assert!(parse_doctor_report("not json at all").is_none());
        assert!(parse_doctor_report("").is_none());
    }

    #[test]
    fn missing_checks_field_defaults_to_empty() {
        let report = parse_doctor_report(r#"{"status":"ok"}"#).expect("valid JSON");
        assert!(report.checks.is_empty());
    }

    #[test]
    fn evaluates_healthy_report_as_ok() {
        let report = parse_doctor_report(HEALTHY).expect("valid JSON");
        let (ok, status, failed) = evaluate_doctor_report(&report);
        assert!(ok);
        assert_eq!(status, "ok");
        assert!(failed.is_empty());
    }

    #[test]
    fn evaluates_issues_report_with_failed_checks() {
        let report = parse_doctor_report(WITH_FAILURES).expect("valid JSON");
        let (ok, status, failed) = evaluate_doctor_report(&report);
        assert!(!ok, "issues report must not claim healthy");
        assert_eq!(status, "issues");
        assert_eq!(failed, vec!["Input injection"]);
    }

    #[test]
    fn status_ok_with_failed_check_is_not_healthy() {
        // Edge case: status says ok but a check failed — trust the checks.
        let report = parse_doctor_report(
            r#"{"status":"ok","checks":[{"name":"Input injection","ok":false}]}"#,
        )
        .expect("valid JSON");
        let (ok, _, failed) = evaluate_doctor_report(&report);
        assert!(!ok);
        assert_eq!(failed, vec!["Input injection"]);
    }

    #[test]
    fn discovery_requires_desktop_and_safety_tools_from_deskdive() {
        let tools = |server: &str| {
            ["desktop_observe", "desktop_act", "overlay_annotate", "session_status", "session_resume", "session_stop"]
                .iter()
                .map(|name| crate::extensions::MountedMcpTool {
                    fn_name: name.to_string(),
                    server_id: server.to_string(),
                    tool_name: name.to_string(),
                    description: String::new(),
                })
                .collect::<Vec<_>>()
        };
        assert!(!deskdive_mcp_discovered(&[]));
        assert!(!deskdive_mcp_discovered(&tools("freefall")));
        assert!(!deskdive_mcp_discovered(&tools("not-deskdive")));
        let mut partial = tools("deskdive");
        partial.pop();
        assert!(!deskdive_mcp_discovered(&partial));
        assert!(deskdive_mcp_discovered(&tools("deskdive")));
    }

    #[test]
    fn healthy_doctor_requires_recognized_status_and_no_issues() {
        let (status, issues) = parse_deskdive_doctor(r#"{"status":"ok"}"#);
        assert_eq!(status.as_deref(), Some("ok"));
        assert!(issues.is_empty());
        assert!(deskdive_healthy(true, status.as_deref(), &issues));

        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"issues","checks":[{"name":"x11_frame","ok":false,"message":"black frame; try --session wayland"}]}"#,
        );
        assert_eq!(status.as_deref(), Some("issues"));
        assert_eq!(issues, vec!["black frame; try --session wayland".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        let (status, issues) = parse_deskdive_doctor(r#"{}"#);
        assert!(status.is_none());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        assert!(!deskdive_healthy(false, Some("ok"), &[]));
    }

    #[test]
    fn top_level_issues_are_surfaced() {
        let (status, issues) = parse_deskdive_doctor(
            r#"{"status":"issues","issues":["X11 image check reported a black frame"]}"#,
        );
        assert_eq!(issues, vec!["X11 image check reported a black frame".to_string()]);
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

    #[test]
    fn empty_or_invalid_doctor_output_is_not_ready() {
        let (status, issues) = parse_deskdive_doctor("");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));

        let (status, issues) = parse_deskdive_doctor("not json");
        assert!(status.is_none());
        assert!(!issues.is_empty());
        assert!(!deskdive_healthy(true, status.as_deref(), &issues));
    }

}
