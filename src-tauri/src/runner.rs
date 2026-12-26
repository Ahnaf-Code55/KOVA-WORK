use crate::checkpoint::{checkpoint_save_blocking, CheckpointInfo};
use crate::harness::{
    harness_handoff_write, harness_lease_claim, harness_verify_blocking, harness_worktree_create_blocking,
    HandoffPacket, HarnessLock, VerifyReport, WorktreeInfo,
};
use crate::util::{hive_root, read_json_capped, require_json_object, write_json_atomic};
#[cfg(test)]
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerStartResult {
    pub task_id: String,
    pub checkpoint: CheckpointInfo,
    pub worktree: WorktreeInfo,
    pub lease_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerFinishResult {
    pub task_id: String,
    pub verified: bool,
    pub report: VerifyReport,
    pub handoff: HandoffPacket,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RetryHandoffPacket {
    pub attempt: u32,
    pub max_attempts: u32,
    pub recommended_model: Option<String>,
    pub reflection_lessons: Vec<String>,
    pub diagnostics: Vec<crate::lsp_diag::LspDiagnostic>,
    pub summary: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRetryPlan {
    pub should_retry: bool,
    pub attempt: u32,
    pub max_attempts: u32,
    pub reason: String,
    pub reflections: Vec<crate::governor::ReflectionEntry>,
    pub route: Option<crate::router::RouteDecision>,
    pub handoff_packet: RetryHandoffPacket,
}

static RETRY_STEP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

const RETRY_STATE_BYTES: u64 = 256 * 1024;
const RETRY_BACKOFF_BASE_MS: u64 = 1_000;
const RETRY_BACKOFF_MAX_MS: u64 = 60_000;

/// Per-task retry bookkeeping persisted between `runner_retry_step` calls so a
/// client cannot reset the attempt counter or under-report budget usage.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaskRetryState {
    /// Highest attempt number reported as completed (0 = none yet).
    #[serde(default)]
    pub attempts: u32,
    /// Unix ms timestamp of the last failed attempt (backoff anchor).
    #[serde(default)]
    pub last_attempt_at: i64,
    #[serde(default)]
    pub last_error: Option<String>,
    /// High-water marks merged with caller-supplied usage each step.
    #[serde(default)]
    pub used_turns: i64,
    #[serde(default)]
    pub used_minutes: f64,
    #[serde(default)]
    pub used_cost_usd: f64,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RetryStateFile {
    #[serde(default)]
    pub tasks: BTreeMap<String, TaskRetryState>,
}

/// Exponential backoff after `attempt` failed: 1s, 2s, 4s, ... capped at
/// `RETRY_BACKOFF_MAX_MS`; attempt 0 has no delay.
pub fn backoff_delay_ms(attempt: u32) -> u64 {
    if attempt == 0 {
        return 0;
    }
    let exp = (attempt - 1).min(16);
    RETRY_BACKOFF_BASE_MS
        .saturating_mul(1u64 << exp)
        .min(RETRY_BACKOFF_MAX_MS)
}

/// Milliseconds still owed before the next attempt may run (0 = ready).
pub fn remaining_backoff_ms(attempts: u32, last_attempt_at: i64, now_ms: i64) -> u64 {
    if attempts == 0 {
        return 0;
    }
    let delay = backoff_delay_ms(attempts);
    let elapsed = (now_ms - last_attempt_at).max(0) as u64;
    delay.saturating_sub(elapsed)
}

/// Apply the persisted attempt floor and backoff gate. Returns the effective
/// attempt to plan and the remaining backoff delay (0 = proceed). The floor
/// stops a caller from resetting the counter; the backoff spaces retries
/// exponentially instead of hot-looping.
pub fn gate_retry(
    caller_attempt: u32,
    persisted_attempts: u32,
    last_attempt_at: i64,
    now_ms: i64,
) -> (u32, u64) {
    let current = caller_attempt.max(persisted_attempts);
    let remaining = if persisted_attempts > 0 {
        remaining_backoff_ms(persisted_attempts, last_attempt_at, now_ms)
    } else {
        0
    };
    (current, remaining)
}

pub fn load_retry_state(path: &Path) -> Result<RetryStateFile, String> {
    let val = read_json_capped(path, RETRY_STATE_BYTES, json!({}))?;
    let obj = require_json_object(&val, path)?;
    let raw = obj.get("tasks").cloned().unwrap_or_else(|| json!({}));
    let tasks = serde_json::from_value::<BTreeMap<String, TaskRetryState>>(raw).map_err(|e| {
        format!(
            "Invalid JSON in {}: \"tasks\" must be an object of task states ({e})",
            path.display()
        )
    })?;
    Ok(RetryStateFile { tasks })
}

pub fn save_retry_state(path: &Path, state: &RetryStateFile) -> Result<(), String> {
    write_json_atomic(path, &json!({ "tasks": state.tasks }), RETRY_STATE_BYTES)
}

fn retry_state_path() -> Result<PathBuf, String> {
    Ok(hive_root()?.join("runner_retry.json"))
}

fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn cap_error_text(err: Option<&str>) -> Option<String> {
    err.map(|e| e.chars().take(4_000).collect::<String>())
}

fn build_retry_handoff_packet(
    attempt: u32,
    max_attempts: u32,
    reason: &str,
    recommended_model: Option<String>,
    reflections: &[crate::governor::ReflectionEntry],
    mut diagnostics: Vec<crate::lsp_diag::LspDiagnostic>,
) -> RetryHandoffPacket {
    // Surface errors before warnings and cap packet size to protect context budget.
    diagnostics.sort_by_key(|d| if d.severity == "error" { 0 } else { 1 });
    diagnostics.truncate(10);
    let reflection_lessons: Vec<String> = reflections
        .iter()
        .take(5)
        .map(|r| format!("[{}] {}", r.domain, r.lesson))
        .collect();
    let mut lines = vec![format!("Retry attempt {attempt}/{max_attempts}: {reason}")];
    if let Some(ref model) = recommended_model {
        lines.push(format!("Recommended model: {model}"));
    }
    if !diagnostics.is_empty() {
        lines.push("Compiler diagnostics:".to_string());
        for d in &diagnostics {
            lines.push(format!(
                "- {}:{}:{} [{}] {}",
                d.file, d.line, d.column, d.severity, d.message
            ));
        }
    }
    if !reflection_lessons.is_empty() {
        lines.push("Relevant past reflections (BM25):".to_string());
        for lesson in &reflection_lessons {
            lines.push(format!("- {lesson}"));
        }
    }
    RetryHandoffPacket {
        attempt,
        max_attempts,
        recommended_model,
        reflection_lessons,
        diagnostics,
        summary: lines.join("\n"),
    }
}

fn evaluate_retry_stop(
    agent_id: &str,
    attempt: u32,
    cap: u32,
    budget_allowed: bool,
    budget_reason: &str,
    open_breakers: &[String],
) -> Option<String> {
    if open_breakers.iter().any(|id| id == agent_id) {
        return Some(format!("circuit breaker open for agent '{agent_id}'"));
    }
    if attempt >= cap {
        return Some(format!("max retry attempts ({cap}) reached"));
    }
    if !budget_allowed {
        return Some(budget_reason.to_string());
    }
    None
}

/// Self-healing retry planner connecting breaker state, budget guard,
/// BM25-ranked Harness² reflections, parsed compiler errors, and smart
/// model-router escalation into a structured retry handoff packet.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn runner_retry_plan(
    prompt: String,
    domain: Option<String>,
    agent_id: String,
    attempt: u32,
    max_attempts: Option<u32>,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
    last_error: Option<String>,
    repo_cwd: Option<String>,
    include_diagnostics: Option<bool>,
) -> Result<RunnerRetryPlan, String> {
    crate::util::run_blocking(move || runner_retry_plan_blocking(prompt, domain, agent_id, attempt, max_attempts, used_turns, used_minutes, used_cost_usd, last_error, repo_cwd, include_diagnostics)).await
}

#[allow(clippy::too_many_arguments)]
pub fn runner_retry_plan_blocking(
    prompt: String,
    domain: Option<String>,
    agent_id: String,
    attempt: u32,
    max_attempts: Option<u32>,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
    last_error: Option<String>,
    repo_cwd: Option<String>,
    include_diagnostics: Option<bool>,
) -> Result<RunnerRetryPlan, String> {
    let cap = max_attempts.unwrap_or(3).clamp(1, 5);
    let search_query = match last_error.as_deref() {
        Some(err) if !err.trim().is_empty() => format!("{prompt}\n{err}"),
        _ => prompt.clone(),
    };
    let reflections =
        crate::governor::search_reflections_internal(Some(&search_query), domain.as_deref(), 5)?;
    let mut diagnostics = last_error
        .as_deref()
        .map(crate::lsp_diag::parse_error_excerpt)
        .unwrap_or_default();
    if include_diagnostics.unwrap_or(false) && diagnostics.is_empty() {
        if let Some(ref cwd) = repo_cwd {
            if let Ok(report) =
                crate::lsp_diag::harness_lsp_diagnostics_blocking(Some(cwd.clone()), None, None, None)
            {
                diagnostics = report.diagnostics;
            }
        }
    }

    let budget = crate::governor::harness_budget_check(used_turns, used_minutes, used_cost_usd)?;
    let open = crate::governor::open_breaker_ids();
    if let Some(reason) = evaluate_retry_stop(
        &agent_id,
        attempt,
        cap,
        budget.allowed,
        &budget.reason,
        &open,
    ) {
        let handoff_packet =
            build_retry_handoff_packet(attempt, cap, &reason, None, &reflections, diagnostics);
        return Ok(RunnerRetryPlan {
            should_retry: false,
            attempt,
            max_attempts: cap,
            reason,
            reflections,
            route: None,
            handoff_packet,
        });
    }
    let cfg = crate::router::load_router_config_internal()?;
    let route = crate::router::route_with_budget_guard(
        &cfg,
        crate::router::RouteRequest {
            prompt,
            file_count: 2,
            estimated_tokens: 8_000,
            previous_failures: attempt,
            preferred_tier: None,
            exclude_providers: vec![],
        },
        budget.status,
        &open,
    )?;
    let next_attempt = attempt + 1;
    let handoff_packet = build_retry_handoff_packet(
        next_attempt,
        cap,
        &route.reason,
        Some(route.selected.id.clone()),
        &reflections,
        diagnostics,
    );
    Ok(RunnerRetryPlan {
        should_retry: true,
        attempt: next_attempt,
        max_attempts: cap,
        reason: route.reason.clone(),
        reflections,
        route: Some(route),
        handoff_packet,
    })
}

#[cfg(test)]
struct RetryState {
    attempt: u32,
    turns: i64,
    minutes: f64,
    cost: f64,
    next_at: i64,
    #[allow(dead_code)]
    done: bool,
}

#[cfg(test)]
fn retry_state(
    conn: &Connection,
    task: &str,
    turns: i64,
    minutes: f64,
    cost: f64,
) -> Result<RetryState, String> {
    if task.trim().is_empty()
        || task.len() > 200
        || turns < 0
        || !minutes.is_finite()
        || minutes < 0.0
        || !cost.is_finite()
        || cost < 0.0
    {
        return Err("Invalid retry task or budget".into());
    }
    conn.execute(
        "INSERT INTO runner_retries (task_id, used_turns, used_minutes, used_cost_usd)
         VALUES (?1, ?2, ?3, ?4) ON CONFLICT(task_id) DO UPDATE SET
         used_turns = MAX(used_turns, excluded.used_turns),
         used_minutes = MAX(used_minutes, excluded.used_minutes),
         used_cost_usd = MAX(used_cost_usd, excluded.used_cost_usd)",
        params![task, turns, minutes, cost],
    )
    .map_err(|e| format!("Save retry budget: {e}"))?;
    conn.query_row(
        "SELECT attempt, used_turns, used_minutes, used_cost_usd, next_at_ms, done
         FROM runner_retries WHERE task_id = ?1",
        [task],
        |r| {
            Ok(RetryState {
                attempt: r.get(0)?,
                turns: r.get(1)?,
                minutes: r.get(2)?,
                cost: r.get(3)?,
                next_at: r.get(4)?,
                done: r.get(5)?,
            })
        },
    )
    .map_err(|e| format!("Read retry state: {e}"))
}

#[cfg(test)]
fn reserve_retry(
    conn: &Connection,
    task: &str,
    attempt: u32,
    now: i64,
    state: &RetryState,
) -> Result<bool, String> {
    // A crashed attempt can be retried after the reservation expires.
    conn.execute(
        "UPDATE runner_retries SET attempt = ?2, next_at_ms = ?3
         WHERE task_id = ?1 AND attempt < ?2 AND next_at_ms <= ?4 AND done = 0
         AND used_turns = ?5 AND used_minutes = ?6 AND used_cost_usd = ?7",
        params![
            task,
            attempt,
            now.saturating_add(300_000),
            now,
            state.turns,
            state.minutes,
            state.cost
        ],
    )
    .map(|n| n == 1)
    .map_err(|e| format!("Reserve retry: {e}"))
}

#[cfg(test)]
fn finish_retry(
    conn: &Connection,
    task: &str,
    attempt: u32,
    done: bool,
    now: i64,
) -> Result<u64, String> {
    let delay = if done {
        0
    } else {
        1_000u64 << attempt.saturating_sub(1).min(5)
    };
    conn.execute(
        "UPDATE runner_retries SET next_at_ms = ?3, done = ?4 WHERE task_id = ?1 AND attempt = ?2",
        params![task, attempt, now.saturating_add(delay as i64), done],
    )
    .map_err(|e| format!("Finish retry: {e}"))?;
    Ok(delay)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRetryStepResult {
    pub task_id: String,
    pub status: String, // passed | retry | stopped | backoff
    pub attempt: u32,
    pub max_attempts: u32,
    /// Milliseconds the caller should wait before retrying when status is
    /// "backoff" (0 otherwise).
    pub retry_after_ms: u64,
    pub checkpoint: Option<CheckpointInfo>,
    pub verify_report: Option<VerifyReport>,
    pub reflections_used: usize,
    pub reason: String,
    pub handoff_packet: RetryHandoffPacket,
}

/// Bounded self-healing attempt step (#104):
/// 1) Check breaker/budget/attempt cap  2) Save fail-closed checkpoint
/// 3) Verify trusted repo  4) Query BM25 reflections on failure
/// 5) Record breaker outcome and emit SSE progress events.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn runner_retry_step(
    app: tauri::AppHandle,
    task_id: String,
    agent_id: String,
    prompt: String,
    domain: Option<String>,
    repo_cwd: Option<String>,
    attempt: u32,
    max_attempts: Option<u32>,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
    last_error: Option<String>,
) -> Result<RunnerRetryStepResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || runner_retry_step_blocking(
        app.state::<HarnessLock>(),
        app.state::<crate::agent_store::AgentStoreState>(),
        task_id,
        agent_id,
        prompt,
        domain,
        repo_cwd,
        attempt,
        max_attempts,
        used_turns,
        used_minutes,
        used_cost_usd,
        last_error,
    )).await
}

#[allow(clippy::too_many_arguments)]
pub fn runner_retry_step_blocking(
    lock: State<'_, HarnessLock>,
    _store: State<'_, crate::agent_store::AgentStoreState>,
    task_id: String,
    agent_id: String,
    prompt: String,
    domain: Option<String>,
    repo_cwd: Option<String>,
    attempt: u32,
    max_attempts: Option<u32>,
    used_turns: i64,
    used_minutes: f64,
    used_cost_usd: f64,
    last_error: Option<String>,
) -> Result<RunnerRetryStepResult, String> {
    let _guard = RETRY_STEP_LOCK
        .lock()
        .map_err(|_| "Retry state lock poisoned")?;
    let cap = max_attempts.unwrap_or(3).clamp(1, 5);
    let state_path = retry_state_path()?;
    let mut state_file = load_retry_state(&state_path)?;
    let now_ms = now_unix_ms();
    {
        let task_state = state_file.tasks.entry(task_id.clone()).or_default();
        // Budget high-water marks: a caller cannot under-report usage.
        task_state.used_turns = task_state.used_turns.max(used_turns);
        task_state.used_minutes = task_state.used_minutes.max(used_minutes);
        task_state.used_cost_usd = task_state.used_cost_usd.max(used_cost_usd);
    }
    let prior_attempts = state_file
        .tasks
        .get(&task_id)
        .map(|t| t.attempts)
        .unwrap_or(0);
    let last_attempt_at = state_file
        .tasks
        .get(&task_id)
        .map(|t| t.last_attempt_at)
        .unwrap_or(0);
    let (current, remaining_ms) = gate_retry(attempt, prior_attempts, last_attempt_at, now_ms);
    if remaining_ms > 0 {
        // Still inside the exponential-backoff window; do not prepare an attempt.
        let reason = format!(
            "exponential backoff: retry in {}s",
            remaining_ms.div_ceil(1000)
        );
        let handoff_packet =
            build_retry_handoff_packet(current, cap, &reason, None, &[], Vec::new());
        save_retry_state(&state_path, &state_file)?;
        return Ok(RunnerRetryStepResult {
            task_id,
            status: "backoff".to_string(),
            attempt: current,
            max_attempts: cap,
            retry_after_ms: remaining_ms,
            checkpoint: None,
            verify_report: None,
            reflections_used: 0,
            reason,
            handoff_packet,
        });
    }
    let (used_turns_hi, used_minutes_hi, used_cost_hi) = state_file
        .tasks
        .get(&task_id)
        .map(|t| (t.used_turns, t.used_minutes, t.used_cost_usd))
        .unwrap_or((0, 0.0, 0.0));
    let plan = runner_retry_plan_blocking(
        prompt.clone(),
        domain.clone(),
        agent_id.clone(),
        current,
        max_attempts,
        used_turns_hi,
        used_minutes_hi,
        used_cost_hi,
        last_error.clone(),
        repo_cwd.clone(),
        Some(false),
    )?;
    if !plan.should_retry {
        crate::events::publish(
            "retry_stopped",
            &agent_id,
            json!({
                "source": "runner",
                "severity": "critical",
                "taskId": task_id,
                "attempt": plan.attempt,
                "reason": plan.reason,
            }),
        );
        if let Some(t) = state_file.tasks.get_mut(&task_id) {
            t.attempts = t.attempts.max(current);
        }
        save_retry_state(&state_path, &state_file)?;
        return Ok(RunnerRetryStepResult {
            task_id,
            status: "stopped".to_string(),
            attempt: plan.attempt,
            max_attempts: plan.max_attempts,
            retry_after_ms: 0,
            checkpoint: None,
            verify_report: None,
            reflections_used: plan.reflections.len(),
            reason: plan.reason,
            handoff_packet: plan.handoff_packet,
        });
    }

    let checkpoint = if let Some(ref cwd) = repo_cwd {
        let cp = checkpoint_save_blocking(
            Some(format!("retry-{task_id}-a{}", plan.attempt)),
            Some(cwd.clone()),
        )?;
        crate::events::publish(
            "retry_checkpoint",
            &agent_id,
            json!({
                "source": "runner",
                "severity": "info",
                "taskId": task_id,
                "attempt": plan.attempt,
                "checkpointId": cp.id,
            }),
        );
        Some(cp)
    } else {
        None
    };

    let verify_report = if repo_cwd.is_some() {
        let report = harness_verify_blocking(lock, repo_cwd)?;
        crate::events::publish(
            "retry_verify",
            &agent_id,
            json!({
                "source": "runner",
                "severity": if report.ok { "info" } else { "warn" },
                "taskId": task_id,
                "attempt": plan.attempt,
                "ok": report.ok,
            }),
        );
        Some(report)
    } else {
        None
    };

    let passed = verify_report.as_ref().is_some_and(|r| r.ok);
    let _ = crate::governor::record_breaker_internal(&agent_id, passed, None, None);

    let (status, severity, reason) = if passed {
        (
            "passed".to_string(),
            "info",
            "verification passed on retry".to_string(),
        )
    } else if plan.attempt >= plan.max_attempts {
        (
            "stopped".to_string(),
            "critical",
            format!(
                "verification failed on final attempt ({}/{})",
                plan.attempt, plan.max_attempts
            ),
        )
    } else {
        (
            "retry".to_string(),
            "warn",
            format!(
                "verification failed; prepared retry packet with {} reflection(s)",
                plan.reflections.len()
            ),
        )
    };

    if !passed {
        crate::events::publish(
            "retry_reflect",
            &agent_id,
            json!({
                "source": "governor",
                "severity": "warn",
                "taskId": task_id,
                "attempt": plan.attempt,
                "reflectionsUsed": plan.reflections.len(),
            }),
        );
    }
    crate::events::publish(
        "retry_complete",
        &agent_id,
        json!({
            "source": "runner",
            "severity": severity,
            "taskId": task_id,
            "status": status,
            "attempt": plan.attempt,
        }),
    );

    if passed {
        if let Some(t) = state_file.tasks.get_mut(&task_id) {
            t.attempts = 0;
            t.last_error = None;
            t.last_attempt_at = 0;
        }
    } else if let Some(t) = state_file.tasks.get_mut(&task_id) {
        t.attempts = plan.attempt.max(current);
        t.last_error =
            Some(cap_error_text(last_error.as_deref()).unwrap_or_else(|| plan.reason.clone()));
        t.last_attempt_at = now_unix_ms();
    }
    save_retry_state(&state_path, &state_file)?;
    Ok(RunnerRetryStepResult {
        task_id,
        status,
        attempt: plan.attempt,
        max_attempts: plan.max_attempts,
        retry_after_ms: 0,
        checkpoint,
        verify_report,
        reflections_used: plan.reflections.len(),
        reason,
        handoff_packet: plan.handoff_packet,
    })
}

/// Closed-loop task start:
/// 1) Save rollback checkpoint  2) Create isolated git worktree  3) Claim file lease  4) Audit log.
#[tauri::command]
pub async fn runner_start_task(
    app: tauri::AppHandle,
    task_id: String,
    agent_id: String,
    repo_cwd: String,
    patterns: Vec<String>,
    label: Option<String>,
) -> Result<RunnerStartResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || runner_start_task_blocking(
        app.state::<HarnessLock>(),
        task_id,
        agent_id,
        repo_cwd,
        patterns,
        label,
    )).await
}

pub fn runner_start_task_blocking(
    lock: State<'_, HarnessLock>,
    task_id: String,
    agent_id: String,
    repo_cwd: String,
    patterns: Vec<String>,
    label: Option<String>,
) -> Result<RunnerStartResult, String> {
    let checkpoint = checkpoint_save_blocking(
        label.or_else(|| Some(format!("pre-{task_id}"))),
        Some(repo_cwd.clone()),
    )?;
    let worktree = harness_worktree_create_blocking(task_id.clone(), Some(repo_cwd))?;
    let leases = harness_lease_claim(lock, task_id.clone(), agent_id.clone(), patterns)?;
    crate::audit::record_event(
        "runner",
        "task_started",
        &agent_id,
        json!({ "taskId": task_id, "branch": worktree.branch, "checkpoint": checkpoint.id }),
    );
    crate::events::publish(
        "task_started",
        &agent_id,
        json!({ "taskId": task_id, "branch": worktree.branch, "checkpoint": checkpoint.id }),
    );
    Ok(RunnerStartResult {
        task_id,
        checkpoint,
        worktree,
        lease_count: leases.len(),
    })
}

/// Closed-loop task finish:
/// 1) Run trusted verification gate  2) Write typed handoff packet  3) Audit log.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn runner_finish_task(
    app: tauri::AppHandle,
    task_id: String,
    agent_id: String,
    to_agent: String,
    goal: String,
    repo_cwd: String,
    files_changed: Vec<String>,
    next_step: String,
) -> Result<RunnerFinishResult, String> {
    use tauri::Manager;
    crate::util::run_blocking(move || runner_finish_task_blocking(
        app.state::<HarnessLock>(),
        task_id,
        agent_id,
        to_agent,
        goal,
        repo_cwd,
        files_changed,
        next_step,
    )).await
}

#[allow(clippy::too_many_arguments)]
pub fn runner_finish_task_blocking(
    lock: State<'_, HarnessLock>,
    task_id: String,
    agent_id: String,
    to_agent: String,
    goal: String,
    repo_cwd: String,
    files_changed: Vec<String>,
    next_step: String,
) -> Result<RunnerFinishResult, String> {
    let report = harness_verify_blocking(lock.clone(), Some(repo_cwd))?;
    let verify_status = if report.ok { "passed" } else { "failed" }.to_string();
    let handoff = harness_handoff_write(
        lock,
        task_id.clone(),
        agent_id.clone(),
        to_agent,
        goal,
        files_changed,
        verify_status,
        None,
        next_step,
    )?;
    let _ = crate::governor::record_breaker_internal(&agent_id, report.ok, None, None);
    crate::audit::record_event(
        "runner",
        "task_finished",
        &agent_id,
        json!({ "taskId": task_id, "verified": report.ok }),
    );
    crate::events::publish(
        "task_finished",
        &agent_id,
        json!({ "taskId": task_id, "verified": report.ok }),
    );
    Ok(RunnerFinishResult {
        task_id,
        verified: report.ok,
        report,
        handoff,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runner_result_structs_serialize_camel_case() {
        let start = RunnerStartResult {
            task_id: "t-1".to_string(),
            checkpoint: CheckpointInfo {
                id: "cp-1".to_string(),
                label: "pre-t-1".to_string(),
                commit: "abc123".to_string(),
                created_at: 100,
            },
            worktree: WorktreeInfo {
                task_id: "t-1".to_string(),
                path: "/tmp/wt".to_string(),
                branch: "ox/t-1".to_string(),
            },
            lease_count: 1,
        };
        let v = serde_json::to_value(&start).expect("serialize start");
        assert_eq!(v["taskId"], "t-1");
        assert_eq!(v["leaseCount"], 1);
        assert_eq!(v["worktree"]["branch"], "ox/t-1");

        let finish = RunnerFinishResult {
            task_id: "t-1".to_string(),
            verified: true,
            report: VerifyReport {
                ok: true,
                cwd: "/tmp/repo".to_string(),
                checks: Vec::new(),
            },
            handoff: HandoffPacket {
                task_id: "t-1".to_string(),
                from_agent: "a".to_string(),
                to_agent: "b".to_string(),
                goal: "done".to_string(),
                files_changed: vec!["src/lib.rs".to_string()],
                verify_status: "passed".to_string(),
                open_risks: Vec::new(),
                next_step: "merge".to_string(),
                created_at: 200,
            },
        };
        let fv = serde_json::to_value(&finish).expect("serialize finish");
        assert_eq!(fv["verified"], true);
        assert_eq!(fv["handoff"]["verifyStatus"], "passed");
    }

    #[test]
    fn retry_handoff_packet_prioritizes_errors_and_attaches_reflections() {
        let diags = crate::lsp_diag::parse_cargo_short(
            "src/a.rs:1:1: warning: unused import\n\
             src/b.rs:12:4: error[E0425]: cannot find value `x`\n",
        );
        let refs = vec![crate::governor::ReflectionEntry {
            id: "r1".to_string(),
            task_id: "t1".to_string(),
            agent_id: "a1".to_string(),
            domain: "rust".to_string(),
            outcome: "fixed".to_string(),
            lesson: "Import symbol x from util module".to_string(),
            created_at: 1,
        }];
        let pkt = build_retry_handoff_packet(
            2,
            3,
            "escalated to frontier",
            Some("claude-sonnet".to_string()),
            &refs,
            diags,
        );
        assert_eq!(pkt.diagnostics[0].severity, "error");
        assert_eq!(pkt.reflection_lessons.len(), 1);
        assert!(pkt.summary.contains("error[E0425]"));
        assert!(pkt.summary.contains("[rust] Import symbol x"));
        assert!(pkt.summary.contains("claude-sonnet"));
    }

    #[test]
    fn retry_step_result_serializes_camel_case() {
        let pkt = build_retry_handoff_packet(1, 3, "retry", None, &[], Vec::new());
        let step = RunnerRetryStepResult {
            task_id: "t-9".to_string(),
            status: "retry".to_string(),
            attempt: 1,
            max_attempts: 3,
            retry_after_ms: 0,
            checkpoint: None,
            verify_report: None,
            reflections_used: 2,
            reason: "waiting for retry".to_string(),
            handoff_packet: pkt,
        };
        let v = serde_json::to_value(&step).expect("serialize step");
        assert_eq!(v["taskId"], "t-9");
        assert_eq!(v["reflectionsUsed"], 2);
        assert_eq!(v["maxAttempts"], 3);
        assert_eq!(v["retryAfterMs"], 0);
    }

    #[test]
    fn retry_state_survives_reopen_and_enforces_backoff() {
        let path = std::env::temp_dir().join(format!("kova-retry-{}.sqlite", std::process::id()));
        let store = crate::agent_store::AgentStoreState::open(&path).unwrap();
        {
            let conn = store.0.lock().unwrap();
            let state = retry_state(&conn, "task", 3, 2.0, 1.5).unwrap();
            assert!(!state.done);
            assert!(reserve_retry(&conn, "task", 1, 1000, &state).unwrap());
            assert!(!reserve_retry(&conn, "task", 2, 1001, &state).unwrap());
            assert_eq!(finish_retry(&conn, "task", 1, false, 2000).unwrap(), 1000);
        }
        drop(store);
        let store = crate::agent_store::AgentStoreState::open(&path).unwrap();
        {
            let conn = store.0.lock().unwrap();
            let state = retry_state(&conn, "task", 1, 1.0, 0.5).unwrap();
            assert_eq!(
                (
                    state.attempt,
                    state.turns,
                    state.minutes,
                    state.cost,
                    state.next_at
                ),
                (1, 3, 2.0, 1.5, 3000)
            );
            assert!(!reserve_retry(&conn, "task", 2, 2999, &state).unwrap());
            assert!(reserve_retry(&conn, "task", 2, 3000, &state).unwrap());
            assert_eq!(finish_retry(&conn, "task", 2, false, 4000).unwrap(), 2000);
            assert!(retry_state(&conn, "other", 0, f64::NAN, 0.0).is_err());
        }
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn retry_stop_triggers_on_open_breaker_attempt_cap_and_exceeded_budget() {
        let open = vec!["stuck-agent".to_string()];
        assert!(evaluate_retry_stop("stuck-agent", 0, 3, true, "ok", &open)
            .unwrap()
            .contains("circuit breaker open"));
        assert!(evaluate_retry_stop("ok-agent", 3, 3, true, "ok", &open)
            .unwrap()
            .contains("max retry attempts (3)"));
        assert_eq!(
            evaluate_retry_stop("ok-agent", 1, 3, false, "cost exceeded", &open).as_deref(),
            Some("cost exceeded")
        );
        assert_eq!(
            evaluate_retry_stop("ok-agent", 1, 3, true, "ok", &open),
            None
        );
    }

    #[test]
    fn backoff_delay_is_exponential_and_capped() {
        assert_eq!(backoff_delay_ms(0), 0);
        assert_eq!(backoff_delay_ms(1), 1_000);
        assert_eq!(backoff_delay_ms(2), 2_000);
        assert_eq!(backoff_delay_ms(3), 4_000);
        assert_eq!(backoff_delay_ms(4), 8_000);
        assert_eq!(backoff_delay_ms(10), 60_000);
        assert_eq!(backoff_delay_ms(1_000), 60_000);
    }

    #[test]
    fn remaining_backoff_counts_down_with_elapsed_time() {
        let now = 10_000_000;
        assert_eq!(remaining_backoff_ms(0, now, now), 0);
        assert_eq!(remaining_backoff_ms(1, now - 100, now), 900);
        assert_eq!(remaining_backoff_ms(1, now - 5_000, now), 0);
        assert_eq!(remaining_backoff_ms(3, now - 1_000, now), 3_000);
    }

    #[test]
    fn gate_retry_uses_persisted_floor_and_backoff() {
        let now = 10_000_000;
        assert_eq!(gate_retry(0, 0, 0, now), (0, 0));
        // Caller resets to 0 but the floor is 3: never plan below 3.
        assert_eq!(gate_retry(0, 3, now - 10_000, now), (3, 0));
        // Inside the 1s backoff window for attempt 1.
        assert_eq!(gate_retry(1, 1, now - 100, now), (1, 900));
        // Window elapsed.
        assert_eq!(gate_retry(1, 1, now - 5_000, now), (1, 0));
        // Caller ahead of the floor still waits for the saved failure.
        assert_eq!(gate_retry(5, 2, now, now), (5, 2_000));
    }

    #[test]
    fn retry_state_roundtrips_and_rejects_corrupt_files() {
        let dir = std::env::temp_dir().join(format!("kova-runner-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("runner_retry.json");

        let mut file = RetryStateFile::default();
        file.tasks.insert(
            "t1".to_string(),
            TaskRetryState {
                attempts: 2,
                last_attempt_at: 5,
                last_error: Some("boom".to_string()),
                used_turns: 7,
                used_minutes: 1.5,
                used_cost_usd: 0.25,
            },
        );
        save_retry_state(&path, &file).unwrap();
        let loaded = load_retry_state(&path).unwrap();
        assert_eq!(loaded.tasks["t1"].attempts, 2);
        assert_eq!(loaded.tasks["t1"].used_cost_usd, 0.25);
        assert_eq!(loaded.tasks["t1"].last_error.as_deref(), Some("boom"));

        // Missing file loads empty rather than failing.
        let missing = dir.join("missing.json");
        assert!(load_retry_state(&missing).unwrap().tasks.is_empty());

        // Corrupt state fails closed instead of silently resetting the counter.
        std::fs::write(&path, "{ not json").unwrap();
        assert!(load_retry_state(&path).is_err());

        std::fs::remove_dir_all(&dir).ok();
    }
}
