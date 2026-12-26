use crate::util::{
    hive_root, json_shape_name, no_window, now_epoch_ms, read_json_capped, require_json_object,
    required_json_field, strip_ansi, write_json_atomic,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const MAX_CHECK_BYTES: u64 = 256 * 1024;
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_HARNESS_JSON_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Default)]
pub struct HarnessLock(pub(crate) Mutex<()>);

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn resolve_repo_dir(repo_cwd: Option<String>) -> Result<PathBuf, String> {
    if let Some(ref raw) = repo_cwd {
        let p = PathBuf::from(raw.trim());
        if p.is_dir() {
            return Ok(p);
        }
    }
    std::env::current_dir().map_err(|e| format!("cwd error: {e}"))
}

fn read_json_value(path: &Path, fallback: Value) -> Result<Value, String> {
    read_json_capped(path, MAX_HARNESS_JSON_BYTES, fallback)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StructuredError {
    pub file: String,
    pub line: Option<u32>,
    pub message: String,
}

fn parse_compiler_errors(raw: &str) -> Vec<StructuredError> {
    let clean = strip_ansi(raw);
    let mut out = Vec::new();
    for line in clean.lines() {
        let t = line.trim();
        // TypeScript: path/file.ts(12,4): error TS2339: ...
        if let Some(idx) = t.find("): error TS") {
            let left = &t[..idx];
            if let Some(p) = left.rfind('(') {
                let file = left[..p].to_string();
                let ln = left[p + 1..].split(',').next().and_then(|s| s.parse().ok());
                out.push(StructuredError {
                    file,
                    line: ln,
                    message: t[idx + 3..].trim().to_string(),
                });
                continue;
            }
        }
        // Rust: --> src/foo.rs:12:5
        if let Some(rest) = t.strip_prefix("--> ") {
            let mut parts = rest.split(':');
            let file = parts.next().unwrap_or("").to_string();
            let ln = parts.next().and_then(|s| s.parse().ok());
            if !file.is_empty() {
                out.push(StructuredError {
                    file,
                    line: ln,
                    message: "compiler diagnostic".to_string(),
                });
                continue;
            }
        }
        // TypeScript colon format: src/foo.ts:12:4 - error TS...
        if t.contains(" - error TS") {
            let mut parts = t.splitn(2, " - ");
            let loc = parts.next().unwrap_or("");
            let msg = parts.next().unwrap_or(t).to_string();
            let mut lp = loc.split(':');
            let file = lp.next().unwrap_or(loc).to_string();
            let ln = lp.next().and_then(|s| s.parse().ok());
            out.push(StructuredError {
                file,
                line: ln,
                message: msg,
            });
        }
        if out.len() >= 25 {
            break;
        }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GateCheckResult {
    pub name: String,
    pub ok: bool,
    pub duration_ms: u64,
    pub summary: String,
    pub errors: Vec<StructuredError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyReport {
    pub ok: bool,
    pub cwd: String,
    pub checks: Vec<GateCheckResult>,
}

fn trusted_repos_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "Unable to locate config dir".to_string())?;
    Ok(base.join("kova-agent").join("trusted-repos.json"))
}

pub(crate) fn read_trusted_repos() -> Result<Vec<String>, String> {
    let path = trusted_repos_path()?;
    let val = read_json_value(&path, json!({ "repos": [] }))?;
    let arr = required_json_field(&val, &path, "repos")?;
    serde_json::from_value(arr).map_err(|e| format!("corrupt trusted-repos.json: {e}"))
}

#[tauri::command]
pub fn harness_current_dir() -> Result<String, String> {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| format!("failed reading current directory: {e}"))
}

fn parse_folder_picker_output(raw: &str) -> Option<String> {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    if line.contains('\0') {
        return None;
    }
    Some(line.to_string())
}

fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("URL must be 1-2048 characters".to_string());
    }
    if trimmed
        .bytes()
        .any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err("URL cannot contain whitespace or control characters".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("Only http:// and https:// URLs can be opened externally".to_string());
    }
    Ok(trimmed.to_string())
}

/// Opens the native OS folder chooser dialog and returns the canonicalized
/// selected directory (or `None` when the user cancels).
#[tauri::command]
pub async fn harness_pick_folder(initial: Option<String>) -> Result<Option<String>, String> {
    crate::util::run_blocking(move || harness_pick_folder_blocking(initial)).await
}

fn harness_pick_folder_blocking(initial: Option<String>) -> Result<Option<String>, String> {
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    let start_dir = initial
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir)
        .or_else(|| std::env::current_dir().ok());

    #[cfg(target_os = "linux")]
    let raw_out: Option<String> = {
        let mut zenity = Command::new("zenity");
        zenity.args(["--file-selection", "--directory", "--title=Select project folder"]);
        if let Some(ref d) = start_dir {
            let mut s = d.to_string_lossy().to_string();
            if !s.ends_with('/') {
                s.push('/');
            }
            zenity.arg(format!("--filename={s}"));
        }
        match zenity.output() {
            Ok(out) => {
                if out.status.success() {
                    Some(String::from_utf8_lossy(&out.stdout).to_string())
                } else if out.status.code() == Some(1) {
                    None
                } else {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        "Folder picker exited with an error".to_string()
                    } else {
                        stderr
                    });
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut kdialog = Command::new("kdialog");
                kdialog.arg("--getexistingdirectory");
                kdialog.arg(start_dir.as_deref().unwrap_or_else(|| Path::new(".")));
                kdialog.args(["--title", "Select project folder"]);
                match kdialog.output() {
                    Ok(out) => {
                        if out.status.success() {
                            Some(String::from_utf8_lossy(&out.stdout).to_string())
                        } else if out.status.code() == Some(1) {
                            None
                        } else {
                            return Err("kdialog folder picker exited with an error".to_string());
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        return Err("No system folder picker found (install zenity or kdialog)".to_string());
                    }
                    Err(err) => return Err(format!("Failed launching kdialog: {err}")),
                }
            }
            Err(e) => return Err(format!("Failed launching zenity: {e}")),
        }
    };

    #[cfg(target_os = "macos")]
    let raw_out: Option<String> = {
        let out = Command::new("osascript")
            .args([
                "-e",
                "try",
                "-e",
                "POSIX path of (choose folder with prompt \"Select project folder\")",
                "-e",
                "on error number -128",
                "-e",
                "return \"\"",
                "-e",
                "end try",
            ])
            .output()
            .map_err(|e| format!("Failed launching macOS folder picker: {e}"))?;
        if !out.status.success() {
            return Err("macOS folder picker failed".to_string());
        }
        Some(String::from_utf8_lossy(&out.stdout).to_string())
    };

    #[cfg(target_os = "windows")]
    let raw_out: Option<String> = {
        let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Select project folder'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }";
        let out = Command::new("powershell")
            .args(["-NoProfile", "-STA", "-Command", script])
            .output()
            .map_err(|e| format!("Failed launching Windows folder picker: {e}"))?;
        if !out.status.success() {
            return Err("Windows folder picker failed".to_string());
        }
        Some(String::from_utf8_lossy(&out.stdout).to_string())
    };

    let Some(text) = raw_out else {
        return Ok(None);
    };
    let Some(selected) = parse_folder_picker_output(&text) else {
        return Ok(None);
    };
    let canonical = fs::canonicalize(&selected)
        .map_err(|e| format!("Invalid selected folder: {e}"))?;
    if !canonical.is_dir() {
        return Err("Selected path is not a directory".to_string());
    }
    Ok(Some(canonical.to_string_lossy().to_string()))
}

/// Safely opens an `http://` or `https://` URL in the user's default browser.
#[tauri::command]
pub fn shell_open_url(url: String) -> Result<(), String> {
    let clean = validate_external_url(&url)?;
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(&clean);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg(&clean);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &clean]);
        c
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed opening URL in system browser: {e}"))
}

#[tauri::command]
pub fn harness_trusted_repos_list(lock: State<'_, HarnessLock>) -> Result<Vec<String>, String> {
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    read_trusted_repos()
}

#[tauri::command]
pub fn harness_trusted_repo_add(
    lock: State<'_, HarnessLock>,
    path: String,
) -> Result<Vec<String>, String> {
    let canonical = fs::canonicalize(path.trim())
        .map_err(|e| format!("invalid repository path: {e}"))?;
    if !canonical.is_dir() {
        return Err("trusted repo path must be a directory".to_string());
    }
    let norm = canonical.to_string_lossy().to_string();
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let mut repos = read_trusted_repos()?;
    if !repos.contains(&norm) {
        if repos.len() >= 64 {
            return Err("trusted repo limit reached".to_string());
        }
        repos.push(norm);
        write_json_atomic(&trusted_repos_path()?, &json!({ "repos": repos }), MAX_HARNESS_JSON_BYTES)?;
    }
    Ok(repos)
}

#[tauri::command]
pub fn harness_trusted_repo_remove(
    lock: State<'_, HarnessLock>,
    path: String,
) -> Result<Vec<String>, String> {
    let target = fs::canonicalize(path.trim())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.trim().to_string());
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let mut repos = read_trusted_repos()?;
    repos.retain(|r| r != &target);
    write_json_atomic(&trusted_repos_path()?, &json!({ "repos": repos }), MAX_HARNESS_JSON_BYTES)?;
    Ok(repos)
}

fn read_stream_capped<R: Read>(mut reader: R) -> String {
    let mut buf = Vec::new();
    let _ = reader.by_ref().take(MAX_CHECK_BYTES).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).to_string()
}

fn run_check(name: &str, prog: &str, args: &[&str], cwd: &Path) -> GateCheckResult {
    let start = Instant::now();
    let mut child = match no_window(Command::new(prog))
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return GateCheckResult {
                name: name.to_string(),
                ok: false,
                duration_ms: start.elapsed().as_millis() as u64,
                summary: format!("command failed: {e}"),
                errors: Vec::new(),
            };
        }
    };

    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || read_stream_capped(out))
    });
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || read_stream_capped(err))
    });

    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if start.elapsed() >= CHECK_TIMEOUT {
                    timed_out = true;
                    let _ = child.kill();
                    break child.wait().ok();
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break None,
        }
    };

    let stdout = stdout_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let stderr = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let combined = format!("{stdout}\n{stderr}");
    let ok = !timed_out && status.is_some_and(|s| s.success());
    let errors = parse_compiler_errors(&combined);
    let clean = strip_ansi(&combined);
    let summary = if timed_out {
        format!("timed out after {}s", CHECK_TIMEOUT.as_secs())
    } else if ok {
        "passed".to_string()
    } else {
        clean
            .lines()
            .filter(|l| !l.trim().is_empty())
            .take(6)
            .collect::<Vec<_>>()
            .join("\n")
    };

    GateCheckResult {
        name: name.to_string(),
        ok,
        duration_ms: start.elapsed().as_millis() as u64,
        summary,
        errors,
    }
}

/// Hard Verification Gate: runs safe fixed checks ONLY inside explicitly trusted
/// repositories (`trusted-repos.json`) with a 60s timeout and 256 KB stream caps.
#[tauri::command]
pub async fn harness_verify(app: tauri::AppHandle, repo_cwd: Option<String>) -> Result<VerifyReport, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || harness_verify_blocking(app.state::<HarnessLock>(), repo_cwd)).await
}

pub fn harness_verify_blocking(
    lock: State<'_, HarnessLock>,
    repo_cwd: Option<String>,
) -> Result<VerifyReport, String> {
    let raw = repo_cwd
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "repo_cwd is required".to_string())?;
    let dir = fs::canonicalize(&raw).map_err(|e| format!("invalid repo_cwd: {e}"))?;
    if !dir.is_dir() {
        return Err("repo_cwd is not a directory".to_string());
    }
    let dir_str = dir.to_string_lossy().to_string();
    {
        let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
        let trusted = read_trusted_repos()?;
        if !trusted.iter().any(|r| r == &dir_str) {
            return Err(
                "repository is not trusted; add it via harness_trusted_repo_add first".to_string(),
            );
        }
    }

    let mut checks = Vec::new();
    if dir.join("tsconfig.web.json").exists() {
        checks.push(run_check(
            "typecheck:web",
            if cfg!(windows) { "npm.cmd" } else { "npm" },
            &["run", "typecheck:web"],
            &dir,
        ));
    }
    if dir.join("src-tauri").join("Cargo.toml").exists() {
        checks.push(run_check(
            "cargo check",
            "cargo",
            &["check", "--manifest-path", "src-tauri/Cargo.toml"],
            &dir,
        ));
    }
    let ok = !checks.is_empty() && checks.iter().all(|c| c.ok);
    crate::events::publish(
        "verify_finished",
        "harness",
        json!({ "cwd": dir_str, "ok": ok, "checkCount": checks.len() }),
    );
    Ok(VerifyReport {
        ok,
        cwd: dir_str,
        checks,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub task_id: String,
    pub path: String,
    pub branch: String,
}

pub(crate) fn resolve_trusted_repo_with_list(
    repo_cwd: Option<String>,
    trusted: &[String],
) -> Result<PathBuf, String> {
    let raw = repo_cwd
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "repo_cwd is required".to_string())?;
    let dir = fs::canonicalize(&raw).map_err(|e| format!("invalid repo_cwd: {e}"))?;
    if !dir.is_dir() {
        return Err("repo_cwd is not a directory".to_string());
    }
    let dir_str = dir.to_string_lossy().to_string();
    if !trusted.iter().any(|r| r == &dir_str) {
        return Err(
            "repository is not trusted; add it via harness_trusted_repo_add first".to_string(),
        );
    }
    Ok(dir)
}

fn ensure_worktree_root_contained(repo_dir: &Path, create: bool) -> Result<PathBuf, String> {
    let wt_root = repo_dir.join(".ox-worktrees");
    if wt_root.exists() || fs::symlink_metadata(&wt_root).is_ok() {
        let meta = fs::symlink_metadata(&wt_root).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err(".ox-worktrees must not be a symlink".to_string());
        }
        if !meta.is_dir() {
            return Err(".ox-worktrees is not a directory".to_string());
        }
    } else if create {
        fs::create_dir_all(&wt_root).map_err(|e| format!("mkdir failed: {e}"))?;
    } else {
        return Ok(wt_root);
    }
    let canon_root = fs::canonicalize(&wt_root).map_err(|e| format!("invalid .ox-worktrees: {e}"))?;
    if !canon_root.starts_with(repo_dir) {
        return Err(".ox-worktrees escapes repository root".to_string());
    }
    Ok(canon_root)
}

pub(crate) fn strip_windows_verbatim(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    let stripped = if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        return path.to_path_buf();
    };
    PathBuf::from(stripped)
}

fn create_worktree_in_trusted_repo(
    task_id: String,
    repo_cwd: Option<String>,
    trusted: &[String],
) -> Result<WorktreeInfo, String> {
    if !valid_id(&task_id) {
        return Err("invalid task id (use letters, digits, -, _)".to_string());
    }
    let dir = resolve_trusted_repo_with_list(repo_cwd, trusted)?;
    let wt_root = ensure_worktree_root_contained(&dir, true)?;
    let target = wt_root.join(&task_id);
    if target.exists() || fs::symlink_metadata(&target).is_ok() {
        return Err(format!("worktree already exists: {task_id}"));
    }
    // Windows: fs::canonicalize returns verbatim `\\?\C:\...` paths which break
    // `git worktree add` (fails with Invalid argument on `//?/C:/...`).
    let git_dir = strip_windows_verbatim(&dir);
    let git_target = strip_windows_verbatim(&target);
    let branch = format!("ox/{task_id}");
    let out = no_window(Command::new("git"))
        .args([
            "worktree",
            "add",
            "-b",
            &branch,
            "--",
            git_target.to_str().ok_or("non-utf8 path")?,
        ])
        .current_dir(&git_dir)
        .output()
        .map_err(|e| format!("git worktree failed: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(WorktreeInfo {
        task_id,
        path: git_target.to_string_lossy().to_string(),
        branch,
    })
}

fn remove_worktree_in_trusted_repo(
    task_id: String,
    repo_cwd: Option<String>,
    force: bool,
    trusted: &[String],
) -> Result<bool, String> {
    if !valid_id(&task_id) {
        return Err("invalid task id".to_string());
    }
    let dir = resolve_trusted_repo_with_list(repo_cwd, trusted)?;
    let wt_root = ensure_worktree_root_contained(&dir, false)?;
    if !wt_root.exists() {
        return Ok(false);
    }
    let target = wt_root.join(&task_id);
    let meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("unable to inspect worktree: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("refusing to remove symlink worktree".to_string());
    }
    let canon_target = fs::canonicalize(&target).map_err(|e| format!("invalid worktree path: {e}"))?;
    if !canon_target.starts_with(&wt_root) {
        return Err("worktree path escapes .ox-worktrees".to_string());
    }
    let git_dir = strip_windows_verbatim(&dir);
    let git_target = strip_windows_verbatim(&canon_target);
    if !force {
        let status = no_window(Command::new("git"))
            .args(["status", "--porcelain", "--untracked-files=all", "--ignored"])
            .current_dir(&git_target)
            .output()
            .map_err(|e| format!("git status failed: {e}"))?;
        if !status.status.success() {
            return Err(format!(
                "unable to inspect worktree cleanliness: {}",
                String::from_utf8_lossy(&status.stderr).trim()
            ));
        }
        if !status.stdout.is_empty() {
            return Err(format!(
                "worktree '{task_id}' has uncommitted changes or ignored files; pass force: true to discard them"
            ));
        }
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push("--");
    args.push(git_target.to_str().ok_or("non-utf8 path")?);
    let out = no_window(Command::new("git"))
        .args(args)
        .current_dir(&git_dir)
        .output()
        .map_err(|e| format!("git worktree remove failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !force && stderr.to_ascii_lowercase().contains("modified or untracked") {
            return Err(format!(
                "worktree '{task_id}' has uncommitted changes or ignored files; pass force: true to discard them"
            ));
        }
        return Err(stderr);
    }
    Ok(true)
}

#[tauri::command]
pub fn harness_worktree_list(repo_cwd: Option<String>) -> Result<Vec<WorktreeInfo>, String> {
    let dir = resolve_repo_dir(repo_cwd)?;
    let wt_dir = dir.join(".ox-worktrees");
    if !wt_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&wt_dir).map_err(|e| format!("read_dir failed: {e}"))? {
        let entry = entry.map_err(|e| format!("dir entry failed: {e}"))?;
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_symlink() && meta.is_dir() {
            let task_id = entry.file_name().to_string_lossy().to_string();
            out.push(WorktreeInfo {
                branch: format!("ox/{task_id}"),
                task_id,
                path: entry.path().to_string_lossy().to_string(),
            });
        }
    }
    out.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    Ok(out)
}

#[tauri::command]
pub async fn harness_worktree_create(
    task_id: String,
    repo_cwd: Option<String>,
) -> Result<WorktreeInfo, String> {
    crate::util::run_blocking(move || harness_worktree_create_blocking(task_id, repo_cwd)).await
}

pub fn harness_worktree_create_blocking(
    task_id: String,
    repo_cwd: Option<String>,
) -> Result<WorktreeInfo, String> {
    let trusted = read_trusted_repos()?;
    create_worktree_in_trusted_repo(task_id, repo_cwd, &trusted)
}

#[tauri::command]
pub async fn harness_worktree_remove(
    task_id: String,
    repo_cwd: Option<String>,
    force: Option<bool>,
) -> Result<bool, String> {
    crate::util::run_blocking(move || harness_worktree_remove_blocking(task_id, repo_cwd, force)).await
}

pub fn harness_worktree_remove_blocking(
    task_id: String,
    repo_cwd: Option<String>,
    force: Option<bool>,
) -> Result<bool, String> {
    let trusted = read_trusted_repos()?;
    remove_worktree_in_trusted_repo(task_id, repo_cwd, force.unwrap_or(false), &trusted)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopCheckResult {
    pub thrashing: bool,
    pub pattern: Option<String>,
    pub advice: String,
}

/// Detects 3x repeated actions or alternating A/B/A/B thrashing loops.
#[tauri::command]
pub fn harness_check_loop(history: Vec<String>) -> LoopCheckResult {
    let n = history.len();
    if n >= 3 && history[n - 1] == history[n - 2] && history[n - 2] == history[n - 3] {
        return LoopCheckResult {
            thrashing: true,
            pattern: Some(format!("repeat×3: {}", history[n - 1])),
            advice: "Agent is repeating the same action. Interrupt, trim logs, and give a fresh hint or stronger model.".to_string(),
        };
    }
    if n >= 4
        && history[n - 1] == history[n - 3]
        && history[n - 2] == history[n - 4]
        && history[n - 1] != history[n - 2]
    {
        return LoopCheckResult {
            thrashing: true,
            pattern: Some(format!("oscillating: {} ⇄ {}", history[n - 2], history[n - 1])),
            advice: "Agent is oscillating between two steps. Escalate to Blind Reviewer mode or reset worktree.".to_string(),
        };
    }
    LoopCheckResult {
        thrashing: false,
        pattern: None,
        advice: "No loop detected.".to_string(),
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileLease {
    pub task_id: String,
    pub agent_id: String,
    pub patterns: Vec<String>,
    pub claimed_at: u64,
}

fn read_file_leases() -> Result<Vec<FileLease>, String> {
    let path = hive_root()?.join("leases.json");
    let val = read_json_value(&path, json!({ "leases": [] }))?;
    let arr = required_json_field(&val, &path, "leases")?;
    serde_json::from_value(arr).map_err(|e| format!("corrupt leases.json: {e}"))
}

#[tauri::command]
pub fn harness_lease_list(lock: State<'_, HarnessLock>) -> Result<Vec<FileLease>, String> {
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    read_file_leases()
}

fn normalize_pattern(p: &str) -> String {
    let mut s = p.trim().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s.trim_end_matches('/').to_string()
}

fn patterns_overlap(a: &str, b: &str) -> bool {
    let na = normalize_pattern(a);
    let nb = normalize_pattern(b);
    if na == nb {
        return true;
    }
    let pa = na.trim_end_matches("/**").trim_end_matches("/*");
    let pb = nb.trim_end_matches("/**").trim_end_matches("/*");
    pa == pb || na.starts_with(&format!("{pb}/")) || nb.starts_with(&format!("{pa}/"))
}

#[tauri::command]
pub fn harness_lease_claim(
    lock: State<'_, HarnessLock>,
    task_id: String,
    agent_id: String,
    patterns: Vec<String>,
) -> Result<Vec<FileLease>, String> {
    if !valid_id(&task_id) || !valid_id(&agent_id) {
        return Err("invalid task_id or agent_id".to_string());
    }
    let clean_patterns: Vec<String> = patterns
        .into_iter()
        .map(|s| normalize_pattern(&s))
        .filter(|s| !s.is_empty())
        .take(32)
        .collect();
    if clean_patterns.is_empty() {
        return Err("at least one file pattern is required".to_string());
    }
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("leases.json");
    let mut list = read_file_leases()?;

    if list.len() >= 100 && !list.iter().any(|l| l.task_id == task_id) {
        return Err("lease limit reached".to_string());
    }
    for existing in &list {
        if existing.task_id == task_id {
            continue;
        }
        for p in &clean_patterns {
            if existing.patterns.iter().any(|ep| patterns_overlap(ep, p)) {
                return Err(format!(
                    "conflict: '{p}' overlaps lease held by {} ({})",
                    existing.agent_id, existing.task_id
                ));
            }
        }
    }
    list.retain(|l| l.task_id != task_id);
    list.push(FileLease {
        task_id: task_id.clone(),
        agent_id: agent_id.clone(),
        patterns: clean_patterns.clone(),
        claimed_at: now_epoch_ms(),
    });
    write_json_atomic(&path, &json!({ "leases": list }), MAX_HARNESS_JSON_BYTES)?;
    crate::events::publish(
        "lease_claimed",
        &agent_id,
        json!({ "taskId": task_id, "patterns": clean_patterns }),
    );
    Ok(list)
}

#[tauri::command]
pub fn harness_lease_release(
    lock: State<'_, HarnessLock>,
    task_id: String,
) -> Result<Vec<FileLease>, String> {
    if !valid_id(&task_id) {
        return Err("invalid task_id".to_string());
    }
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("leases.json");
    let mut list = read_file_leases()?;
    list.retain(|l| l.task_id != task_id);
    write_json_atomic(&path, &json!({ "leases": list }), MAX_HARNESS_JSON_BYTES)?;
    crate::events::publish("lease_released", "harness", json!({ "taskId": task_id }));
    Ok(list)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LeaseConflict {
    pub requested_pattern: String,
    pub held_by_agent: String,
    pub held_by_task: String,
    pub held_pattern: String,
}

fn find_conflicts(leases: &[FileLease], patterns: &[String]) -> Vec<LeaseConflict> {
    let mut conflicts = Vec::new();
    for raw in patterns {
        let p = normalize_pattern(raw);
        if p.is_empty() {
            continue;
        }
        for existing in leases {
            for ep in &existing.patterns {
                if patterns_overlap(ep, &p) {
                    conflicts.push(LeaseConflict {
                        requested_pattern: p.clone(),
                        held_by_agent: existing.agent_id.clone(),
                        held_by_task: existing.task_id.clone(),
                        held_pattern: ep.clone(),
                    });
                }
            }
        }
    }
    conflicts
}

/// Read-only conflict check usable both from Tauri IPC and the standalone `ox-ctx` MCP binary.
pub fn check_lease_conflicts(patterns: &[String]) -> Result<Vec<LeaseConflict>, String> {
    let list = read_file_leases()?;
    Ok(find_conflicts(&list, patterns))
}

#[tauri::command]
pub fn harness_lease_check(
    lock: State<'_, HarnessLock>,
    patterns: Vec<String>,
) -> Result<Vec<LeaseConflict>, String> {
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    check_lease_conflicts(&patterns)
}

#[tauri::command]
pub fn harness_budget_read(lock: State<'_, HarnessLock>) -> Result<Value, String> {
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("budgets.json");
    let val = read_json_value(
        &path,
        json!({ "maxTurns": 40, "maxMinutes": 30, "maxCostUsd": 5.0 }),
    )?;
    require_json_object(&val, &path)?;
    Ok(val)
}

fn validate_budget_payload(payload: &Value) -> Result<(), String> {
    let Some(obj) = payload.as_object() else {
        return Err(format!(
            "Invalid budgets.json payload: expected object, got {}; refusing to write it",
            json_shape_name(payload)
        ));
    };
    crate::config::guard_no_secrets(payload)?;
    if let Some(v) = obj.get("maxTurns") {
        let Some(n) = v.as_u64() else {
            return Err("budgets.maxTurns must be an integer between 1 and 200".to_string());
        };
        if !(1..=200).contains(&n) {
            return Err("budgets.maxTurns must be between 1 and 200".to_string());
        }
    }
    if let Some(v) = obj.get("maxMinutes") {
        let Some(n) = v.as_u64() else {
            return Err("budgets.maxMinutes must be an integer between 1 and 480".to_string());
        };
        if !(1..=480).contains(&n) {
            return Err("budgets.maxMinutes must be between 1 and 480".to_string());
        }
    }
    if let Some(v) = obj.get("maxCostUsd") {
        let Some(n) = v.as_f64() else {
            return Err("budgets.maxCostUsd must be a number between 0 and 1000".to_string());
        };
        if !n.is_finite() || !(0.0..=1000.0).contains(&n) {
            return Err("budgets.maxCostUsd must be a finite number between 0 and 1000".to_string());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn harness_budget_write(lock: State<'_, HarnessLock>, payload: Value) -> Result<Value, String> {
    validate_budget_payload(&payload)?;
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("budgets.json");
    write_json_atomic(&path, &payload, MAX_HARNESS_JSON_BYTES)?;
    Ok(payload)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPacket {
    pub task_id: String,
    pub from_agent: String,
    pub to_agent: String,
    pub goal: String,
    pub files_changed: Vec<String>,
    pub verify_status: String,
    pub open_risks: Vec<String>,
    pub next_step: String,
    pub created_at: u64,
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn harness_handoff_write(
    lock: State<'_, HarnessLock>,
    task_id: String,
    from_agent: String,
    to_agent: String,
    goal: String,
    files_changed: Vec<String>,
    verify_status: String,
    open_risks: Option<Vec<String>>,
    next_step: String,
) -> Result<HandoffPacket, String> {
    if !valid_id(&task_id) {
        return Err("invalid task_id".to_string());
    }
    let packet = HandoffPacket {
        task_id,
        from_agent: from_agent.trim().chars().take(64).collect(),
        to_agent: to_agent.trim().chars().take(64).collect(),
        goal: goal.trim().chars().take(500).collect(),
        files_changed: files_changed
            .into_iter()
            .take(50)
            .map(|s| s.trim().chars().take(200).collect())
            .collect(),
        verify_status: verify_status.trim().chars().take(32).collect(),
        open_risks: open_risks
            .unwrap_or_default()
            .into_iter()
            .take(20)
            .map(|s| s.trim().chars().take(240).collect())
            .collect(),
        next_step: next_step.trim().chars().take(500).collect(),
        created_at: now_epoch_ms(),
    };
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("handoffs.json");
    let val = read_json_value(&path, json!({ "handoffs": [] }))?;
    let arr = required_json_field(&val, &path, "handoffs")?;
    let mut list: Vec<HandoffPacket> =
        serde_json::from_value(arr).map_err(|e| format!("corrupt handoffs.json: {e}"))?;
    list.push(packet.clone());
    if list.len() > 100 {
        let drop_n = list.len() - 100;
        list.drain(0..drop_n);
    }
    write_json_atomic(&path, &json!({ "handoffs": list }), MAX_HARNESS_JSON_BYTES)?;
    crate::audit::record_event(
        "harness",
        "handoff_write",
        &packet.from_agent,
        json!({ "taskId": packet.task_id, "to": packet.to_agent, "status": packet.verify_status }),
    );
    crate::events::publish(
        "handoff_write",
        &packet.from_agent,
        json!({ "taskId": packet.task_id, "to": packet.to_agent, "status": packet.verify_status }),
    );
    Ok(packet)
}

#[tauri::command]
pub fn harness_handoff_list(
    lock: State<'_, HarnessLock>,
    task_id: Option<String>,
) -> Result<Vec<HandoffPacket>, String> {
    let _g = lock.0.lock().map_err(|_| "harness lock poisoned")?;
    let path = hive_root()?.join("handoffs.json");
    let val = read_json_value(&path, json!({ "handoffs": [] }))?;
    let arr = required_json_field(&val, &path, "handoffs")?;
    let mut list: Vec<HandoffPacket> =
        serde_json::from_value(arr).map_err(|e| format!("corrupt handoffs.json: {e}"))?;
    if let Some(ref tid) = task_id {
        let t = tid.trim();
        if !t.is_empty() {
            list.retain(|h| h.task_id == t);
        }
    }
    list.reverse();
    Ok(list)
}

// ---------------------------------------------------------------------------
// Google A2A-inspired Agent Capability Cards
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCard {
    pub id: String,
    pub role: String,
    pub skills: Vec<String>,
    pub cost_tier: String,
    pub available: bool,
}

pub fn default_agent_cards() -> Vec<AgentCard> {
    vec![
        AgentCard {
            id: "kova-lead".to_string(),
            role: "architect".to_string(),
            skills: vec!["rust".into(), "security".into(), "review".into(), "planning".into()],
            cost_tier: "frontier".to_string(),
            available: true,
        },
        AgentCard {
            id: "kova-worker".to_string(),
            role: "implementer".to_string(),
            skills: vec!["rust".into(), "typescript".into(), "tests".into(), "bugfix".into()],
            cost_tier: "fast".to_string(),
            available: true,
        },
        AgentCard {
            id: "kova-qa".to_string(),
            role: "verifier".to_string(),
            skills: vec!["evals".into(), "qa".into(), "security".into(), "docs".into()],
            cost_tier: "fast".to_string(),
            available: true,
        },
    ]
}

/// Matches the cheapest available agent whose skills cover `required_skill`
/// (skips agents with open circuit breakers).
#[tauri::command]
pub fn harness_agent_card_match(required_skill: String) -> Option<AgentCard> {
    let skill = required_skill.trim().to_ascii_lowercase();
    let open = crate::governor::open_breaker_ids();
    let mut candidates: Vec<AgentCard> = default_agent_cards()
        .into_iter()
        .filter(|c| c.available && !open.iter().any(|id| id == &c.id))
        .filter(|c| skill.is_empty() || c.skills.iter().any(|s| s.eq_ignore_ascii_case(&skill)))
        .collect();
    candidates.sort_by_key(|c| match c.cost_tier.as_str() {
        "fast" => 0,
        "balanced" => 1,
        _ => 2,
    });
    candidates.into_iter().next()
}

/// Low-CPU background cron ticker checking `<hive>/routines.json` once per minute.
pub fn spawn_routine_scheduler(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_error = String::new();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            let root = match hive_root() {
                Ok(root) => root,
                Err(e) => {
                    if last_error != e {
                        eprintln!("routine scheduler: {e}");
                        last_error = e;
                    }
                    continue;
                }
            };
            let path = root.join("routines.json");
            let routines = read_json_value(&path, json!({ "routines": [] })).and_then(|val| {
                let field = required_json_field(&val, &path, "routines")?;
                field.as_array().cloned().ok_or_else(|| {
                    format!(
                        "Invalid JSON shape in {}: \"routines\" must be an array, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                        path.display(),
                        json_shape_name(&field)
                    )
                })
            });
            match routines {
                Ok(arr) => {
                    last_error.clear();
                    let active = arr
                        .iter()
                        .filter(|r| r.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false))
                        .count();
                    if active > 0 {
                        let _ = app.emit(
                            "routine:tick",
                            json!({ "activeCount": active, "checkedAt": now_epoch_ms() }),
                        );
                    }
                }
                Err(e) => {
                    // Log each distinct corruption once instead of silently
                    // skipping every tick (and instead of spamming every 60s).
                    if last_error != e {
                        eprintln!("routine scheduler: skipping routines.json: {e}");
                        last_error = e;
                    }
                    continue;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_harness_ids() {
        assert!(valid_id("task-123_abc"));
        assert!(!valid_id(""));
        assert!(!valid_id("../escape"));
        assert!(!valid_id("has spaces"));
        assert!(!valid_id(&"x".repeat(65)));
    }

    #[test]
    fn parses_folder_picker_and_validates_external_urls() {
        assert_eq!(parse_folder_picker_output("\n  /home/dev/repo \n"), Some("/home/dev/repo".into()));
        assert_eq!(parse_folder_picker_output("   \n"), None);
        assert_eq!(parse_folder_picker_output("/bad\0path"), None);
        assert!(validate_external_url("https://localhost:3000/docs").is_ok());
        assert!(validate_external_url("http://127.0.0.1:5173").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://example.com/a b").is_err());
    }

    #[test]
    fn parses_ts_and_rust_compiler_errors() {
        let sample = "\
src/app.ts(12,4): error TS2339: Property 'foo' does not exist.
--> src-tauri/src/lib.rs:42:5
src/other.ts:9:2 - error TS2304: Cannot find name 'bar'.";
        let errs = parse_compiler_errors(sample);
        assert_eq!(errs.len(), 3);
        assert_eq!(errs[0].file, "src/app.ts");
        assert_eq!(errs[0].line, Some(12));
        assert_eq!(errs[1].file, "src-tauri/src/lib.rs");
        assert_eq!(errs[1].line, Some(42));
        assert_eq!(errs[2].file, "src/other.ts");
        assert_eq!(errs[2].line, Some(9));
    }

    #[test]
    fn detects_repeat_and_oscillating_loops() {
        let rep = harness_check_loop(vec!["run".into(), "run".into(), "run".into()]);
        assert!(rep.thrashing);
        assert!(rep.pattern.unwrap_or_default().contains("repeat×3"));

        let osc = harness_check_loop(vec!["a".into(), "b".into(), "a".into(), "b".into()]);
        assert!(osc.thrashing);
        assert!(osc.pattern.unwrap_or_default().contains("oscillating"));

        let ok = harness_check_loop(vec!["read".into(), "edit".into(), "test".into()]);
        assert!(!ok.thrashing);
    }

    #[test]
    fn normalizes_and_detects_overlapping_leases() {
        assert_eq!(normalize_pattern("./src\\main/"), "src/main");
        assert!(patterns_overlap("./src/main/", "src/main"));
        assert!(patterns_overlap("src-tauri/**", "src-tauri/src/lib.rs"));
        assert!(patterns_overlap("src/main/*", "src/main/index.ts"));
        assert!(!patterns_overlap("src-tauri/src/lib.rs", "frontend-upgrade/src/App.tsx"));
    }

    #[test]
    fn find_conflicts_reports_overlapping_owners() {
        let leases = vec![FileLease {
            task_id: "t-backend".into(),
            agent_id: "ahnaf".into(),
            patterns: vec!["src-tauri/**".into()],
            claimed_at: 1,
        }];
        let hits = find_conflicts(&leases, &["src-tauri/src/lib.rs".into(), "README.md".into()]);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].held_by_agent, "ahnaf");
        assert_eq!(hits[0].held_by_task, "t-backend");
    }

    #[test]
    fn strip_windows_verbatim_handles_drive_unc_and_posix_paths() {
        assert_eq!(
            strip_windows_verbatim(Path::new(r"\\?\C:\Users\dev\repo")),
            PathBuf::from(r"C:\Users\dev\repo")
        );
        assert_eq!(
            strip_windows_verbatim(Path::new(r"\\?\UNC\server\share\repo")),
            PathBuf::from(r"\\server\share\repo")
        );
        assert_eq!(
            strip_windows_verbatim(Path::new("/tmp/kova/repo")),
            PathBuf::from("/tmp/kova/repo")
        );
    }

    fn init_temp_git_repo(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kova-harness-wt-{tag}-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            let out = no_window(Command::new("git"))
                .args(args)
                .current_dir(&dir)
                .output()
                .expect("git cmd");
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        };
        run(&["init"]);
        run(&["config", "user.email", "test@kova.local"]);
        run(&["config", "user.name", "KOVA Test"]);
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        run(&["add", "README.md"]);
        run(&["commit", "-m", "init"]);
        dir
    }

    #[test]
    fn worktree_create_and_remove_reject_untrusted_repo() {
        let repo = init_temp_git_repo("untrusted");
        let repo_str = repo.to_string_lossy().to_string();
        let err_create =
            create_worktree_in_trusted_repo("task-1".into(), Some(repo_str.clone()), &[])
                .err()
                .expect("untrusted create must fail");
        assert!(err_create.contains("repository is not trusted"), "{err_create}");
        let err_remove =
            remove_worktree_in_trusted_repo("task-1".into(), Some(repo_str), false, &[])
                .expect_err("untrusted remove must fail");
        assert!(err_remove.contains("repository is not trusted"), "{err_remove}");
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn worktree_remove_guards_dirty_allows_clean_and_explicit_force() {
        let repo = init_temp_git_repo("dirty-clean");
        let canon = fs::canonicalize(&repo).unwrap().to_string_lossy().to_string();
        let trusted = vec![canon.clone()];

        // Clean worktree removes with force = false.
        let clean =
            create_worktree_in_trusted_repo("clean-task".into(), Some(canon.clone()), &trusted)
                .unwrap();
        assert!(PathBuf::from(&clean.path).is_dir());
        assert!(
            remove_worktree_in_trusted_repo("clean-task".into(), Some(canon.clone()), false, &trusted)
                .unwrap()
        );
        assert!(!PathBuf::from(&clean.path).exists());

        // Tracked modification blocks non-force removal.
        let dirty =
            create_worktree_in_trusted_repo("dirty-task".into(), Some(canon.clone()), &trusted)
                .unwrap();
        fs::write(PathBuf::from(&dirty.path).join("README.md"), "modified\n").unwrap();
        let err = remove_worktree_in_trusted_repo(
            "dirty-task".into(),
            Some(canon.clone()),
            false,
            &trusted,
        )
        .unwrap_err();
        assert!(err.contains("uncommitted changes"), "{err}");
        assert!(PathBuf::from(&dirty.path).is_dir());

        // Untracked file also blocks non-force removal.
        fs::write(PathBuf::from(&dirty.path).join("README.md"), "hello\n").unwrap();
        fs::write(PathBuf::from(&dirty.path).join("scratch.txt"), "untracked\n").unwrap();
        let err2 = remove_worktree_in_trusted_repo(
            "dirty-task".into(),
            Some(canon.clone()),
            false,
            &trusted,
        )
        .unwrap_err();
        assert!(err2.contains("uncommitted changes"), "{err2}");

        // Ignored files are also deleted by git worktree remove.
        fs::remove_file(PathBuf::from(&dirty.path).join("scratch.txt")).unwrap();
        fs::write(repo.join(".git/info/exclude"), "ignored.txt\n").unwrap();
        fs::write(PathBuf::from(&dirty.path).join("ignored.txt"), "local data\n").unwrap();
        let err = remove_worktree_in_trusted_repo(
            "dirty-task".into(), Some(canon.clone()), false, &trusted,
        ).unwrap_err();
        assert!(err.contains("ignored files"), "{err}");
        assert!(PathBuf::from(&dirty.path).join("ignored.txt").exists());

        // Explicit force: true removes the dirty worktree.
        assert!(
            remove_worktree_in_trusted_repo("dirty-task".into(), Some(canon), true, &trusted)
                .unwrap()
        );
        assert!(!PathBuf::from(&dirty.path).exists());
        let _ = fs::remove_dir_all(&repo);
    }

    #[cfg(unix)]
    #[test]
    fn worktree_ops_reject_symlink_escapes() {
        use std::os::unix::fs::symlink;
        let repo = init_temp_git_repo("symlink-root");
        let outside = std::env::temp_dir().join(format!(
            "kova-harness-outside-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();

        let canon = fs::canonicalize(&repo).unwrap().to_string_lossy().to_string();
        let trusted = vec![canon.clone()];

        // .ox-worktrees symlink pointing outside repo fails both create and remove.
        symlink(&outside, repo.join(".ox-worktrees")).unwrap();
        let err_c =
            create_worktree_in_trusted_repo("esc".into(), Some(canon.clone()), &trusted)
                .err()
                .expect("symlink root create must fail");
        assert!(err_c.contains("must not be a symlink"), "{err_c}");
        let err_r =
            remove_worktree_in_trusted_repo("esc".into(), Some(canon.clone()), true, &trusted)
                .unwrap_err();
        assert!(err_r.contains("must not be a symlink"), "{err_r}");

        // Real .ox-worktrees containing a symlinked task entry fails remove.
        fs::remove_file(repo.join(".ox-worktrees")).unwrap();
        fs::create_dir_all(repo.join(".ox-worktrees")).unwrap();
        symlink(&outside, repo.join(".ox-worktrees").join("link-task")).unwrap();
        let err_child =
            remove_worktree_in_trusted_repo("link-task".into(), Some(canon), true, &trusted)
                .unwrap_err();
        assert!(err_child.contains("symlink worktree"), "{err_child}");

        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&outside);
    }
}
