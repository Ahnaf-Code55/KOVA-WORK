use crate::util::{
    hive_root, json_shape_name, no_window, read_json_capped, require_json_object,
    write_json_atomic,
};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

const MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_REPLAY_EVENTS: usize = 200;

fn read_json_file(path: &Path, fallback: Value) -> Result<Value, String> {
    read_json_capped(path, MAX_JSON_BYTES, fallback)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffSummary {
    pub ok: bool,
    pub cwd: String,
    pub status: String,
    pub diff: String,
    pub truncated: bool,
}

/// Safe read-only git status + diff for the Live Diff tab in the Output drawer.
#[tauri::command]
pub async fn git_diff_summary(cwd: Option<String>) -> Result<GitDiffSummary, String> {
    crate::util::run_blocking(move || git_diff_summary_blocking(cwd)).await
}

fn git_diff_summary_blocking(cwd: Option<String>) -> Result<GitDiffSummary, String> {
    let dir = if let Some(ref raw) = cwd {
        let p = PathBuf::from(raw.trim());
        if p.is_dir() {
            p
        } else {
            std::env::current_dir().map_err(|e| format!("cwd error: {e}"))?
        }
    } else {
        std::env::current_dir().map_err(|e| format!("cwd error: {e}"))?
    };

    let status_out = no_window(Command::new("git"))
        .args(["status", "--short"])
        .current_dir(&dir)
        .output();

    let status = match status_out {
        Ok(out) if out.status.success() => {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
        Ok(out) => {
            return Ok(GitDiffSummary {
                ok: false,
                cwd: dir.to_string_lossy().to_string(),
                status: String::from_utf8_lossy(&out.stderr).trim().to_string(),
                diff: String::new(),
                truncated: false,
            });
        }
        Err(e) => return Err(format!("git not available: {e}")),
    };

    let diff_out = no_window(Command::new("git"))
        .args(["diff", "--no-color"])
        .current_dir(&dir)
        .output()
        .map_err(|e| format!("git diff failed: {e}"))?;

    let raw_diff = String::from_utf8_lossy(&diff_out.stdout);
    let truncated = raw_diff.len() > MAX_DIFF_BYTES;
    let diff = if truncated {
        raw_diff.chars().take(MAX_DIFF_BYTES).collect()
    } else {
        raw_diff.to_string()
    };

    Ok(GitDiffSummary {
        ok: true,
        cwd: dir.to_string_lossy().to_string(),
        status,
        diff,
        truncated,
    })
}

/// Reads scheduled routines from `<hive>/routines.json`.
#[tauri::command]
pub fn routines_read() -> Result<Value, String> {
    let path = hive_root()?.join("routines.json");
    let val = read_json_file(&path, serde_json::json!({ "routines": [] }))?;
    require_json_object(&val, &path)?;
    if let Some(routines) = val.get("routines") {
        if routines.as_array().is_none() {
            return Err(format!(
                "Invalid JSON shape in {}: \"routines\" must be an array, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                json_shape_name(routines)
            ));
        }
    }
    Ok(val)
}

/// Atomically writes scheduled routines to `<hive>/routines.json`.
#[tauri::command]
pub fn routines_write(payload: Value) -> Result<Value, String> {
    if payload.as_object().is_none() {
        return Err(format!(
            "Invalid routines.json payload: expected object, got {}; refusing to write it",
            json_shape_name(&payload)
        ));
    }
    if let Some(routines) = payload.get("routines") {
        if routines.as_array().is_none() {
            return Err(format!(
                "Invalid routines.json payload: \"routines\" must be an array, got {}; refusing to write it",
                json_shape_name(routines)
            ));
        }
    }
    let path = hive_root()?.join("routines.json");
    write_json_atomic(&path, &payload, MAX_JSON_BYTES)?;
    Ok(payload)
}

/// Reads session replay timeline events from `<hive>/replay.json`.
#[tauri::command]
pub fn replay_read() -> Result<Value, String> {
    let path = hive_root()?.join("replay.json");
    let val = read_json_file(&path, serde_json::json!({ "events": [] }))?;
    require_json_object(&val, &path)?;
    if let Some(events) = val.get("events") {
        if events.as_array().is_none() {
            return Err(format!(
                "Invalid JSON shape in {}: \"events\" must be an array, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                json_shape_name(events)
            ));
        }
    }
    Ok(val)
}

/// Appends one event to `<hive>/replay.json`, capped at the last 200 events.
#[tauri::command]
pub fn replay_append(event: Value) -> Result<Value, String> {
    let path = hive_root()?.join("replay.json");
    let mut doc = read_json_file(&path, serde_json::json!({ "events": [] }))?;
    let doc_shape = json_shape_name(&doc);
    let arr = doc
        .as_object_mut()
        .ok_or_else(|| {
            format!(
                "Invalid JSON shape in {}: expected object, got {}; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display(),
                doc_shape
            )
        })?
        .entry("events")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| {
            format!(
                "Invalid JSON shape in {}: \"events\" must be an array; refusing to reset or overwrite it - restore it from a backup or remove the file, then retry",
                path.display()
            )
        })?;
    arr.push(event);
    if arr.len() > MAX_REPLAY_EVENTS {
        let drop_n = arr.len() - MAX_REPLAY_EVENTS;
        arr.drain(0..drop_n);
    }
    write_json_atomic(&path, &doc, MAX_JSON_BYTES)?;
    Ok(doc)
}
