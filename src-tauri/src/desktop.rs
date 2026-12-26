use serde::{Deserialize, Serialize};
use std::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopToolStatus {
    pub id: String,
    pub installed: bool,
    pub path: Option<String>,
    pub doctor_ok: bool,
    pub doctor_summary: Option<String>,
    pub doctor_status: String,
    pub failed_checks: Vec<String>,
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

/// Checks whether `deskdive` or `freefall` is installed on PATH and (for
/// `deskdive`) runs the read-only `deskdive doctor --json` diagnostic.
#[tauri::command]
pub fn desktop_control_status(id: String) -> Result<DesktopToolStatus, String> {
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
    let mut doctor_status = String::from("not-run");
    let mut failed_checks: Vec<String> = Vec::new();
    let mut doctor_summary = None;

    if id == "deskdive" {
        if let Some(ref exe) = found {
            match Command::new(exe).args(["doctor", "--json"]).output() {
                Ok(out) => {
                    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let fallback = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let text = if !raw.is_empty() { raw } else { fallback };
                    doctor_summary = Some(text.chars().take(400).collect());

                    match parse_doctor_report(&text) {
                        Some(report) => {
                            let (ok, status, failed) = evaluate_doctor_report(&report);
                            doctor_ok = ok;
                            doctor_status = status;
                            failed_checks = failed;
                        }
                        None => {
                            // Unparseable payload: fall back to the exit code so we
                            // never claim "ok" without a parsed report.
                            doctor_ok = out.status.success();
                            doctor_status = if doctor_ok { "ok".to_string() } else { "unknown".to_string() };
                        }
                    }
                }
                Err(e) => {
                    doctor_summary = Some(format!("doctor failed: {e}"));
                    doctor_status = "unknown".to_string();
                }
            }
        }
    }

    Ok(DesktopToolStatus {
        id: id.clone(),
        installed: found.is_some(),
        path: found,
        doctor_ok,
        doctor_summary,
        doctor_status,
        failed_checks,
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
}
