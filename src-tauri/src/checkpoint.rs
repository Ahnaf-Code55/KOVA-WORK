use crate::util::{now_epoch_ms, no_window};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

static CP_SEQ: AtomicU64 = AtomicU64::new(1);
static CHECKPOINT_MUTATION: Mutex<()> = Mutex::new(());
const REF_PREFIX: &str = "refs/kova-checkpoints/";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointInfo {
    pub id: String,
    pub commit: String,
    pub label: String,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct CheckpointMeta {
    label: String,
    created_at: u64,
    commit: String,
}

fn valid_cp_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn resolve_git_dir(repo_cwd: Option<String>) -> Result<PathBuf, String> {
    let raw = repo_cwd
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "repo_cwd is required".to_string())?;
    let p = fs::canonicalize(&raw).map_err(|e| format!("invalid repo_cwd: {e}"))?;
    if !p.is_dir() {
        return Err("repo_cwd is not a directory".to_string());
    }
    Ok(p)
}

fn git_stdout(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = no_window(Command::new("git"))
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git {} failed: {e}", args.first().copied().unwrap_or("")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {} failed with status {}", args.join(" "), out.status)
        } else {
            stderr
        });
    }
    Ok(out.stdout)
}

fn repo_root(dir: &Path) -> Result<PathBuf, String> {
    let raw = String::from_utf8_lossy(&git_stdout(dir, &["rev-parse", "--show-toplevel"])?)
        .trim()
        .to_string();
    let p = PathBuf::from(&raw);
    Ok(fs::canonicalize(&p).unwrap_or(p))
}

fn metadata_dir(dir: &Path) -> Result<PathBuf, String> {
    let raw = String::from_utf8_lossy(&git_stdout(dir, &["rev-parse", "--git-common-dir"])?)
        .trim()
        .to_string();
    let p = PathBuf::from(&raw);
    let base = if p.is_absolute() { p } else { dir.join(p) };
    Ok(base.join("kova-checkpoints"))
}

fn read_checkpoint_meta(meta_dir: &Path, id: &str) -> Option<CheckpointMeta> {
    let path = meta_dir.join(format!("{id}.json"));
    let content = fs::read_to_string(path).ok()?;
    serde_json::from_str(&content).ok()
}

fn write_checkpoint_meta(meta_dir: &Path, id: &str, meta: &CheckpointMeta) -> Result<(), String> {
    fs::create_dir_all(meta_dir).map_err(|e| format!("checkpoint metadata mkdir failed: {e}"))?;
    let path = meta_dir.join(format!("{id}.json"));
    let content = serde_json::to_string(meta)
        .map_err(|e| format!("checkpoint metadata serialize failed: {e}"))?;
    fs::write(path, content).map_err(|e| format!("checkpoint metadata write failed: {e}"))
}

fn parse_nul_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect()
}

fn find_untracked_conflicts(
    root: &Path,
    snapshot_paths: &[String],
    untracked_paths: &[String],
) -> Vec<String> {
    let mut conflicts = BTreeSet::new();
    for unt in untracked_paths {
        let full = root.join(unt);
        // Guard: an untracked symlink whose target escapes the repository must
        // never be followed or clobbered by a restore. Treat it as a conflict so
        // restore aborts before touching anything outside the repo. Uses
        // symlink_metadata so the link itself is inspected, not its target.
        let escapes = fs::symlink_metadata(&full)
            .ok()
            .and_then(|m| {
                if m.file_type().is_symlink() {
                    fs::read_link(&full).ok().map(|target| {
                        let resolved = if target.is_absolute() {
                            target
                        } else {
                            full.parent().unwrap_or(root).join(target)
                        };
                        fs::canonicalize(&resolved)
                            .map(|real| !real.starts_with(root))
                            .unwrap_or(false)
                    })
                } else {
                    None
                }
            })
            .unwrap_or(false);
        if escapes {
            conflicts.insert(unt.clone());
            continue;
        }
        for snap in snapshot_paths {
            let exact = snap == unt;
            let parent_file = snap.starts_with(unt.as_str())
                && snap.as_bytes().get(unt.len()) == Some(&b'/');
            let child_dir = unt.starts_with(snap.as_str())
                && unt.as_bytes().get(snap.len()) == Some(&b'/');
            if exact || parent_file || child_dir {
                conflicts.insert(unt.clone());
                break;
            }
        }
    }
    conflicts.into_iter().collect()
}

fn remove_file_and_prune_dirs(root: &Path, rel_path: &str) -> Result<(), String> {
    let target = root.join(rel_path);
    match fs::remove_file(&target) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("failed to remove {rel_path}: {e}")),
    }
    let mut current = target.parent();
    while let Some(dir) = current {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        match fs::remove_dir(dir) {
            Ok(()) => current = dir.parent(),
            Err(_) => break,
        }
    }
    Ok(())
}

fn current_head(dir: &Path) -> Result<String, String> {
    Ok(String::from_utf8_lossy(&git_stdout(dir, &["rev-parse", "HEAD"])?)
        .trim()
        .to_string())
}

fn resolve_snapshot_commit(stash_out: &std::process::Output, dir: &Path) -> Result<String, String> {
    if !stash_out.status.success() {
        let stderr = String::from_utf8_lossy(&stash_out.stderr).trim().to_string();
        let code = stash_out
            .status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".to_string());
        return if stderr.is_empty() {
            Err(format!("git stash create failed with exit {code}"))
        } else {
            Err(format!("git stash create failed (exit {code}): {stderr}"))
        };
    }
    let s = String::from_utf8_lossy(&stash_out.stdout).trim().to_string();
    if s.is_empty() {
        current_head(dir)
    } else {
        Ok(s)
    }
}

/// Creates a lightweight git snapshot ref under `refs/kova-checkpoints/<id>`
/// without polluting the branch's commit log.
///
/// Captures staged and unstaged **tracked** changes across the entire
/// repository root (even when invoked from a subdirectory). Exact requested
/// label and save timestamp are stored in a sidecar JSON file under
/// `<git-common-dir>/kova-checkpoints/<id>.json` so clean snapshots preserve
/// their real metadata. Untracked files are not included in the snapshot.
#[tauri::command]
pub async fn checkpoint_save(label: Option<String>, repo_cwd: Option<String>) -> Result<CheckpointInfo, String> {
    crate::util::run_blocking(move || checkpoint_save_blocking(label, repo_cwd)).await
}

pub fn checkpoint_save_blocking(label: Option<String>, repo_cwd: Option<String>) -> Result<CheckpointInfo, String> {
    let _guard = CHECKPOINT_MUTATION.lock().map_err(|_| "checkpoint lock poisoned")?;
    let dir = resolve_git_dir(repo_cwd)?;
    let root = repo_root(&dir)?;
    let meta_dir = metadata_dir(&root)?;
    let ts = now_epoch_ms();
    let seq = CP_SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!("cp-{ts}-{seq}");
    let clean_label: String = label
        .unwrap_or_else(|| "snapshot".to_string())
        .trim()
        .chars()
        .take(80)
        .collect();

    // `git stash create` captures staged + unstaged tracked edits as a dangling commit
    // without modifying the working tree or stash list. Only fall back to HEAD when
    // the command succeeds with empty stdout (clean tracked working tree).
    let stash_out = no_window(Command::new("git"))
        .args(["stash", "create", &clean_label])
        .current_dir(&root)
        .output()
        .map_err(|e| format!("git stash create failed: {e}"))?;
    let commit = resolve_snapshot_commit(&stash_out, &root)?;

    let ref_name = format!("{REF_PREFIX}{id}");
    git_stdout(&root, &["update-ref", &ref_name, &commit])?;

    let meta = CheckpointMeta {
        label: clean_label.clone(),
        created_at: ts,
        commit: commit.clone(),
    };
    write_checkpoint_meta(&meta_dir, &id, &meta)?;

    crate::audit::record_event(
        "checkpoint",
        "save",
        "system",
        json!({ "id": id, "label": clean_label, "commit": commit }),
    );
    Ok(CheckpointInfo {
        id,
        commit,
        label: clean_label,
        created_at: ts,
    })
}

/// Lists saved checkpoints newest-first.
///
/// Uses the sidecar metadata written by `checkpoint_save` when present so
/// requested labels and actual save timestamps are preserved even for clean
/// snapshots pointing to `HEAD`. Falls back to commit subject/date for legacy
/// refs without sidecar metadata.
#[tauri::command]
pub async fn checkpoint_list(repo_cwd: Option<String>) -> Result<Vec<CheckpointInfo>, String> {
    crate::util::run_blocking(move || checkpoint_list_blocking(repo_cwd)).await
}

pub fn checkpoint_list_blocking(repo_cwd: Option<String>) -> Result<Vec<CheckpointInfo>, String> {
    let dir = resolve_git_dir(repo_cwd)?;
    let root = repo_root(&dir)?;
    let meta_dir = metadata_dir(&root)?;
    let out = git_stdout(
        &root,
        &[
            "for-each-ref",
            "--format=%(refname)|%(objectname)|%(creatordate:unix)|%(contents:subject)",
            REF_PREFIX,
        ],
    )?;
    let mut items = Vec::new();
    for line in String::from_utf8_lossy(&out).lines() {
        let mut parts = line.splitn(4, '|');
        let ref_short = parts.next().unwrap_or("").trim_start_matches(REF_PREFIX);
        let commit = parts.next().unwrap_or("");
        let unix_s = parts.next().unwrap_or("0").parse::<u64>().unwrap_or(0);
        let subj = parts.next().unwrap_or("snapshot");
        if !ref_short.is_empty() && !commit.is_empty() {
            let (label, created_at) = match read_checkpoint_meta(&meta_dir, ref_short) {
                Some(meta) => (meta.label, meta.created_at),
                None => (subj.to_string(), unix_s * 1000),
            };
            items.push(CheckpointInfo {
                id: ref_short.to_string(),
                commit: commit.to_string(),
                label,
                created_at,
            });
        }
    }
    items.sort_by(|a, b| (b.created_at, &b.id).cmp(&(a.created_at, &a.id)));
    Ok(items)
}

/// Restores the repository root's tracked working tree **and index** to the
/// exact tree stored in checkpoint `id`.
///
/// Explicit semantics:
/// - **Repo-root scope:** always operates on `git rev-parse --show-toplevel`,
///   so calling from a subdirectory restores the entire repository consistently.
/// - **Fail-closed untracked safety:** before changing any file or index entry,
///   checks every untracked path (including ignored files) against the snapshot
///   tree for exact matches and file/directory conflicts in both directions.
///   If any conflict exists, returns an error without modifying the repo.
/// - **Index reset:** explicitly runs `git read-tree --reset <ref>`, replacing
///   the staged index state with the snapshot tree.
/// - **Tracked removals:** removes tracked files added since the snapshot and
///   prunes emptied parent directories up to the repository root.
/// - **Untracked preservation:** non-conflicting untracked files are untouched.
/// - **Branch safety:** `HEAD` and branch commit history are not moved.
#[tauri::command]
pub async fn checkpoint_restore(id: String, repo_cwd: Option<String>) -> Result<String, String> {
    crate::util::run_blocking(move || checkpoint_restore_blocking(id, repo_cwd)).await
}

pub fn checkpoint_restore_blocking(id: String, repo_cwd: Option<String>) -> Result<String, String> {
    let _guard = CHECKPOINT_MUTATION.lock().map_err(|_| "checkpoint lock poisoned")?;
    if !valid_cp_id(&id) {
        return Err("invalid checkpoint id".to_string());
    }
    let dir = resolve_git_dir(repo_cwd)?;
    let root = repo_root(&dir)?;
    let ref_name = format!("{REF_PREFIX}{id}");

    // Ensure checkpoint ref exists before touching anything.
    git_stdout(&root, &["rev-parse", "--verify", &ref_name])?;

    let snapshot_paths = parse_nul_paths(&git_stdout(
        &root,
        &["ls-tree", "-r", "-z", "--name-only", &ref_name],
    )?);
    let untracked_paths = parse_nul_paths(&git_stdout(&root, &["ls-files", "--others", "-z"])?);

    let conflicts = find_untracked_conflicts(&root, &snapshot_paths, &untracked_paths);
    if !conflicts.is_empty() {
        return Err(format!(
            "checkpoint restore aborted: would overwrite untracked path(s): {}",
            conflicts.join(", ")
        ));
    }

    let snapshot_set: HashSet<&str> = snapshot_paths.iter().map(String::as_str).collect();
    let current_tracked = parse_nul_paths(&git_stdout(&root, &["ls-files", "-z"])?);
    for path in &current_tracked {
        if !snapshot_set.contains(path.as_str()) {
            remove_file_and_prune_dirs(&root, path)?;
        }
    }

    git_stdout(&root, &["read-tree", "--reset", &ref_name])?;
    git_stdout(&root, &["checkout-index", "-a", "-f"])?;

    crate::audit::record_event("checkpoint", "restore", "user", json!({ "id": id }));
    Ok(id)
}


// ---------------------------------------------------------------------------
// Diff summary for the replay view (Issue #250).
// ---------------------------------------------------------------------------

/// Maximum files returned in one diff summary.
const MAX_DIFF_FILES: usize = 500;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffFile {
    pub path: String,
    /// `added` | `modified` | `deleted` | `binary` | `typechange`
    pub status: String,
    pub added: i64,
    pub removed: i64,
}

/// What changed between checkpoint `id` and the current working tree.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiff {
    pub id: String,
    pub commit: String,
    pub files: Vec<CheckpointDiffFile>,
    pub insertions: i64,
    pub deletions: i64,
    /// Total changed files (may exceed `files.len()` when `truncated`).
    pub file_count: usize,
    pub truncated: bool,
    /// True when the working tree matches the checkpoint exactly.
    pub identical: bool,
}

fn diff_status_code(code: &str) -> String {
    match code.chars().next().unwrap_or('M') {
        'A' => "added".to_string(),
        'D' => "deleted".to_string(),
        'R' | 'C' => "renamed".to_string(),
        'T' => "typechange".to_string(),
        _ => "modified".to_string(),
    }
}

/// Summarises tracked changes between checkpoint `id` and the working tree
/// (staged + unstaged), for the replay/diff view (Issue #250).
///
/// Untracked files are **not** part of the diff: `checkpoint_restore` preserves
/// them, so they never differ from the snapshot's perspective.
#[tauri::command]
pub async fn checkpoint_diff(id: String, repo_cwd: Option<String>) -> Result<CheckpointDiff, String> {
    crate::util::run_blocking(move || checkpoint_diff_blocking(id, repo_cwd)).await
}

pub fn checkpoint_diff_blocking(id: String, repo_cwd: Option<String>) -> Result<CheckpointDiff, String> {
    if !valid_cp_id(&id) {
        return Err("invalid checkpoint id".to_string());
    }
    let dir = resolve_git_dir(repo_cwd)?;
    let root = repo_root(&dir)?;
    let ref_name = format!("{REF_PREFIX}{id}");
    let commit =
        String::from_utf8_lossy(&git_stdout(&root, &["rev-parse", "--verify", &ref_name])?)
            .trim()
            .to_string();
    if commit.is_empty() {
        return Err(format!("checkpoint not found: {id}"));
    }

    // `-z` emits NUL-terminated records with raw path bytes: no quoting, no
    // C-style octal escapes, and leading/trailing spaces are preserved. The
    // line-oriented default format mangled Unicode and whitespace paths (#253).
    let numstat = git_stdout(&root, &["diff", "--numstat", "-z", "--no-renames", &commit, "--"])?;
    let name_status =
        git_stdout(&root, &["diff", "--name-status", "-z", "--no-renames", &commit, "--"])?;

    // `--name-status -z` alternates status and path, each NUL-terminated.
    let mut codes: HashMap<String, String> = HashMap::new();
    let fields: Vec<&[u8]> = name_status.split(|&b| b == 0).collect();
    let mut idx = 0;
    while idx + 1 < fields.len() {
        let status = String::from_utf8_lossy(fields[idx]);
        if !status.is_empty() {
            let path = String::from_utf8_lossy(fields[idx + 1]).into_owned();
            codes.insert(path, status.into_owned());
        }
        idx += 2;
    }

    let mut files: Vec<CheckpointDiffFile> = Vec::new();
    let mut insertions = 0i64;
    let mut deletions = 0i64;
    let mut file_count = 0usize;
    let mut truncated = false;

    for record in numstat.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let mut parts = text.splitn(3, '\t');
        let (Some(a), Some(r), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        // Path bytes are raw under `-z`: never trimmed, never unquoted. Only the
        // numeric fields are padded, and a filename may itself contain tabs.
        let binary = a.trim() == "-" || r.trim() == "-";
        let added = if binary { 0 } else { a.trim().parse::<i64>().unwrap_or(0) };
        let removed = if binary { 0 } else { r.trim().parse::<i64>().unwrap_or(0) };
        insertions = insertions.saturating_add(added);
        deletions = deletions.saturating_add(removed);
        file_count += 1;
        if files.len() >= MAX_DIFF_FILES {
            truncated = true;
            continue;
        }
        let status = if binary {
            "binary".to_string()
        } else {
            codes.get(path).map(|c| diff_status_code(c)).unwrap_or_else(|| {
                if added > 0 && removed > 0 {
                    "modified".to_string()
                } else if added > 0 {
                    "added".to_string()
                } else if removed > 0 {
                    "deleted".to_string()
                } else {
                    "modified".to_string()
                }
            })
        };
        files.push(CheckpointDiffFile { path: path.to_string(), status, added, removed });
    }

    Ok(CheckpointDiff {
        id,
        commit,
        files,
        insertions,
        deletions,
        file_count,
        truncated,
        identical: file_count == 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_temp_repo(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");
        let run = |args: &[&str]| {
            let status = no_window(Command::new("git"))
                .args(args)
                .current_dir(&dir)
                .status()
                .expect("git spawn");
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "test@kova.local"]);
        run(&["config", "user.name", "KOVA Test"]);
        // Keep test repos byte-stable on Windows even when global core.autocrlf is enabled.
        run(&["config", "core.autocrlf", "false"]);
        run(&["config", "core.eol", "lf"]);
        dir
    }

    fn git_run(dir: &Path, args: &[&str]) {
        let status = no_window(Command::new("git"))
            .args(args)
            .current_dir(dir)
            .status()
            .expect("git spawn");
        assert!(status.success(), "git {args:?} failed");
    }

    #[test]
    fn valid_cp_id_blocks_traversal() {
        assert!(valid_cp_id("cp-123-1"));
        assert!(!valid_cp_id("../bad"));
        assert!(!valid_cp_id("a/b"));
        assert!(!valid_cp_id(""));
    }

    #[test]
    fn find_untracked_conflicts_detects_exact_and_dir_file_collisions() {
        let snap = vec!["a".to_string(), "dir/file.txt".to_string(), "ok.txt".to_string()];
        let untracked = vec![
            "a/nested.txt".to_string(),
            "dir".to_string(),
            "ok.txt".to_string(),
            "keep.txt".to_string(),
        ];
        let conflicts = find_untracked_conflicts(Path::new("."), &snap, &untracked);
        assert_eq!(conflicts, vec!["a/nested.txt", "dir", "ok.txt"]);
    }

    #[test]
    fn checkpoint_save_list_and_restore_round_trip() {
        let dir = init_temp_repo("kova-cp-test");
        let file = dir.join("note.txt");
        fs::write(&file, "original\n").expect("write original");
        git_run(&dir, &["add", "note.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);

        let head = current_head(&dir).expect("head");
        fs::write(&file, "snapshot-state\n").expect("write snapshot");
        let untracked = dir.join("untracked.txt");
        fs::write(&untracked, "keep-me\n").expect("write untracked");

        let cp = checkpoint_save_blocking(Some("before-risky".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save checkpoint");
        assert_ne!(cp.commit, head, "modified tracked file must create a snapshot commit");
        let list = checkpoint_list_blocking(Some(dir.to_string_lossy().to_string())).expect("list");
        let listed = list.iter().find(|c| c.id == cp.id).expect("listed checkpoint");
        assert_eq!(listed.label, "before-risky");
        assert_eq!(listed.created_at, cp.created_at);

        fs::write(&file, "corrupted\n").expect("overwrite");
        checkpoint_restore_blocking(cp.id.clone(), Some(dir.to_string_lossy().to_string())).expect("restore");
        assert_eq!(fs::read_to_string(&file).expect("read restored"), "snapshot-state\n");
        assert_eq!(fs::read_to_string(&untracked).expect("read untracked"), "keep-me\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_save_clean_repo_snapshots_head_and_preserves_metadata() {
        let dir = init_temp_repo("kova-cp-clean");
        fs::write(dir.join("clean.txt"), "ok\n").expect("write");
        git_run(&dir, &["add", "clean.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "commit subject that differs"]);

        let head = current_head(&dir).expect("head");
        let cp = checkpoint_save_blocking(Some("clean-snap".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save clean checkpoint");
        assert_eq!(cp.commit, head, "clean repo should fall back to HEAD");

        let list = checkpoint_list_blocking(Some(dir.to_string_lossy().to_string())).expect("list");
        let listed = list.iter().find(|c| c.id == cp.id).expect("listed clean checkpoint");
        assert_eq!(listed.label, "clean-snap");
        assert_eq!(listed.created_at, cp.created_at);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_restore_aborts_on_untracked_file_collision() {
        let dir = init_temp_repo("kova-cp-collision-file");
        let note = dir.join("note.txt");
        let tracked = dir.join("target.txt");
        fs::write(&note, "v1\n").expect("write");
        fs::write(&tracked, "snap-target\n").expect("write");
        git_run(&dir, &["add", "note.txt", "target.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);

        let cp = checkpoint_save_blocking(Some("snap".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Untrack target.txt and replace it with an untracked file on disk.
        git_run(&dir, &["rm", "--cached", "target.txt"]);
        fs::write(&tracked, "untracked-do-not-lose\n").expect("write untracked");
        fs::write(&note, "modified-after\n").expect("modify note");
        git_run(&dir, &["add", "note.txt"]);

        let err = checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string()))
            .expect_err("restore must fail on untracked collision");
        assert!(err.contains("target.txt"), "unexpected err: {err}");
        assert_eq!(fs::read_to_string(&tracked).expect("read"), "untracked-do-not-lose\n");
        // Verify working tree and index were NOT modified before aborting.
        assert_eq!(fs::read_to_string(&note).expect("read note"), "modified-after\n");
        let staged = String::from_utf8_lossy(&git_stdout(&dir, &["diff", "--cached", "--name-only"]).expect("diff"))
            .trim()
            .to_string();
        assert!(staged.contains("note.txt"), "index should remain intact: {staged}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_restore_aborts_on_file_dir_conflicts_both_directions() {
        // Direction 1: snapshot has `sub/child.txt`, working tree has untracked file `sub`.
        let dir1 = init_temp_repo("kova-cp-conflict-parent");
        fs::create_dir_all(dir1.join("sub")).expect("mkdir");
        fs::write(dir1.join("sub/child.txt"), "snap\n").expect("write");
        git_run(&dir1, &["add", "sub/child.txt"]);
        git_run(&dir1, &["commit", "-q", "-m", "initial"]);
        let cp1 = checkpoint_save_blocking(Some("s1".into()), Some(dir1.to_string_lossy().to_string())).expect("save");
        git_run(&dir1, &["rm", "--cached", "sub/child.txt"]);
        fs::remove_dir_all(dir1.join("sub")).expect("rm sub dir");
        fs::write(dir1.join("sub"), "untracked-file-blocking-dir\n").expect("write sub file");
        let err1 = checkpoint_restore_blocking(cp1.id, Some(dir1.to_string_lossy().to_string()))
            .expect_err("must block parent-file conflict");
        assert!(err1.contains("sub"), "unexpected err1: {err1}");
        assert_eq!(
            fs::read_to_string(dir1.join("sub")).expect("read"),
            "untracked-file-blocking-dir\n"
        );
        let _ = fs::remove_dir_all(&dir1);

        // Direction 2: snapshot has file `item`, working tree has untracked `item/nested.txt`.
        let dir2 = init_temp_repo("kova-cp-conflict-child");
        fs::write(dir2.join("item"), "snap-file\n").expect("write");
        git_run(&dir2, &["add", "item"]);
        git_run(&dir2, &["commit", "-q", "-m", "initial"]);
        let cp2 = checkpoint_save_blocking(Some("s2".into()), Some(dir2.to_string_lossy().to_string())).expect("save");
        git_run(&dir2, &["rm", "--cached", "item"]);
        fs::remove_file(dir2.join("item")).expect("rm item");
        fs::create_dir_all(dir2.join("item")).expect("mkdir item");
        fs::write(dir2.join("item/nested.txt"), "untracked-child\n").expect("write nested");
        let err2 = checkpoint_restore_blocking(cp2.id, Some(dir2.to_string_lossy().to_string()))
            .expect_err("must block child-dir conflict");
        assert!(err2.contains("item/nested.txt"), "unexpected err2: {err2}");
        assert_eq!(
            fs::read_to_string(dir2.join("item/nested.txt")).expect("read"),
            "untracked-child\n"
        );
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn checkpoint_restore_resets_index_and_removes_added_tracked_paths() {
        let dir = init_temp_repo("kova-cp-index-added");
        let note = dir.join("note.txt");
        fs::write(&note, "snap\n").expect("write");
        git_run(&dir, &["add", "note.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);

        let cp = checkpoint_save_blocking(Some("baseline".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Modify + stage note.txt, add + commit one file, add + stage another, leave untracked.
        fs::write(&note, "after\n").expect("write");
        let committed_added = dir.join("added_committed.txt");
        fs::write(&committed_added, "extra1\n").expect("write");
        git_run(&dir, &["add", "note.txt", "added_committed.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "later commit"]);

        let staged_dir = dir.join("newdir");
        fs::create_dir_all(&staged_dir).expect("mkdir");
        let staged_added = staged_dir.join("added_staged.txt");
        fs::write(&staged_added, "extra2\n").expect("write");
        git_run(&dir, &["add", "newdir/added_staged.txt"]);

        let untracked = dir.join("keep_untracked.txt");
        fs::write(&untracked, "safe\n").expect("write");

        checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string())).expect("restore");

        assert_eq!(fs::read_to_string(&note).expect("read"), "snap\n");
        assert!(!committed_added.exists(), "committed added file must be removed");
        assert!(!staged_added.exists(), "staged added file must be removed");
        assert!(!staged_dir.exists(), "empty parent dir must be pruned");
        assert_eq!(fs::read_to_string(&untracked).expect("read untracked"), "safe\n");

        // Index must explicitly match the snapshot tree (no staged diff against cp.commit).
        let diff = git_stdout(&dir, &["diff", "--cached", "--name-only", &cp.commit]).expect("diff");
        assert!(
            String::from_utf8_lossy(&diff).trim().is_empty(),
            "index must match snapshot tree exactly"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_works_from_repository_subdirectory() {
        let dir = init_temp_repo("kova-cp-subdir");
        let root_file = dir.join("root.txt");
        let sub_dir = dir.join("nested/sub");
        fs::create_dir_all(&sub_dir).expect("mkdir");
        let sub_file = sub_dir.join("child.txt");
        fs::write(&root_file, "root-snap\n").expect("write");
        fs::write(&sub_file, "child-snap\n").expect("write");
        git_run(&dir, &["add", "root.txt", "nested/sub/child.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);

        let sub_str = sub_dir.to_string_lossy().to_string();
        let cp = checkpoint_save_blocking(Some("from-sub".into()), Some(sub_str.clone())).expect("save");
        let list = checkpoint_list_blocking(Some(sub_str.clone())).expect("list");
        assert!(list.iter().any(|c| c.id == cp.id && c.label == "from-sub"));

        fs::write(&root_file, "root-changed\n").expect("write");
        fs::write(&sub_file, "child-changed\n").expect("write");
        checkpoint_restore_blocking(cp.id, Some(sub_str)).expect("restore");

        assert_eq!(fs::read_to_string(&root_file).expect("read root"), "root-snap\n");
        assert_eq!(fs::read_to_string(&sub_file).expect("read child"), "child-snap\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)] // std::os::unix::symlink does not exist on Windows
    fn checkpoint_restore_aborts_untracked_symlink_pointing_outside_repo() {
        use std::os::unix::fs::symlink;

        let dir = init_temp_repo("kova-cp-symlink-outside");
        let outside = dir.join("outside");
        fs::create_dir_all(&outside).expect("mkdir outside");
        let outside_file = outside.join("inside.txt");
        fs::write(&outside_file, "outside-secret\n").expect("write outside file");

        // Snapshot tracks a file named `linked`.
        fs::write(dir.join("linked"), "snap-linked\n").expect("write linked");
        git_run(&dir, &["add", "linked"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);
        let cp = checkpoint_save_blocking(Some("snap".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Replace tracked `linked` with an untracked symlink to a directory
        // OUTSIDE the repo.
        git_run(&dir, &["rm", "--cached", "linked"]);
        fs::remove_file(dir.join("linked")).expect("rm linked");
        symlink(&outside, dir.join("linked")).expect("symlink outside");

        // Outside file content before restore (must remain untouched).
        let before = fs::read_to_string(&outside_file).expect("read outside file");

        let err = checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string()))
            .expect_err("restore must abort on untracked symlink escaping repo");
        assert!(
            err.contains("linked"),
            "error must name the symlinked path: {err}"
        );

        // Invariants: symlink not followed, outside file untouched, repo not modified.
        assert_eq!(
            fs::read_to_string(&outside_file).expect("read outside file"),
            before,
            "outside file must remain untouched"
        );
        assert!(dir.join("linked").is_symlink(), "symlink must not be dereferenced");
        let note = dir.join("note.txt");
        if note.exists() {
            assert_eq!(
                fs::read_to_string(&note).expect("read note"),
                "untouched\n"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_diff_summarises_changes_since_snapshot() {
        let dir = init_temp_repo("kova-cp-diff");
        fs::write(dir.join("a.txt"), "one\ntwo\n").expect("write a");
        fs::write(dir.join("b.txt"), "keep\n").expect("write b");
        git_run(&dir, &["add", "-A"]);
        git_run(&dir, &["commit", "-q", "-m", "init"]);
        let cp = checkpoint_save_blocking(Some("base".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Nothing changed yet: an empty, identical diff.
        let clean =
            checkpoint_diff_blocking(cp.id.clone(), Some(dir.to_string_lossy().to_string())).expect("diff");
        assert!(clean.identical, "fresh checkpoint must be identical");
        assert_eq!(clean.file_count, 0);

        // One edit, one deletion, one new tracked file.
        fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").expect("edit a");
        fs::remove_file(dir.join("b.txt")).expect("rm b");
        fs::write(dir.join("c.txt"), "new\n").expect("write c");
        git_run(&dir, &["add", "-A"]);

        let d = checkpoint_diff_blocking(cp.id.clone(), Some(dir.to_string_lossy().to_string()))
            .expect("diff");
        assert_eq!(d.id, cp.id);
        assert_eq!(d.commit, cp.commit);
        assert!(!d.identical);
        assert_eq!(d.file_count, 3, "one edited, one deleted, one added");
        assert_eq!(d.insertions, 2, "a.txt +1 line, c.txt +1 line");
        assert_eq!(d.deletions, 1, "b.txt -1 line");
        assert!(!d.truncated);

        let by_path: HashMap<&str, &str> =
            d.files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(by_path.get("a.txt"), Some(&"modified"), "{by_path:?}");
        assert_eq!(by_path.get("b.txt"), Some(&"deleted"), "{by_path:?}");
        assert_eq!(by_path.get("c.txt"), Some(&"added"), "{by_path:?}");

        // Malformed and unknown ids fail closed.
        let cwd = Some(dir.to_string_lossy().to_string());
        assert!(checkpoint_diff_blocking("../evil".into(), cwd.clone()).is_err());
        assert!(checkpoint_diff_blocking("cp-no-such-checkpoint".into(), cwd).is_err());
    }

    #[test]
    fn checkpoint_diff_preserves_unicode_and_whitespace_paths() {
        let dir = init_temp_repo("kova-cp-diff-paths");
        // Non-ASCII names are C-quoted by git's default format and used to come
        // back as "r\303\251sum\303\251.txt" (Issue #253).
        let mut names: Vec<&str> = vec!["résumé.txt", "বাংলা.txt"];
        // Whitespace in filenames is Unix-only here: a tab (0x09) is a control
        // character and is not a legal Windows filename, and leading spaces are
        // mangled by parts of the Win32 layer.
        if cfg!(unix) {
            names.push(" leading.txt");
            names.push("tab\tname.txt");
        }
        names.push("plain.txt");

        for n in &names {
            fs::write(dir.join(*n), "v1\n").expect("write");
        }
        git_run(&dir, &["add", "-A"]);
        git_run(&dir, &["commit", "-q", "-m", "init"]);
        let cp = checkpoint_save_blocking(Some("base".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        for n in names.iter().filter(|n| **n != "plain.txt") {
            fs::write(dir.join(*n), "v2\n").expect("edit");
        }
        fs::remove_file(dir.join("plain.txt")).expect("rm");
        git_run(&dir, &["add", "-A"]);

        let d = checkpoint_diff_blocking(cp.id.clone(), Some(dir.to_string_lossy().to_string()))
            .expect("diff");
        assert_eq!(d.file_count, names.len(), "every edited file plus the deletion");
        let paths: Vec<&str> = d.files.iter().map(|f| f.path.as_str()).collect();
        for n in names.iter().filter(|n| **n != "plain.txt") {
            assert!(paths.contains(n), "path {n:?} came back mangled; got {paths:?}");
        }
        assert!(paths.contains(&"plain.txt"), "deleted plain.txt missing: {paths:?}");

        // Statuses still resolve when the key is a raw (possibly odd) path.
        let by_path: HashMap<&str, &str> =
            d.files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        if cfg!(unix) {
            assert_eq!(by_path.get(" leading.txt"), Some(&"modified"), "{by_path:?}");
        }
        assert_eq!(by_path.get("résumé.txt"), Some(&"modified"), "{by_path:?}");
        assert_eq!(by_path.get("plain.txt"), Some(&"deleted"), "{by_path:?}");
    }

    #[test]
    fn checkpoint_diff_caps_at_500_files_and_sets_truncated() {
        let dir = init_temp_repo("kova-cp-diff-cap");
        fs::write(dir.join("base.txt"), "init\n").expect("write base");
        git_run(&dir, &["add", "-A"]);
        git_run(&dir, &["commit", "-q", "-m", "init"]);
        let cp = checkpoint_save_blocking(Some("base".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");
        for i in 0..505 {
            fs::write(dir.join(format!("f_{i:03}.txt")), "x\n").expect("write");
        }
        git_run(&dir, &["add", "-A"]);
        let d = checkpoint_diff_blocking(cp.id, Some(dir.to_string_lossy().to_string())).expect("diff");
        assert_eq!(d.files.len(), MAX_DIFF_FILES);
        assert_eq!(d.file_count, 505);
        assert!(d.truncated);
    }

    #[test]
    fn checkpoint_restore_does_not_panic_on_read_only_tracked_file() {
        let dir = init_temp_repo("kova-cp-read-only");
        let ro = dir.join("ro.txt");
        fs::write(&ro, "snap-ro\n").expect("write ro");
        git_run(&dir, &["add", "ro.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);
        let cp = checkpoint_save_blocking(Some("baseline".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Make the tracked file read-only and modify it in the working tree.
        fs::write(&ro, "modified-ro\n").expect("modify ro");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            use std::fs::Permissions;
            fs::set_permissions(&ro, Permissions::from_mode(0o444)).expect("chmod 0444");
        }
        #[cfg(not(unix))]
        {
            // Windows has no 0o444, but Permissions::set_readonly is portable.
            let mut perms = ro.metadata().expect("stat").permissions();
            perms.set_readonly(true);
            fs::set_permissions(&ro, perms).expect("set readonly");
        }
        assert!(ro.metadata().expect("stat").permissions().readonly());

        // Restore must not panic and must not corrupt the repo.
        let res = checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string()));
        assert!(
            res.is_ok(),
            "restore must be a clean result, not a panic: {res:?}"
        );
        // On Linux checkout-index overwrites read-only tracked files; content
        // must equal the snapshot and the index must match the snapshot tree.
        assert_eq!(fs::read_to_string(&ro).expect("read ro"), "snap-ro\n");
        let diff = git_stdout(&dir, &["diff", "--cached", "--name-only", &cp.commit])
            .expect("diff");
        assert!(
            String::from_utf8_lossy(&diff).trim().is_empty(),
            "index must match snapshot tree exactly"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)] // premise is a case-sensitive filesystem; Windows is case-insensitive
    fn checkpoint_restore_preserves_case_only_rename_on_case_sensitive_fs() {
        let dir = init_temp_repo("kova-cp-case-only");
        fs::write(dir.join("foo.txt"), "snap-foo\n").expect("write foo");
        git_run(&dir, &["add", "foo.txt"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);
        let cp = checkpoint_save_blocking(Some("snap".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Untrack foo.txt, leave an untracked Foo.txt (case-only rename) on disk.
        git_run(&dir, &["rm", "--cached", "foo.txt"]);
        fs::remove_file(dir.join("foo.txt")).expect("rm foo");
        fs::write(dir.join("Foo.txt"), "keep-foo\n").expect("write Foo");

        let res = checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string()));
        assert!(
            res.is_ok(),
            "restore must not abort on case-only rename: {res:?}"
        );
        // foo.txt restored from snapshot; Foo.txt (untracked, non-conflicting)
        // preserved because the filesystem is case-sensitive.
        assert_eq!(
            fs::read_to_string(dir.join("foo.txt")).expect("read foo"),
            "snap-foo\n"
        );
        assert_eq!(
            fs::read_to_string(dir.join("Foo.txt")).expect("read Foo"),
            "keep-foo\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_restore_aborts_deeply_nested_untracked_under_snapshot_file() {
        let dir = init_temp_repo("kova-cp-deep-nested");
        fs::write(dir.join("item"), "snap-item\n").expect("write item");
        git_run(&dir, &["add", "item"]);
        git_run(&dir, &["commit", "-q", "-m", "initial"]);
        let cp = checkpoint_save_blocking(Some("snap".into()), Some(dir.to_string_lossy().to_string()))
            .expect("save");

        // Untrack `item`, replace with a deeply nested untracked dir
        // item/d1/.../d10/deep.txt at depth 10.
        git_run(&dir, &["rm", "--cached", "item"]);
        fs::remove_file(dir.join("item")).expect("rm item");
        let mut deep = dir.join("item");
        for i in 1..=10 {
            deep = deep.join(format!("d{i}"));
        }
        fs::create_dir_all(&deep).expect("mkdir deep");
        let deep_file = deep.join("deep.txt");
        fs::write(&deep_file, "deep-untracked\n").expect("write deep");

        let err = checkpoint_restore_blocking(cp.id, Some(dir.to_string_lossy().to_string()))
            .expect_err("restore must abort on nested untracked under snapshot file");
        assert!(err.contains("item/d1"), "unexpected err: {err}");
        // Untracked deep file must be preserved (restore aborted before touching).
        assert_eq!(
            fs::read_to_string(&deep_file).expect("read deep"),
            "deep-untracked\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_save_errors_when_git_stash_create_fails() {
        // Non-zero git exit with empty stdout MUST error instead of falling back to HEAD.
        let fake_fail = no_window(Command::new("git"))
            .args(["rev-parse", "--verify", "refs/kova/no-such-ref"])
            .output()
            .expect("git spawn");
        assert!(!fake_fail.status.success(), "expected git to fail");
        assert!(fake_fail.stdout.is_empty(), "expected empty stdout");
        let err = resolve_snapshot_commit(&fake_fail, Path::new("."))
            .expect_err("non-zero git stash create must return Err");
        assert!(err.contains("git stash create failed"), "unexpected error: {err}");

        // Real repository with an invalid/missing git dir fails checkpoint_save directly.
        let dir = std::env::temp_dir().join(format!("kova-cp-fail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");
        let res = checkpoint_save_blocking(Some("bad-repo".into()), Some(dir.to_string_lossy().to_string()));
        assert!(res.is_err(), "checkpoint_save outside git repo must fail");
        let _ = fs::remove_dir_all(&dir);
    }
}
