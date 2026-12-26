use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn now_epoch_ms_i64() -> i64 {
    now_epoch_ms() as i64
}

/// Passes `CREATE_NO_WINDOW` (0x0800_0000) on Windows so GUI-subsystem
/// parents spawning console-subsystem children (curl, git, CLI providers)
/// never flash a visible console window. No-op on other platforms.
#[cfg(not(windows))]
pub fn no_window(command: std::process::Command) -> std::process::Command {
    command
}

#[cfg(windows)]
pub fn no_window(mut command: std::process::Command) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0800_0000);
    command
}

pub fn expand_tilde(input: &str) -> PathBuf {
    if let Some(rest) = input.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if input == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    PathBuf::from(input)
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed creating {}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed securing {}: {e}", dir.display()))?;
    }
    Ok(())
}

pub fn hive_root() -> Result<PathBuf, String> {
    // A corrupt config must fail loudly instead of silently falling back to
    // the default hive, which would read/write the wrong state files.
    let cfg = crate::config::config_read()?;
    if let Some(home) = cfg.get("harnessHome").and_then(|v| v.as_str()) {
        let p = expand_tilde(home.trim());
        if p.is_absolute() {
            return Ok(p.join("hive"));
        }
    }
    let base = dirs::home_dir().ok_or_else(|| "Unable to locate home directory".to_string())?;
    Ok(base.join(".kova-agent").join("hive"))
}

pub fn read_json_capped(path: &Path, limit: u64, fallback: Value) -> Result<Value, String> {
    if !path.exists() {
        return Ok(fallback);
    }
    let file = File::open(path).map_err(|e| format!("Failed opening {}: {e}", path.display()))?;
    let mut buf = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
    if buf.len() as u64 > limit {
        return Err(format!(
            "Invalid JSON in {}: exceeds {} byte limit; refusing to reset or overwrite it - back up or remove the file, then retry",
            path.display(),
            limit
        ));
    }
    if buf.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(format!(
            "Invalid JSON in {}: file is empty ({} bytes); refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
            path.display(),
            buf.len()
        ));
    }
    serde_json::from_slice(&buf).map_err(|e| {
        format!(
            "Invalid JSON in {}: {e}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
            path.display()
        )
    })
}

/// Human-readable JSON shape name for error messages.
pub fn json_shape_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn shape_remedy(path: &Path) -> String {
    format!(
        "Invalid JSON shape in {}: refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
        path.display()
    )
}

/// Require the JSON root to be an object. Valid JSON with the wrong root type
/// (for example `[]` where `{}` is expected) must fail loudly instead of
/// silently falling back to defaults via `Value::get(..) -> None`.
pub fn require_json_object<'a>(
    value: &'a Value,
    path: &Path,
) -> Result<&'a serde_json::Map<String, Value>, String> {
    value.as_object().ok_or_else(|| {
        format!(
            "{}: expected object, got {}",
            shape_remedy(path),
            json_shape_name(value)
        )
    })
}

/// Clone a required top-level field after verifying the root is an object.
/// A present file missing the field is corrupt state, not an empty store.
pub fn required_json_field(value: &Value, path: &Path, field: &str) -> Result<Value, String> {
    let object = require_json_object(value, path)?;
    object.get(field).cloned().ok_or_else(|| {
        format!(
            "{}: missing \"{}\" field",
            shape_remedy(path),
            field
        )
    })
}

pub fn write_json_atomic(path: &Path, value: &Value, max_bytes: u64) -> Result<(), String> {
    let serialized =
        serde_json::to_string_pretty(value).map_err(|e| format!("Serialize error: {e}"))?;
    if serialized.len() as u64 > max_bytes {
        return Err(format!("JSON payload exceeds {} byte limit", max_bytes));
    }
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.tmp-{}-{seq}", std::process::id()));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("Failed creating temp file: {e}"))?;
    if let Err(e) = file
        .write_all(serialized.as_bytes())
        .and_then(|_| file.sync_all())
    {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Temp write failed: {e}"));
    }
    drop(file);

    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Atomic rename failed: {e}")
    })
}

pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for ch in chars.by_ref() {
                if ('@'..='~').contains(&ch) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// RAII temp file with 0600 permissions (on Unix) for passing large HTTP JSON
/// request bodies to `curl --data-binary @<path>` without exposing them in argv.
pub struct PrivateTempBody {
    pub path: PathBuf,
}

impl PrivateTempBody {
    pub fn write(bytes: &[u8]) -> Result<Self, String> {
        let dir = std::env::temp_dir();
        for _ in 0..16 {
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = dir.join(format!("kova-body-{}-{seq}.json", std::process::id()));
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&path) {
                Ok(mut file) => {
                    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
                        drop(file);
                        let _ = fs::remove_file(&path);
                        return Err(format!("Failed writing temp request body: {e}"));
                    }
                    return Ok(Self { path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("Failed creating temp request body: {e}")),
            }
        }
        Err("Failed allocating unique temp request body".to_string())
    }

    pub fn curl_arg(&self) -> String {
        format!("@{}", self.path.display())
    }
}

impl Drop for PrivateTempBody {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Keep blocking filesystem and subprocess work off the desktop event loop.
pub async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_escape_sequences() {
        assert_eq!(strip_ansi("\x1b[32mok\x1b[0m"), "ok");
    }

    #[test]
    #[cfg(windows)]
    fn no_window_runs_command() {
        let status = no_window(std::process::Command::new("cmd.exe"))
            .args(["/C", "exit", "0"])
            .status()
            .expect("launch cmd");
        assert!(status.success());
    }

    #[test]
    fn now_epoch_ms_is_nonzero() {
        assert!(now_epoch_ms() > 0);
        assert!(now_epoch_ms_i64() > 0);
    }

    fn temp_json_path(tag: &str, contents: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kova-util-corrupt-{tag}-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("state.json");
        fs::write(&path, contents).expect("write");
        path
    }

    #[test]
    fn read_json_capped_missing_file_uses_fallback() {
        let missing = std::env::temp_dir().join(format!(
            "kova-util-missing-{}.json",
            std::process::id()
        ));
        let _ = fs::remove_file(&missing);
        assert_eq!(
            read_json_capped(&missing, 1024, serde_json::json!({ "ok": true })).unwrap(),
            serde_json::json!({ "ok": true })
        );
    }

    #[test]
    fn read_json_capped_rejects_empty_truncated_and_oversized_files() {
        for (tag, contents) in [
            ("empty", b"".as_slice()),
            ("blank", b"  \n\t".as_slice()),
            ("truncated", b"{\"breakers\": {\"a\":".as_slice()),
        ] {
            let path = temp_json_path(tag, contents);
            let err = read_json_capped(&path, 1024, serde_json::json!({}))
                .expect_err("corrupt file must error, not fall back");
            assert!(err.contains("Invalid JSON in"), "unexpected error: {err}");
            assert!(
                err.contains("refusing to reset or overwrite"),
                "error must say the file is preserved: {err}"
            );
            // The corrupt file must be left untouched for manual recovery.
            assert_eq!(fs::read(&path).unwrap(), contents);
            let _ = fs::remove_dir_all(path.parent().unwrap());
        }

        let oversized = temp_json_path("oversized", b"x".repeat(64).as_slice());
        let err = read_json_capped(&oversized, 8, serde_json::json!({}))
            .expect_err("oversized file must error before parsing");
        assert!(err.contains("exceeds 8 byte limit"), "unexpected error: {err}");
        assert_eq!(fs::read(&oversized).unwrap().len(), 64);
        let _ = fs::remove_dir_all(oversized.parent().unwrap());
    }

    #[test]
    fn required_json_field_rejects_wrong_root_type_and_missing_field() {
        let path = Path::new("state.json");
        for wrong_root in [
            serde_json::json!([]),
            serde_json::json!("oops"),
            serde_json::json!(42),
            serde_json::json!(null),
        ] {
            let err = required_json_field(&wrong_root, path, "items")
                .expect_err("wrong root type must error loudly");
            assert!(err.contains("expected object"), "unexpected error: {err}");
            assert!(err.contains("refusing to reset"), "unexpected error: {err}");
        }

        let missing_field = serde_json::json!({});
        let err = required_json_field(&missing_field, path, "items")
            .expect_err("missing required field must error");
        assert!(err.contains("missing \"items\" field"), "unexpected error: {err}");

        let ok = serde_json::json!({ "items": [1, 2] });
        assert_eq!(
            required_json_field(&ok, path, "items").unwrap(),
            serde_json::json!([1, 2])
        );
        assert_eq!(json_shape_name(&serde_json::json!([])), "array");
        assert_eq!(json_shape_name(&serde_json::json!({})), "object");
    }
}
