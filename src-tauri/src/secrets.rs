use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_VAULT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_VAULT_ENTRIES: usize = 128;
const MAX_SECRET_BYTES: usize = 16 * 1024;
const KEYCHAIN_SERVICE: &str = "kova-agent";

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct SecretVaultLock(pub(crate) Mutex<()>);

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum StorageKind {
    #[default]
    FileVault,
    OsKeychain,
}

#[derive(Serialize, Deserialize, Clone)]
struct VaultEntry {
    #[serde(default)]
    value: String,
    updated_at: u64,
    #[serde(default)]
    storage: StorageKind,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SecretMeta {
    pub name: String,
    pub present: bool,
    pub updated_at: u64,
    pub storage: &'static str,
}

fn storage_label(kind: &StorageKind) -> &'static str {
    match kind {
        StorageKind::OsKeychain => "os-keychain",
        StorageKind::FileVault => "file-vault",
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_secret_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn vault_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "Unable to locate config dir".to_string())?;
    Ok(base.join("kova-agent").join("secrets.vault.json"))
}

fn read_vault(path: &Path) -> Result<BTreeMap<String, VaultEntry>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(format!("Failed inspecting secret vault: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("Refusing to read secret vault through symlink".to_string());
    }
    if !meta.is_file() {
        return Err("Secret vault path is not a regular file".to_string());
    }
    let file = File::open(path).map_err(|e| format!("Failed opening secret vault: {e}"))?;
    let mut buf = Vec::new();
    file.take(MAX_VAULT_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading secret vault: {e}"))?;
    if buf.len() as u64 > MAX_VAULT_BYTES {
        return Err("Secret vault exceeds size limit".to_string());
    }
    serde_json::from_slice(&buf).map_err(|e| format!("Invalid secret vault JSON: {e}"))
}

fn write_vault(path: &Path, map: &BTreeMap<String, VaultEntry>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("Failed securing config dir perms: {e}"))?;
        }
    }
    let serialized =
        serde_json::to_string_pretty(map).map_err(|e| format!("Serialize vault error: {e}"))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{seq}", std::process::id()));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("Failed creating secure temp vault: {e}"))?;
    if let Err(e) = file
        .write_all(serialized.as_bytes())
        .and_then(|_| file.sync_all())
    {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Temp vault write failed: {e}"));
    }
    drop(file);

    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Vault atomic rename failed: {e}")
    })
}

fn detect_keychain_backend() -> Option<&'static str> {
    #[cfg(target_os = "linux")]
    {
        let status = Command::new("secret-tool")
            .arg("--help")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .ok();
        if status.is_some() {
            return Some("secret-tool");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if Path::new("/usr/bin/security").exists() {
            return Some("macos-keychain");
        }
    }
    None
}

fn keychain_store(name: &str, value: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut child = Command::new("secret-tool")
            .args([
                "store",
                "--label",
                &format!("KOVA AGENT: {name}"),
                "service",
                KEYCHAIN_SERVICE,
                "name",
                name,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("secret-tool spawn failed: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(value.as_bytes())
                .map_err(|e| format!("secret-tool stdin failed: {e}"))?;
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("secret-tool wait failed: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                name,
                "-w",
                value,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("macOS security failed: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, value, KEYCHAIN_SERVICE);
        Err("OS keychain unavailable; using file-vault".to_string())
    }
}

fn keychain_lookup(name: &str) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let out = Command::new("secret-tool")
            .args(["lookup", "service", KEYCHAIN_SERVICE, "name", name])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8(out.stdout).ok()?;
        let trimmed = val.trim_end_matches(&['\r', '\n'][..]).to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8(out.stdout).ok()?;
        let trimmed = val.trim_end_matches(&['\r', '\n'][..]).to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, KEYCHAIN_SERVICE);
        None
    }
}

fn keychain_clear(name: &str) {
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("secret-tool")
            .args(["clear", "service", KEYCHAIN_SERVICE, "name", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (name, KEYCHAIN_SERVICE);
    }
}

/// Rust-only helper to read a secret value without ever exposing it over Tauri IPC.
pub(crate) fn read_secret_internal(name: &str) -> Option<String> {
    if !valid_secret_name(name) {
        return None;
    }
    let path = vault_path().ok()?;
    let map = read_vault(&path).ok()?;
    let entry = map.get(name)?;
    match entry.storage {
        StorageKind::OsKeychain => keychain_lookup(name),
        StorageKind::FileVault => {
            if entry.value.is_empty() {
                None
            } else {
                Some(entry.value.clone())
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretBackendInfo {
    pub backend: &'static str,
    pub permissions: &'static str,
    pub returns_values_to_renderer: bool,
    pub os_keychain_available: bool,
    pub os_keychain_backend: Option<&'static str>,
    pub os_keychain_planned: bool,
}

#[tauri::command]
pub async fn secrets_backend_info() -> Result<SecretBackendInfo, String> {
    crate::util::run_blocking(|| Ok(secrets_backend_info_blocking())).await
}

fn secrets_backend_info_blocking() -> SecretBackendInfo {
    let kc = detect_keychain_backend();
    SecretBackendInfo {
        backend: if kc.is_some() {
            "os-keychain+file-vault"
        } else {
            "file-vault"
        },
        permissions: "0600 (unix) / user-config-dir",
        returns_values_to_renderer: false,
        os_keychain_available: kc.is_some(),
        os_keychain_backend: kc,
        os_keychain_planned: false,
    }
}

fn list_meta(map: BTreeMap<String, VaultEntry>) -> Vec<SecretMeta> {
    map.into_iter()
        .map(|(name, entry)| SecretMeta {
            name,
            present: match entry.storage {
                StorageKind::OsKeychain => true,
                StorageKind::FileVault => !entry.value.is_empty(),
            },
            updated_at: entry.updated_at,
            storage: storage_label(&entry.storage),
        })
        .collect()
}

pub(crate) fn present_secret_names() -> Result<std::collections::HashSet<String>, String> {
    let map = read_vault(&vault_path()?)?;
    Ok(map
        .into_iter()
        .filter_map(|(name, entry)| {
            let present = match entry.storage {
                StorageKind::OsKeychain => true,
                StorageKind::FileVault => !entry.value.is_empty(),
            };
            if present {
                Some(name)
            } else {
                None
            }
        })
        .collect())
}

/// Lists secret metadata only — raw values are never returned to the renderer.
#[tauri::command]
pub fn secrets_list(lock: State<'_, SecretVaultLock>) -> Result<Vec<SecretMeta>, String> {
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let map = read_vault(&vault_path()?)?;
    Ok(list_meta(map))
}

fn ensure_secret_absent_at(path: &Path, name: &str) -> Result<(), String> {
    if read_vault(path)?.contains_key(name) {
        return Err("Secret already exists; use a new key ID".to_string());
    }
    Ok(())
}

// Caller holds the vault lock across the check and write.
pub(crate) fn write_new_secret_internal(name: &str, value: &str) -> Result<SecretMeta, String> {
    ensure_secret_absent_at(&vault_path()?, name)?;
    write_secret_internal(name, value)
}

pub(crate) fn write_secret_internal(name: &str, value: &str) -> Result<SecretMeta, String> {
    if !valid_secret_name(name) {
        return Err("Invalid secret name (use letters, digits, _, -, .)".to_string());
    }
    if value.is_empty() || value.len() > MAX_SECRET_BYTES {
        return Err("Secret value must be 1-16384 bytes".to_string());
    }
    let path = vault_path()?;
    let mut map = read_vault(&path)?;
    if !map.contains_key(name) && map.len() >= MAX_VAULT_ENTRIES {
        return Err("Vault entry limit reached".to_string());
    }

    let ts = now_epoch_ms();
    // Prefer OS keychain when available; never leave plaintext in vault JSON on success.
    let (storage, stored_value) =
        if detect_keychain_backend().is_some() && keychain_store(name, value).is_ok() {
            (StorageKind::OsKeychain, String::new())
        } else {
            (StorageKind::FileVault, value.to_string())
        };

    let storage_str = storage_label(&storage);
    map.insert(
        name.to_string(),
        VaultEntry {
            value: stored_value,
            updated_at: ts,
            storage,
        },
    );
    write_vault(&path, &map)?;
    Ok(SecretMeta {
        name: name.to_string(),
        present: true,
        updated_at: ts,
        storage: storage_str,
    })
}

#[tauri::command]
pub async fn secrets_set(app: tauri::AppHandle, name: String, value: String) -> Result<SecretMeta, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || secrets_set_blocking(app.state::<SecretVaultLock>(), name, value)).await
}

fn secrets_set_blocking(
    lock: State<'_, SecretVaultLock>,
    name: String,
    value: String,
) -> Result<SecretMeta, String> {
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    write_secret_internal(&name, &value)
}

#[tauri::command]
pub async fn secrets_delete(app: tauri::AppHandle, name: String) -> Result<bool, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || secrets_delete_blocking(app.state::<SecretVaultLock>(), name)).await
}

fn secrets_delete_blocking(lock: State<'_, SecretVaultLock>, name: String) -> Result<bool, String> {
    if !valid_secret_name(&name) {
        return Err("Invalid secret name".to_string());
    }
    let _guard = lock.0.lock().map_err(|_| "vault lock poisoned")?;
    let path = vault_path()?;
    let mut map = read_vault(&path)?;
    let removed = map.remove(&name);
    if let Some(entry) = removed {
        if entry.storage == StorageKind::OsKeychain {
            keychain_clear(&name);
        }
        write_vault(&path, &map)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir()
            .join(format!("kova-secrets-test-{tag}-{}-{nanos}", std::process::id()))
            .join("secrets.vault.json")
    }

    #[test]
    fn validates_secret_names() {
        assert!(valid_secret_name("smtp_pass"));
        assert!(valid_secret_name("webhook-1.token"));
        assert!(!valid_secret_name(""));
        assert!(!valid_secret_name("bad name with spaces"));
        assert!(!valid_secret_name("../escape"));
        assert!(!valid_secret_name(&"a".repeat(97)));
    }

    #[test]
    fn vault_round_trip_and_unix_mode_0600() {
        let path = temp_vault_path("roundtrip");
        let mut map = BTreeMap::new();
        map.insert(
            "api_key".to_string(),
            VaultEntry {
                value: "super-secret-value".to_string(),
                updated_at: 42,
                storage: StorageKind::FileVault,
            },
        );
        write_vault(&path, &map).expect("write vault");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "vault file must be mode 0600");
        }

        let loaded = read_vault(&path).expect("read vault");
        assert_eq!(loaded.get("api_key").map(|e| e.value.as_str()), Some("super-secret-value"));

        let meta = list_meta(loaded);
        assert_eq!(meta.len(), 1);
        assert!(meta[0].present);
        assert_eq!(meta[0].storage, "file-vault");
        let serialized = serde_json::to_string(&meta).expect("serialize meta");
        assert!(!serialized.contains("super-secret-value"));

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn new_secret_rejects_existing_or_unreadable_vault() {
        let path = temp_vault_path("new-only");
        assert!(ensure_secret_absent_at(&path, "room_key").is_ok());
        let mut map = BTreeMap::new();
        map.insert("room_key".to_string(), VaultEntry {
            value: "existing".to_string(),
            updated_at: 1,
            storage: StorageKind::FileVault,
        });
        write_vault(&path, &map).unwrap();
        assert!(ensure_secret_absent_at(&path, "room_key").is_err());
        assert!(ensure_secret_absent_at(&path, "other_key").is_ok());
        fs::write(&path, b"invalid json").unwrap();
        assert!(ensure_secret_absent_at(&path, "other_key").is_err());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn keychain_entry_keeps_no_plaintext_on_disk() {
        let path = temp_vault_path("keychain");
        let mut map = BTreeMap::new();
        map.insert(
            "kc_token".to_string(),
            VaultEntry {
                value: String::new(),
                updated_at: 99,
                storage: StorageKind::OsKeychain,
            },
        );
        write_vault(&path, &map).expect("write vault");
        let raw = fs::read_to_string(&path).expect("read raw");
        assert!(raw.contains("os-keychain"));
        let meta = list_meta(read_vault(&path).expect("read vault"));
        assert!(meta[0].present);
        assert_eq!(meta[0].storage, "os-keychain");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
