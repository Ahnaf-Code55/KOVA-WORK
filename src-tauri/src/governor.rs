//! Harness Governor: per-agent circuit breaker, persistent Harness²-style
//! experience reflections, budget enforcement, and local CLI readiness checks.

use crate::util::{
    hive_root, now_epoch_ms, read_json_capped, require_json_object, required_json_field,
    write_json_atomic,
};
use std::io::Read;
use std::path::Path;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::State;

const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_MAX_FAILURES: u32 = 3;
const DEFAULT_COOLDOWN_MS: u64 = 120_000;
const MAX_REFLECTIONS: usize = 200;
const CLI_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const CLI_PROBE_MAX_BYTES: usize = 4 * 1024;
const DEFAULT_HALF_OPEN_LEASE_MS: u64 = 120_000;
static REFLECT_SEQ: AtomicU64 = AtomicU64::new(1);
static BREAKER_FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static HALF_OPEN_LEASES: OnceLock<Mutex<BTreeMap<String, u64>>> = OnceLock::new();

fn breaker_file_lock() -> std::sync::MutexGuard<'static, ()> {
    BREAKER_FILE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn half_open_leases() -> std::sync::MutexGuard<'static, BTreeMap<String, u64>> {
    HALF_OPEN_LEASES
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn canonical_breaker_id(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

#[derive(Default)]
pub struct GovernorLock(Mutex<()>);

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

// ---------------------------------------------------------------------------
// 1. Per-Agent Circuit Breaker
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BreakerState {
    Closed,
    Open,
    HalfOpen,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentBreaker {
    pub agent_id: String,
    pub state: BreakerState,
    pub consecutive_failures: u32,
    pub max_failures: u32,
    pub opened_at_ms: Option<u64>,
    pub cooldown_ms: u64,
    pub updated_at_ms: u64,
}

fn effective_opened_at_ms(b: &AgentBreaker) -> u64 {
    b.opened_at_ms.unwrap_or(b.updated_at_ms)
}

fn eval_effective_state(b: &AgentBreaker, now: u64) -> BreakerState {
    match b.state {
        BreakerState::Open => {
            let opened = effective_opened_at_ms(b);
            if now.saturating_sub(opened) >= b.cooldown_ms {
                return BreakerState::HalfOpen;
            }
            BreakerState::Open
        }
        ref other => other.clone(),
    }
}

fn apply_outcome(
    existing: Option<AgentBreaker>,
    agent_id: &str,
    ok: bool,
    max_failures: u32,
    cooldown_ms: u64,
    now: u64,
) -> (AgentBreaker, Option<&'static str>) {
    let canonical = canonical_breaker_id(agent_id);
    let had_existing = existing.is_some();
    let mut b = existing.unwrap_or(AgentBreaker {
        agent_id: canonical.clone(),
        state: BreakerState::Closed,
        consecutive_failures: 0,
        max_failures: max_failures.clamp(1, 20),
        opened_at_ms: None,
        cooldown_ms: cooldown_ms.clamp(1_000, 3_600_000),
        updated_at_ms: now,
    });
    b.agent_id = canonical;
    if !had_existing {
        b.max_failures = max_failures.clamp(1, 20);
        b.cooldown_ms = cooldown_ms.clamp(1_000, 3_600_000);
    } else {
        b.max_failures = b.max_failures.clamp(1, 20);
        b.cooldown_ms = b.cooldown_ms.clamp(1_000, 3_600_000);
    }
    b.updated_at_ms = now;

    let eff = eval_effective_state(&b, now);
    if ok {
        // A success before the cooldown elapsed must not clear a tripped breaker
        // (otherwise an agent can flip fail->ok during cooldown and bypass it).
        let pre_cooldown_open = matches!(b.state, BreakerState::Open)
            && now < effective_opened_at_ms(&b).saturating_add(b.cooldown_ms);
        if pre_cooldown_open {
            // Preserve a concrete opened_at_ms if legacy state omitted it.
            if b.opened_at_ms.is_none() {
                b.opened_at_ms = Some(effective_opened_at_ms(&b));
            }
            return (b, None);
        }
        let recovered = matches!(eff, BreakerState::Open | BreakerState::HalfOpen);
        b.state = BreakerState::Closed;
        b.consecutive_failures = 0;
        b.opened_at_ms = None;
        return (b, if recovered { Some("breaker_recovered") } else { None });
    }

    if matches!(eff, BreakerState::Open) {
        // In-flight failures arriving while already Open during cooldown must NOT
        // reset opened_at_ms (prevents indefinite lockout extension).
        b.consecutive_failures = b.consecutive_failures.saturating_add(1).min(b.max_failures);
        if b.opened_at_ms.is_none() {
            b.opened_at_ms = Some(effective_opened_at_ms(&b));
        }
        return (b, None);
    }

    b.consecutive_failures = b.consecutive_failures.saturating_add(1);
    if matches!(eff, BreakerState::HalfOpen) || b.consecutive_failures >= b.max_failures {
        let newly_opened = !matches!(b.state, BreakerState::Open);
        b.state = BreakerState::Open;
        b.opened_at_ms = Some(now);
        b.consecutive_failures = b.consecutive_failures.min(b.max_failures);
        (b, if newly_opened { Some("breaker_tripped") } else { None })
    } else {
        b.state = BreakerState::Closed;
        (b, None)
    }
}

fn parse_breakers_value(
    val: &serde_json::Value,
    path: &Path,
) -> Result<BTreeMap<String, AgentBreaker>, String> {
    let map = required_json_field(val, path, "breakers")?;
    serde_json::from_value(map).map_err(|e| format!("corrupt breakers.json: {e}"))
}

fn read_breakers() -> Result<BTreeMap<String, AgentBreaker>, String> {
    let path = hive_root()?.join("breakers.json");
    let val = read_json_capped(&path, MAX_JSON_BYTES, json!({ "breakers": {} }))?;
    parse_breakers_value(&val, &path)
}

fn write_breakers(map: &BTreeMap<String, AgentBreaker>) -> Result<(), String> {
    let path = hive_root()?.join("breakers.json");
    write_json_atomic(&path, &json!({ "breakers": map }), MAX_JSON_BYTES)
}

fn find_breaker_key_case_insensitive(
    map: &BTreeMap<String, AgentBreaker>,
    canonical_id: &str,
) -> Option<String> {
    if map.contains_key(canonical_id) {
        return Some(canonical_id.to_string());
    }
    map.keys()
        .find(|k| canonical_breaker_id(k) == canonical_id)
        .cloned()
}

fn eval_cooldown_secs_from_map(
    map: &BTreeMap<String, AgentBreaker>,
    canonical_id: &str,
    now: u64,
) -> Option<(BreakerState, Option<u64>)> {
    let key = find_breaker_key_case_insensitive(map, canonical_id)?;
    let b = map.get(&key)?;
    let eff = eval_effective_state(b, now);
    if eff != BreakerState::Open {
        return Some((eff, None));
    }
    let opened = effective_opened_at_ms(b);
    let remain_ms = opened.saturating_add(b.cooldown_ms).saturating_sub(now);
    Some((eff, Some(remain_ms.div_ceil(1000).max(1))))
}

fn try_acquire_half_open_lease_in_memory(
    leases: &mut BTreeMap<String, u64>,
    canonical_id: &str,
    now: u64,
    lease_ms: u64,
) -> Option<u64> {
    if let Some(&expires_at) = leases.get(canonical_id) {
        if now < expires_at {
            return Some(expires_at.saturating_sub(now).div_ceil(1000).max(1));
        }
    }
    leases.insert(canonical_id.to_string(), now.saturating_add(lease_ms.clamp(1_000, 3_600_000)));
    None
}

/// Returns canonical lowercase IDs of agents/providers whose circuit breaker is currently `open`.
/// Used by `router.rs` to automatically fail over to healthy providers.
pub fn open_breaker_ids() -> Vec<String> {
    let _file_guard = breaker_file_lock();
    let Ok(map) = read_breakers() else {
        return Vec::new();
    };
    let now = now_epoch_ms();
    let mut ids: Vec<String> = map
        .into_values()
        .filter(|b| eval_effective_state(b, now) == BreakerState::Open)
        .map(|b| canonical_breaker_id(&b.agent_id))
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Returns remaining cooldown seconds if `agent_id`'s circuit breaker is currently `open`.
pub fn open_breaker_cooldown_secs(agent_id: &str) -> Option<u64> {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return None;
    }
    let _file_guard = breaker_file_lock();
    let map = read_breakers().ok()?;
    let now = now_epoch_ms();
    eval_cooldown_secs_from_map(&map, &canonical, now).and_then(|(_, secs)| secs)
}

/// Atomically checks breaker state and acquires a single-probe lease when `HalfOpen`
/// so concurrent callers cannot stampede a recovering provider.
/// Returns `Ok(true)` if caller holds a HalfOpen probe lease (must call `release_breaker_probe`
/// if it exits without calling `record_breaker_internal`), `Ok(false)` if breaker is Closed,
/// or `Err(remaining_secs)` if blocked by Open cooldown or an active HalfOpen probe.
pub fn try_acquire_breaker_slot(agent_id: &str, lease_ms: Option<u64>) -> Result<bool, u64> {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return Ok(false);
    }
    let _file_guard = breaker_file_lock();
    let Ok(map) = read_breakers() else {
        return Ok(false);
    };
    let now = now_epoch_ms();
    let Some((eff, cooldown)) = eval_cooldown_secs_from_map(&map, &canonical, now) else {
        return Ok(false);
    };
    match eff {
        BreakerState::Closed => Ok(false),
        BreakerState::Open => Err(cooldown.unwrap_or(1)),
        BreakerState::HalfOpen => {
            let mut leases = half_open_leases();
            match try_acquire_half_open_lease_in_memory(
                &mut leases,
                &canonical,
                now,
                lease_ms.unwrap_or(DEFAULT_HALF_OPEN_LEASE_MS),
            ) {
                None => Ok(true),
                Some(remain_secs) => Err(remain_secs),
            }
        }
    }
}

/// Releases an in-flight `HalfOpen` probe lease (e.g., if a run was cancelled before reporting).
pub fn release_breaker_probe(agent_id: &str) {
    let canonical = canonical_breaker_id(agent_id);
    if canonical.is_empty() {
        return;
    }
    let mut leases = half_open_leases();
    leases.remove(&canonical);
}

#[tauri::command]
pub fn harness_breaker_status(
    lock: State<'_, GovernorLock>,
    agent_id: Option<String>,
) -> Result<Vec<AgentBreaker>, String> {
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = breaker_file_lock();
    let now = now_epoch_ms();
    let map = read_breakers()?;
    let filter = agent_id
        .map(|s| canonical_breaker_id(&s))
        .filter(|s| !s.is_empty());
    Ok(map
        .into_values()
        .filter(|b| {
            filter
                .as_deref()
                .is_none_or(|id| canonical_breaker_id(&b.agent_id) == id)
        })
        .map(|mut b| {
            b.agent_id = canonical_breaker_id(&b.agent_id);
            b.state = eval_effective_state(&b, now);
            b
        })
        .collect())
}

/// Shared Rust helper so both Tauri IPC and `runner.rs` update the circuit breaker atomically.
pub fn record_breaker_internal(
    agent_id: &str,
    ok: bool,
    max_failures: Option<u32>,
    cooldown_ms: Option<u64>,
) -> Result<AgentBreaker, String> {
    let canonical = canonical_breaker_id(agent_id);
    if !valid_id(&canonical) {
        return Err("invalid agent_id".to_string());
    }
    let (updated, event_kind) = {
        let _file_guard = breaker_file_lock();
        let mut map = read_breakers()?;
        let existing = find_breaker_key_case_insensitive(&map, &canonical)
            .and_then(|k| map.remove(&k));
        let (updated, event_kind) = apply_outcome(
            existing,
            &canonical,
            ok,
            max_failures.unwrap_or(DEFAULT_MAX_FAILURES),
            cooldown_ms.unwrap_or(DEFAULT_COOLDOWN_MS),
            now_epoch_ms(),
        );
        map.insert(canonical.clone(), updated.clone());
        write_breakers(&map)?;
        half_open_leases().remove(&canonical);
        (updated, event_kind)
    };
    if let Some(ev) = event_kind {
        crate::events::publish(
            ev,
            &canonical,
            json!({
                "agentId": canonical,
                "state": updated.state,
                "consecutiveFailures": updated.consecutive_failures,
            }),
        );
        crate::audit::record_event(
            "governor",
            ev,
            &canonical,
            json!({ "consecutiveFailures": updated.consecutive_failures }),
        );
    }
    Ok(updated)
}

#[tauri::command]
pub fn harness_breaker_record(
    lock: State<'_, GovernorLock>,
    agent_id: String,
    ok: bool,
    max_failures: Option<u32>,
    cooldown_ms: Option<u64>,
) -> Result<AgentBreaker, String> {
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    record_breaker_internal(&agent_id, ok, max_failures, cooldown_ms)
}

#[tauri::command]
pub fn harness_breaker_reset(
    lock: State<'_, GovernorLock>,
    agent_id: String,
) -> Result<bool, String> {
    let canonical = canonical_breaker_id(&agent_id);
    if !valid_id(&canonical) {
        return Err("invalid agent_id".to_string());
    }
    let _g = lock.0.lock().unwrap_or_else(|e| e.into_inner());
    let _file_guard = breaker_file_lock();
    let mut map = read_breakers()?;
    let matching_keys: Vec<String> = map
        .keys()
        .filter(|k| canonical_breaker_id(k) == canonical)
        .cloned()
        .collect();
    let mut removed = false;
    for k in matching_keys {
        removed |= map.remove(&k).is_some();
    }
    if removed {
        write_breakers(&map)?;
    }
    half_open_leases().remove(&canonical);
    Ok(removed)
}

// ---------------------------------------------------------------------------
// 2. Harness² Experience Reflections (compact persistent lessons)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReflectionEntry {
    pub id: String,
    pub task_id: String,
    pub agent_id: String,
    pub domain: String,
    pub outcome: String,
    pub lesson: String,
    pub created_at: u64,
}

fn parse_reflections_value(
    val: &serde_json::Value,
    path: &Path,
) -> Result<Vec<ReflectionEntry>, String> {
    let arr = required_json_field(val, path, "reflections")?;
    serde_json::from_value(arr).map_err(|e| format!("corrupt reflections.json: {e}"))
}

fn read_reflections() -> Result<Vec<ReflectionEntry>, String> {
    let path = hive_root()?.join("reflections.json");
    let val = read_json_capped(&path, MAX_JSON_BYTES, json!({ "reflections": [] }))?;
    parse_reflections_value(&val, &path)
}

fn write_reflections(list: &[ReflectionEntry]) -> Result<(), String> {
    let path = hive_root()?.join("reflections.json");
    write_json_atomic(&path, &json!({ "reflections": list }), MAX_JSON_BYTES)
}

/// Corpus-aware BM25 scoring (`k1 = 1.5, b = 0.75`) so rare technical terms
/// (like `refname`, `E0425`, `CORS`) decisively outrank generic words (`fix`, `error`).
fn bm25_score_reflection(
    doc_text: &str,
    full_query: &str,
    query_tokens: &[String],
    idf_map: &std::collections::HashMap<String, f64>,
    avg_dl: f64,
) -> f64 {
    if query_tokens.is_empty() {
        return 1.0;
    }
    let words: Vec<&str> = doc_text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|t| t.len() >= 2)
        .collect();
    let dl = words.len().max(1) as f64;
    let k1 = 1.5_f64;
    let b = 0.75_f64;

    let mut score = if doc_text.contains(full_query) { 2.5 } else { 0.0 };
    for tok in query_tokens {
        let tf = words.iter().filter(|w| **w == tok.as_str()).count() as f64;
        if tf > 0.0 {
            let idf = idf_map.get(tok).copied().unwrap_or(1.0);
            let denom = tf + k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
            score += idf * ((tf * (k1 + 1.0)) / denom);
        } else if doc_text.contains(tok.as_str()) {
            // Partial substring fallback for hyphenated identifiers.
            score += idf_map.get(tok).copied().unwrap_or(1.0) * 0.4;
        }
    }
    score
}

fn filter_reflections(
    list: Vec<ReflectionEntry>,
    query: Option<&str>,
    domain: Option<&str>,
    limit: usize,
) -> Vec<ReflectionEntry> {
    let q = query.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let d = domain.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let tokens: Vec<String> = q
        .as_deref()
        .map(|s| {
            let mut uniq = Vec::new();
            for t in s
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
                .filter(|t| t.len() >= 2)
            {
                let owned = t.to_string();
                if !uniq.contains(&owned) {
                    uniq.push(owned);
                }
            }
            uniq
        })
        .unwrap_or_default();

    let domain_filtered: Vec<(usize, ReflectionEntry)> = list
        .into_iter()
        .enumerate()
        .filter(|(_, r)| {
            d.as_deref()
                .is_none_or(|dom| r.domain.to_ascii_lowercase() == dom)
        })
        .collect();

    let Some(full) = q.as_deref() else {
        return domain_filtered
            .into_iter()
            .rev()
            .take(limit.clamp(1, 50))
            .map(|(_, r)| r)
            .collect();
    };

    let docs: Vec<String> = domain_filtered
        .iter()
        .map(|(_, r)| {
            format!("{} {} {}", r.lesson, r.domain, r.outcome).to_ascii_lowercase()
        })
        .collect();
    let n_docs = docs.len().max(1) as f64;
    let avg_dl = docs
        .iter()
        .map(|doc| {
            doc.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
                .filter(|t| t.len() >= 2)
                .count() as f64
        })
        .sum::<f64>()
        / n_docs;

    let mut idf_map = std::collections::HashMap::new();
    for tok in &tokens {
        let df = docs.iter().filter(|doc| doc.contains(tok.as_str())).count() as f64;
        let idf = ((n_docs - df + 0.5) / (df + 0.5) + 1.0).ln();
        idf_map.insert(tok.clone(), idf.max(0.1));
    }

    let mut scored: Vec<(f64, usize, ReflectionEntry)> = domain_filtered
        .into_iter()
        .zip(docs.iter())
        .filter_map(|((idx, r), doc)| {
            let s = bm25_score_reflection(doc, full, &tokens, &idf_map, avg_dl);
            if s > 0.0 {
                Some((s, idx, r))
            } else {
                None
            }
        })
        .collect();

    // Highest BM25 score first; break ties by newest entry (higher index).
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
    });
    scored
        .into_iter()
        .take(limit.clamp(1, 50))
        .map(|(_, _, r)| r)
        .collect()
}

/// Shared Rust helper usable from both Tauri IPC and the `ox-ctx` MCP binary.
pub fn add_reflection_internal(
    task_id: &str,
    agent_id: &str,
    domain: &str,
    outcome: &str,
    lesson: &str,
) -> Result<ReflectionEntry, String> {
    if !valid_id(task_id) || !valid_id(agent_id) {
        return Err("invalid task_id or agent_id".to_string());
    }
    let clean_lesson: String = lesson.trim().chars().take(500).collect();
    if clean_lesson.is_empty() {
        return Err("lesson is required".to_string());
    }
    let ts = now_epoch_ms();
    let seq = REFLECT_SEQ.fetch_add(1, Ordering::Relaxed);
    let entry = ReflectionEntry {
        id: format!("ref-{ts}-{seq}"),
        task_id: task_id.to_string(),
        agent_id: agent_id.to_string(),
        domain: domain.trim().chars().take(48).collect(),
        outcome: outcome.trim().chars().take(32).collect(),
        lesson: clean_lesson,
        created_at: ts,
    };
    let mut list = read_reflections()?;
    list.push(entry.clone());
    if list.len() > MAX_REFLECTIONS {
        let drop_n = list.len() - MAX_REFLECTIONS;
        list.drain(0..drop_n);
    }
    write_reflections(&list)?;
    Ok(entry)
}

/// Shared Rust helper usable from both Tauri IPC and the `ox-ctx` MCP binary.
pub fn search_reflections_internal(
    query: Option<&str>,
    domain: Option<&str>,
    limit: usize,
) -> Result<Vec<ReflectionEntry>, String> {
    let list = read_reflections()?;
    Ok(filter_reflections(list, query, domain, limit))
}

#[tauri::command]
pub fn harness_reflection_add(
    lock: State<'_, GovernorLock>,
    task_id: String,
    agent_id: String,
    domain: String,
    outcome: String,
    lesson: String,
) -> Result<ReflectionEntry, String> {
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    add_reflection_internal(&task_id, &agent_id, &domain, &outcome, &lesson)
}

#[tauri::command]
pub fn harness_reflection_search(
    lock: State<'_, GovernorLock>,
    query: Option<String>,
    domain: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<ReflectionEntry>, String> {
    let _g = lock.0.lock().map_err(|_| "governor lock poisoned")?;
    search_reflections_internal(query.as_deref(), domain.as_deref(), limit.unwrap_or(10))
}

// ---------------------------------------------------------------------------
// 3. Budget Enforcement Preflight
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BudgetCheckResult {
    pub allowed: bool,
    pub status: &'static str,
    pub remaining_turns: i64,
    pub remaining_minutes: f64,
    pub remaining_cost_usd: f64,
    pub reason: String,
}

fn evaluate_budget(
    max_turns: i64,
    max_minutes: f64,
    max_cost_usd: f64,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
) -> BudgetCheckResult {
    let rem_turns = max_turns - used_turns;
    let rem_min = max_minutes - used_minutes;
    let rem_cost = max_cost_usd - used_cost_usd;

    if rem_turns <= 0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("turn budget exceeded ({used_turns}/{max_turns})"),
        };
    }
    if rem_min <= 0.0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("time budget exceeded ({used_minutes:.1}/{max_minutes:.1}m)"),
        };
    }
    if rem_cost <= 0.0 {
        return BudgetCheckResult {
            allowed: false,
            status: "exceeded",
            remaining_turns: rem_turns,
            remaining_minutes: rem_min,
            remaining_cost_usd: rem_cost,
            reason: format!("cost budget exceeded (${used_cost_usd:.2}/${max_cost_usd:.2})"),
        };
    }

    let warn = (rem_turns as f64 / max_turns.max(1) as f64) <= 0.2
        || (rem_min / max_minutes.max(0.1)) <= 0.2
        || (rem_cost / max_cost_usd.max(0.01)) <= 0.2;

    BudgetCheckResult {
        allowed: true,
        status: if warn { "warn" } else { "ok" },
        remaining_turns: rem_turns,
        remaining_minutes: rem_min,
        remaining_cost_usd: rem_cost,
        reason: if warn {
            "approaching budget limit (>=80% used)".to_string()
        } else {
            "within budget".to_string()
        },
    }
}

fn parse_budget_values(
    val: &serde_json::Value,
    path: &Path,
) -> Result<(i64, f64, f64), String> {
    let object = require_json_object(val, path)?;
    let max_turns = match object.get("maxTurns") {
        None => 40,
        Some(v) => v.as_i64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxTurns\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    let max_minutes = match object.get("maxMinutes") {
        None => 30.0,
        Some(v) => v.as_f64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxMinutes\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    let max_cost_usd = match object.get("maxCostUsd") {
        None => 5.0,
        Some(v) => v.as_f64().ok_or_else(|| {
            format!(
                "corrupt budgets.json: \"maxCostUsd\" must be a number (in {})",
                path.display()
            )
        })?,
    };
    Ok((max_turns, max_minutes, max_cost_usd))
}

#[tauri::command]
pub fn harness_budget_check(
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
) -> Result<BudgetCheckResult, String> {
    let path = hive_root()?.join("budgets.json");
    let val = read_json_capped(
        &path,
        MAX_JSON_BYTES,
        json!({ "maxTurns": 40, "maxMinutes": 30.0, "maxCostUsd": 5.0 }),
    )?;
    let (max_turns, max_minutes, max_cost_usd) = parse_budget_values(&val, &path)?;
    Ok(evaluate_budget(
        max_turns,
        max_minutes,
        max_cost_usd,
        used_turns.max(0),
        used_minutes.max(0.0),
        used_cost_usd.max(0.0),
    ))
}

// ---------------------------------------------------------------------------
// 4. Local Agent CLI Readiness Probe
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub name: &'static str,
    pub available: bool,
}

pub(crate) struct CapturedProcessOutput {
    pub status_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

fn spawn_capped_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    retain_bytes: usize,
    kill_bytes: usize,
    overflow_flag: Arc<AtomicBool>,
) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut retained = Vec::new();
        let mut total_read = 0usize;
        let mut truncated = false;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    total_read = total_read.saturating_add(n);
                    if retained.len() < retain_bytes {
                        let room = retain_bytes - retained.len();
                        let take = n.min(room);
                        retained.extend_from_slice(&buf[..take]);
                        if n > room {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                    if total_read > kill_bytes {
                        overflow_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send((retained, truncated));
    });
    rx
}

struct ActiveChildClearGuard<'a>(&'a Arc<Mutex<Option<Child>>>);

impl Drop for ActiveChildClearGuard<'_> {
    fn drop(&mut self) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = slot.take() {
            if matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// Runs a subprocess with a wall-clock timeout, cooperative cancel check,
/// killable `active_child` slot, and streaming capped stdout/stderr readers.
pub(crate) fn run_command_captured_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    retain_bytes: usize,
    kill_bytes: usize,
    cancelled: Option<&AtomicBool>,
    active_child: Option<&Arc<Mutex<Option<Child>>>>,
) -> Result<CapturedProcessOutput, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning process: {e}"))?;

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "Failed capturing process stdout".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "Failed capturing process stderr".to_string())?;

    let local_slot;
    let slot_ref = match active_child {
        Some(s) => s,
        None => {
            local_slot = Arc::new(Mutex::new(None));
            &local_slot
        }
    };
    {
        let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(child);
    }
    let _clear_guard = ActiveChildClearGuard(slot_ref);

    let overflow = Arc::new(AtomicBool::new(false));
    let stdout_rx = spawn_capped_pipe_reader(
        stdout_pipe,
        retain_bytes,
        kill_bytes,
        Arc::clone(&overflow),
    );
    let stderr_rx = spawn_capped_pipe_reader(
        stderr_pipe,
        retain_bytes,
        kill_bytes,
        Arc::clone(&overflow),
    );

    let deadline = Instant::now() + timeout;
    let status_code = loop {
        if cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            return Err("Run cancelled".into());
        }
        if overflow.load(Ordering::Relaxed) {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            return Err(format!(
                "Process output exceeded safety limit ({kill_bytes} bytes) and was terminated"
            ));
        }
        let exited = {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(st)) => {
                        let _ = slot.take();
                        Some(Ok(st.code()))
                    }
                    Ok(None) => None,
                    Err(e) => {
                        let _ = c.kill();
                        let _ = c.wait();
                        let _ = slot.take();
                        Some(Err(format!("Failed waiting on process: {e}")))
                    }
                },
                None => Some(Err("Process terminated unexpectedly".to_string())),
            }
        };
        if let Some(result) = exited {
            break result?;
        }
        if Instant::now() >= deadline {
            let mut slot = slot_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut c) = slot.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            return Err(format!(
                "Process timed out after {:.1}s",
                timeout.as_secs_f64()
            ));
        }
        thread::sleep(Duration::from_millis(20));
    };

    let (stdout, stdout_truncated) = stdout_rx
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();
    let (stderr, stderr_truncated) = stderr_rx
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();

    Ok(CapturedProcessOutput {
        status_code,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
    })
}

fn cli_available(bin: &str) -> bool {
    let mut cmd = Command::new(bin);
    cmd.arg("--version");
    run_command_captured_with_timeout(
        &mut cmd,
        CLI_PROBE_TIMEOUT,
        CLI_PROBE_MAX_BYTES,
        CLI_PROBE_MAX_BYTES * 8,
        None,
        None,
    )
    .is_ok()
}

// ---------------------------------------------------------------------------
// Contrastive Propose -> Probe -> Compose (inspired by google-research/harness2)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CandidateProbe {
    pub id: String,
    pub pass_rate_pct: f32,
    pub duration_ms: u64,
    pub cost_usd: f64,
    #[serde(default)]
    pub note: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ContrastiveDecision {
    pub winner_id: Option<String>,
    pub improved: bool,
    pub pass_rate_delta_pct: f32,
    pub cost_delta_usd: f64,
    pub reason: String,
}

/// Keeps a candidate ONLY when it strictly beats baseline pass rate (or ties
/// pass rate at meaningfully lower cost/duration). Regressions are always rejected.
#[tauri::command]
pub fn harness_contrastive_select(
    baseline: CandidateProbe,
    candidates: Vec<CandidateProbe>,
) -> ContrastiveDecision {
    let mut best: Option<&CandidateProbe> = None;
    for c in &candidates {
        if !c.pass_rate_pct.is_finite() || !c.cost_usd.is_finite() {
            continue;
        }
        let strictly_higher_pass = c.pass_rate_pct > baseline.pass_rate_pct + 0.01;
        let same_pass_cheaper = (c.pass_rate_pct - baseline.pass_rate_pct).abs() <= 0.01
            && (c.cost_usd + 1e-6 < baseline.cost_usd
                || ((c.cost_usd - baseline.cost_usd).abs() <= 1e-6
                    && c.duration_ms < baseline.duration_ms));
        if !strictly_higher_pass && !same_pass_cheaper {
            continue;
        }
        let replace = match best {
            None => true,
            Some(cur) => {
                c.pass_rate_pct > cur.pass_rate_pct + 0.01
                    || ((c.pass_rate_pct - cur.pass_rate_pct).abs() <= 0.01
                        && (c.cost_usd + 1e-6 < cur.cost_usd
                            || ((c.cost_usd - cur.cost_usd).abs() <= 1e-6
                                && c.duration_ms < cur.duration_ms)))
            }
        };
        if replace {
            best = Some(c);
        }
    }

    match best {
        Some(w) => ContrastiveDecision {
            winner_id: Some(w.id.clone()),
            improved: true,
            pass_rate_delta_pct: w.pass_rate_pct - baseline.pass_rate_pct,
            cost_delta_usd: w.cost_usd - baseline.cost_usd,
            reason: format!(
                "selected '{}' (pass delta {:+.1}%, cost delta {:+.4} USD)",
                w.id,
                w.pass_rate_pct - baseline.pass_rate_pct,
                w.cost_usd - baseline.cost_usd
            ),
        },
        None => ContrastiveDecision {
            winner_id: None,
            improved: false,
            pass_rate_delta_pct: 0.0,
            cost_delta_usd: 0.0,
            reason: "no candidate beat baseline; keeping baseline".to_string(),
        },
    }
}

#[tauri::command]
pub async fn harness_cli_status() -> Result<Vec<CliStatus>, String> {
    crate::util::run_blocking(|| Ok(harness_cli_status_blocking())).await
}

fn harness_cli_status_blocking() -> Vec<CliStatus> {
    ["claude", "codex", "gemini", "opencode", "git", "cargo", "node", "python3"]
        .into_iter()
        .map(|name| CliStatus {
            name,
            available: cli_available(name),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn circuit_breaker_trips_cools_down_and_recovers() {
        let (b1, ev1) = apply_outcome(None, "a1", false, 2, 10_000, 1_000);
        assert_eq!(b1.state, BreakerState::Closed);
        assert_eq!(b1.consecutive_failures, 1);
        assert_eq!(ev1, None);

        let (b2, ev2) = apply_outcome(Some(b1), "a1", false, 2, 10_000, 2_000);
        assert_eq!(b2.state, BreakerState::Open);
        assert_eq!(ev2, Some("breaker_tripped"));
        assert_eq!(eval_effective_state(&b2, 5_000), BreakerState::Open);
        assert_eq!(eval_effective_state(&b2, 12_001), BreakerState::HalfOpen);

        let (b3, ev3) = apply_outcome(Some(b2), "a1", true, 2, 10_000, 12_500);
        assert_eq!(b3.state, BreakerState::Closed);
        assert_eq!(b3.consecutive_failures, 0);
        assert_eq!(ev3, Some("breaker_recovered"));
    }

    #[test]
    fn reflection_filter_matches_domain_and_query() {
        let entries = vec![
            ReflectionEntry {
                id: "1".into(),
                task_id: "t1".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "win".into(),
                lesson: "Check git stash create exit status before falling back".into(),
                created_at: 1,
            },
            ReflectionEntry {
                id: "2".into(),
                task_id: "t2".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "win".into(),
                lesson: "Unrelated note about css padding".into(),
                created_at: 2,
            },
        ];
        let mut entries = entries;
        entries.push(ReflectionEntry {
            id: "3".into(),
            task_id: "t3".into(),
            agent_id: "a".into(),
            domain: "git".into(),
            outcome: "win".into(),
            lesson: "Check git stash create exit status before falling back".into(),
            created_at: 3,
        });
        let hits = filter_reflections(entries, Some("stash exit"), Some("rust"), 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
    }

    #[test]
    fn contrastive_select_rejects_regressions_and_picks_best_improvement() {
        let base = CandidateProbe {
            id: "base".into(),
            pass_rate_pct: 80.0,
            duration_ms: 1000,
            cost_usd: 0.20,
            note: String::new(),
        };
        let regress = CandidateProbe {
            id: "regress".into(),
            pass_rate_pct: 70.0,
            duration_ms: 200,
            cost_usd: 0.05,
            note: String::new(),
        };
        let better = CandidateProbe {
            id: "better".into(),
            pass_rate_pct: 90.0,
            duration_ms: 1200,
            cost_usd: 0.25,
            note: String::new(),
        };
        let dec = harness_contrastive_select(base.clone(), vec![regress.clone(), better]);
        assert!(dec.improved);
        assert_eq!(dec.winner_id.as_deref(), Some("better"));

        let no_win = harness_contrastive_select(base, vec![regress]);
        assert!(!no_win.improved);
        assert_eq!(no_win.winner_id, None);
    }

    #[test]
    fn reflection_filter_ranks_multi_token_matches_by_relevance() {
        let list = vec![
            ReflectionEntry {
                id: "1".into(),
                task_id: "t1".into(),
                agent_id: "a".into(),
                domain: "git".into(),
                outcome: "fixed".into(),
                lesson: "Use %(refname) instead of %(refname:short) for custom refs".into(),
                created_at: 1,
            },
            ReflectionEntry {
                id: "2".into(),
                task_id: "t2".into(),
                agent_id: "a".into(),
                domain: "rust".into(),
                outcome: "fixed".into(),
                lesson: "Pass secret-tool password via stdin".into(),
                created_at: 2,
            },
        ];
        let hits = filter_reflections(list, Some("refname"), Some("git"), 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
    }

    #[test]
    fn corrupt_json_shapes_fail_loudly_instead_of_resetting() {
        let path = Path::new("state.json");

        // Valid JSON, wrong root type: must error, never become empty defaults.
        for wrong in [json!([]), json!("oops"), json!(42), json!(null)] {
            assert!(parse_breakers_value(&wrong, path).is_err(), "breakers accepted {wrong}");
            assert!(parse_reflections_value(&wrong, path).is_err(), "reflections accepted {wrong}");
            assert!(parse_budget_values(&wrong, path).is_err(), "budgets accepted {wrong}");
        }

        // Present file with the wrapper key missing must error too.
        assert!(parse_breakers_value(&json!({}), path).is_err());
        assert!(parse_reflections_value(&json!({}), path).is_err());

        // Wrong field/container types inside a valid object must error.
        assert!(parse_breakers_value(&json!({ "breakers": [] }), path).is_err());
        assert!(parse_reflections_value(&json!({ "reflections": {} }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxTurns": "many" }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxMinutes": [] }), path).is_err());
        assert!(parse_budget_values(&json!({ "maxCostUsd": {} }), path).is_err());

        // Well-formed state still parses; missing budget fields keep defaults.
        assert!(parse_breakers_value(&json!({ "breakers": {} }), path).is_ok());
        assert!(parse_reflections_value(&json!({ "reflections": [] }), path).is_ok());
        assert_eq!(
            parse_budget_values(&json!({}), path).unwrap(),
            (40, 30.0, 5.0)
        );
        assert_eq!(
            parse_budget_values(
                &json!({ "maxTurns": 9, "maxMinutes": 12, "maxCostUsd": 2.5 }),
                path
            )
            .unwrap(),
            (9, 12.0, 2.5)
        );
    }

    #[test]
    fn budget_check_returns_ok_warn_and_exceeded() {
        let ok = evaluate_budget(40, 30.0, 5.0, 10, 5.0, 1.0);
        assert!(ok.allowed);
        assert_eq!(ok.status, "ok");

        let warn = evaluate_budget(40, 30.0, 5.0, 35, 5.0, 1.0);
        assert!(warn.allowed);
        assert_eq!(warn.status, "warn");

        let over = evaluate_budget(40, 30.0, 5.0, 40, 5.0, 1.0);
        assert!(!over.allowed);
        assert_eq!(over.status, "exceeded");
    }
}

#[cfg(test)]
mod spam_tests {
    use super::*;

    #[test]
    fn breaker_spam_cannot_skip_cooldown_or_get_stuck() {
        // Trip the breaker with 3 consecutive failures.
        let (b0, _) = apply_outcome(None, "spam", false, 3, 5_000, 1_000);
        let (b1, _) = apply_outcome(Some(b0), "spam", false, 3, 5_000, 2_000);
        let (b2, ev2) = apply_outcome(Some(b1), "spam", false, 3, 5_000, 3_000);
        assert_eq!(b2.state, BreakerState::Open);
        assert_eq!(ev2, Some("breaker_tripped"));
        let opened = b2.opened_at_ms.unwrap();

        // Spam alternating successes/failures during the cooldown window:
        // a pre-cooldown success must NOT recover the breaker.
        let mut b = b2;
        for i in 0..1_000u64 {
            let now = 4_000 + i; // still < opened + cooldown (8_000)
            let (next, ev) = apply_outcome(Some(b), "spam", i % 2 == 0, 3, 5_000, now);
            assert!(matches!(
                next.state,
                BreakerState::Closed | BreakerState::Open | BreakerState::HalfOpen
            ));
            assert_eq!(
                next.opened_at_ms.is_some(),
                matches!(next.state, BreakerState::Open),
                "opened_at_ms must be Some iff Open"
            );
            if i % 2 == 0 {
                assert_eq!(next.state, BreakerState::Open, "pre-cooldown success closed breaker");
                assert_eq!(ev, None, "pre-cooldown success emitted recovery");
            }
            b = next;
        }

        let last_opened = b.opened_at_ms.expect("still open before recovery");
        assert_eq!(last_opened, opened, "failures during cooldown must not reset opened_at_ms");
        let (b3, ev3) = apply_outcome(Some(b), "spam", true, 3, 5_000, last_opened + 5_000);
        assert_eq!(b3.state, BreakerState::Closed);
        assert_eq!(b3.consecutive_failures, 0);
        assert_eq!(ev3, Some("breaker_recovered"));
        assert_eq!(b3.opened_at_ms, None);

        // Long alternating spam: invariants hold every step, never stuck Open.
        let mut b = b3;
        for i in 0..10_000u64 {
            let now = 100_000 + i * 2;
            let (next, _) = apply_outcome(Some(b), "spam", i % 2 == 0, 3, 5_000, now);
            assert!(matches!(
                next.state,
                BreakerState::Closed | BreakerState::Open | BreakerState::HalfOpen
            ));
            assert!(next.consecutive_failures <= 3, "failures leaked: {}", next.consecutive_failures);
            assert_eq!(
                next.opened_at_ms.is_some(),
                matches!(next.state, BreakerState::Open)
            );
            b = next;
        }
        assert_ne!(b.state, BreakerState::Open, "stuck open after cooldown + success");
    }

    #[test]
    fn bm25_hits_10_of_10_committed_reflection_benchmark_cases() {
        // Issue #104: end-to-end Rust parity against evals/reflection_cases.json.
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../evals/reflection_cases.json");
        let raw = std::fs::read_to_string(&path).expect("read reflection_cases.json");
        let doc: serde_json::Value = serde_json::from_str(&raw).expect("parse reflection_cases.json");
        let cases = doc
            .get("cases")
            .and_then(|v| v.as_array())
            .expect("cases array");
        assert_eq!(cases.len(), 10, "expected 10 benchmark cases");

        let mut hits = 0usize;
        for case in cases {
            let cid = case["id"].as_str().unwrap_or("?");
            let domain = case["domain"].as_str().unwrap();
            let query = case["query"].as_str().unwrap();
            let expected = case["expectedLessonId"].as_str().unwrap();
            let corpus: Vec<ReflectionEntry> =
                serde_json::from_value(case["reflections"].clone()).expect("parse reflections");
            let ranked = filter_reflections(corpus, Some(query), Some(domain), 5);
            let top_id = ranked.first().map(|r| r.id.as_str());
            assert_eq!(top_id, Some(expected), "case {cid} top-1 mismatch");
            hits += 1;
        }
        assert_eq!(hits, 10);
    }

    #[test]
    fn breaker_canonical_id_open_without_timestamp_and_half_open_lease() {
        // Mixed-case canonicalization
        let (b, _) = apply_outcome(None, "OpenAI", false, 1, 10_000, 1_000);
        assert_eq!(b.agent_id, "openai");
        assert_eq!(b.state, BreakerState::Open);
        assert_eq!(b.opened_at_ms, Some(1_000));

        // Failure while already Open must NOT extend opened_at_ms or exceed max_failures
        let (b_again, ev_again) = apply_outcome(Some(b.clone()), "OPENAI", false, 5, 60_000, 5_000);
        assert_eq!(ev_again, None);
        assert_eq!(b_again.opened_at_ms, Some(1_000));
        assert_eq!(b_again.max_failures, 1);
        assert_eq!(b_again.cooldown_ms, 10_000);
        assert_eq!(b_again.consecutive_failures, 1);

        // Open + opened_at_ms: None behaves identically in eval_effective_state and cooldown calc
        let legacy = AgentBreaker {
            agent_id: "anthropic".into(),
            state: BreakerState::Open,
            consecutive_failures: 3,
            max_failures: 3,
            opened_at_ms: None,
            cooldown_ms: 10_000,
            updated_at_ms: 2_000,
        };
        let mut map = BTreeMap::new();
        map.insert("Anthropic".to_string(), legacy);
        let (eff_during, cd_during) = eval_cooldown_secs_from_map(&map, "anthropic", 5_000).unwrap();
        assert_eq!(eff_during, BreakerState::Open);
        assert_eq!(cd_during, Some(7));
        let (eff_after, cd_after) = eval_cooldown_secs_from_map(&map, "anthropic", 12_000).unwrap();
        assert_eq!(eff_after, BreakerState::HalfOpen);
        assert_eq!(cd_after, None);

        // Single-probe HalfOpen lease blocks second concurrent caller until expiry or release
        let mut leases = BTreeMap::new();
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 12_000, 30_000), None);
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 15_000, 30_000), Some(27));
        assert_eq!(try_acquire_half_open_lease_in_memory(&mut leases, "anthropic", 42_000, 30_000), None);
    }

    #[test]
    fn cli_timeout_and_byte_cap_kill_runaway_process() {
        #[cfg(unix)]
        {
            let mut slow = Command::new("sleep");
            slow.arg("10");
            let err = run_command_captured_with_timeout(
                &mut slow,
                Duration::from_millis(120),
                1024,
                4096,
                None,
                None,
            )
            .err()
            .expect("expected timeout error");
            assert!(err.contains("timed out"), "got: {err}");

            let mut noisy = Command::new("sh");
            noisy.args(["-c", "while true; do printf '0123456789abcdef'; done"]);
            let cap_err = run_command_captured_with_timeout(
                &mut noisy,
                Duration::from_secs(2),
                128,
                2048,
                None,
                None,
            )
            .err()
            .expect("expected byte cap error");
            assert!(cap_err.contains("safety limit"), "got: {cap_err}");

            let cancelled = AtomicBool::new(true);
            let mut cancelled_cmd = Command::new("sleep");
            cancelled_cmd.arg("10");
            let cancel_err = run_command_captured_with_timeout(
                &mut cancelled_cmd,
                Duration::from_secs(2),
                128,
                4096,
                Some(&cancelled),
                None,
            )
            .err()
            .expect("expected cancel error");
            assert!(cancel_err.contains("cancelled"), "got: {cancel_err}");
        }
    }

    #[test]
    fn breaker_file_lock_serializes_concurrent_updates() {
        let counter = Arc::new(Mutex::new(0usize));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let c = Arc::clone(&counter);
                thread::spawn(move || {
                    for _ in 0..50 {
                        let _g = breaker_file_lock();
                        let mut v = c.lock().unwrap();
                        let cur = *v;
                        thread::yield_now();
                        *v = cur + 1;
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(*counter.lock().unwrap(), 400);
    }
}
