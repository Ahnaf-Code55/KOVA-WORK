import { useEffect, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  HARNESS_MAX_ATTEMPTS,
  HARNESS_MAX_GOAL_CHARS,
  HARNESS_MAX_NEXT_STEP_CHARS,
  HARNESS_MAX_PROMPT_CHARS,
  parseFileList,
  parseHandoffPacket,
  parseHandoffs,
  parseLeaseConflicts,
  parseLeases,
  parsePatternList,
  parseRiskList,
  parseRunnerFinishResult,
  parseRunnerRetryPlan,
  parseRunnerStartResult,
  validateHarnessId,
  validateHarnessRepoPath,
  validateHarnessText,
  validateRetryNumbers,
} from '../harnessOrchestration';
import type {
  FileLease,
  HandoffPacket,
  LeaseConflict,
  RunnerFinishResult,
  RunnerRetryPlan,
  RunnerStartResult,
} from '../harnessOrchestration';
import './diagnostics.css';
import './ops.css';
import './ops-v1.css';
import { Icon } from './work-icons';
import OpsPreviewGrid from './OpsPreviewGrid';

type Worktree = { taskId: string; path: string; branch: string };
type Check = { name: string; ok: boolean; summary: string };
type Draft = { slug: string; domain: string; winCount: number; relativePath: string; markdown: string };

function TaskOrchestrationPanel({ repo, onWorktreesChanged }: { repo: string; onWorktreesChanged: () => void }) {
  const [taskId, setTaskId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [patterns, setPatterns] = useState('');
  const [label, setLabel] = useState('');
  const [startResult, setStartResult] = useState<RunnerStartResult | null>(null);
  const [finishTaskId, setFinishTaskId] = useState('');
  const [finishAgentId, setFinishAgentId] = useState('');
  const [finishToAgent, setFinishToAgent] = useState('');
  const [finishGoal, setFinishGoal] = useState('');
  const [finishFiles, setFinishFiles] = useState('');
  const [finishNextStep, setFinishNextStep] = useState('');
  const [finishResult, setFinishResult] = useState<RunnerFinishResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function startTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(''); setNotice('');
    let args: Record<string, unknown>;
    try {
      const cleanRepo = validateHarnessRepoPath(repo);
      const cleanTaskId = validateHarnessId(taskId, 'Task ID');
      const cleanAgentId = validateHarnessId(agentId, 'Agent ID');
      const cleanPatterns = parsePatternList(patterns);
      const cleanLabel = label.trim() || null;
      if (cleanLabel && cleanLabel.length > 80) throw new Error('Checkpoint label must be 80 characters or fewer.');
      args = { taskId: cleanTaskId, agentId: cleanAgentId, repoCwd: cleanRepo, patterns: cleanPatterns, label: cleanLabel };
    } catch (reason) {
      setError(String(reason));
      return;
    }
    setBusy(true);
    try {
      const result = parseRunnerStartResult(await invoke<unknown>('runner_start_task', args));
      setStartResult(result);
      setFinishTaskId(result.taskId);
      setFinishAgentId(args.agentId as string);
      setNotice(`Started ${result.taskId}: checkpoint ${result.checkpoint.id}, worktree ${result.worktree.branch}, ${result.leaseCount} lease${result.leaseCount === 1 ? '' : 's'} claimed.`);
      onWorktreesChanged();
    } catch (reason) {
      setError(`Could not start task: ${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  async function finishTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(''); setNotice('');
    let args: Record<string, unknown>;
    try {
      const cleanRepo = validateHarnessRepoPath(repo);
      const cleanTaskId = validateHarnessId(finishTaskId, 'Finish task ID');
      const cleanAgentId = validateHarnessId(finishAgentId, 'Finish agent ID');
      const cleanToAgent = validateHarnessId(finishToAgent, 'Handoff recipient');
      const cleanGoal = validateHarnessText(finishGoal, 'Goal', HARNESS_MAX_GOAL_CHARS, true);
      const cleanFiles = parseFileList(finishFiles);
      const cleanNextStep = validateHarnessText(finishNextStep, 'Next step', HARNESS_MAX_NEXT_STEP_CHARS, true);
      args = {
        taskId: cleanTaskId,
        agentId: cleanAgentId,
        toAgent: cleanToAgent,
        goal: cleanGoal,
        repoCwd: cleanRepo,
        filesChanged: cleanFiles,
        nextStep: cleanNextStep,
      };
    } catch (reason) {
      setError(String(reason));
      return;
    }
    setBusy(true);
    try {
      const result = parseRunnerFinishResult(await invoke<unknown>('runner_finish_task', args));
      setFinishResult(result);
      setNotice(result.verified
        ? `Finished ${result.taskId}: verification passed and handoff written to ${result.handoff.toAgent}.`
        : `Finished ${result.taskId}: verification failed; review the report and handoff before handing off.`);
    } catch (reason) {
      setError(`Could not finish task: ${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  if (!repo) return <section className="kova-ops-panel"><h2>Task orchestration</h2><p>Trust a repository and select it above to start or finish a task.</p></section>;

  return <section className="kova-ops-panel" aria-labelledby="harness-orchestration-heading">
    <h2 id="harness-orchestration-heading">Task orchestration</h2>
    <p className="ops-hint">Closed loop: save checkpoint → create isolated worktree → claim file lease on start; run trusted verification → write typed handoff on finish.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <h3>Start task</h3>
    <form onSubmit={startTask} noValidate>
      <div className="settings-form">
        <label>Task ID <input required value={taskId} maxLength={64} disabled={busy} onChange={e => { setTaskId(e.target.value); setError(''); }} placeholder="task-42" /></label>
        <label>Agent ID <input required value={agentId} maxLength={64} disabled={busy} onChange={e => { setAgentId(e.target.value); setError(''); }} placeholder="agent-1" /></label>
        <label>Checkpoint label (optional) <input value={label} maxLength={80} disabled={busy} onChange={e => setLabel(e.target.value)} /></label>
      </div>
      <label htmlFor="harness-start-patterns">File lease patterns (comma or newline separated)</label>
      <textarea id="harness-start-patterns" rows={2} value={patterns} maxLength={2048} disabled={busy} onChange={e => { setPatterns(e.target.value); setError(''); }} placeholder="src/ui/**, README.md" />
      <button className="settings-primary" type="submit" disabled={busy || !taskId.trim() || !agentId.trim() || !patterns.trim()}>{busy ? 'Working…' : 'Start task'}</button>
    </form>
    {startResult && <div role="status">
      <p>Task <strong>{startResult.taskId}</strong> started.</p>
      <ul>
        <li>Checkpoint: {startResult.checkpoint.id} · {startResult.checkpoint.label || 'snapshot'}</li>
        <li>Worktree: {startResult.worktree.branch} · {startResult.worktree.path}</li>
        <li>File leases claimed: {startResult.leaseCount}</li>
      </ul>
    </div>}

    <h3>Finish task</h3>
    <form onSubmit={finishTask} noValidate>
      <div className="settings-form">
        <label>Task ID <input required value={finishTaskId} maxLength={64} disabled={busy} onChange={e => { setFinishTaskId(e.target.value); setError(''); }} /></label>
        <label>From agent ID <input required value={finishAgentId} maxLength={64} disabled={busy} onChange={e => { setFinishAgentId(e.target.value); setError(''); }} /></label>
        <label>Handoff to agent ID <input required value={finishToAgent} maxLength={64} disabled={busy} onChange={e => { setFinishToAgent(e.target.value); setError(''); }} /></label>
      </div>
      <label>Goal <textarea rows={2} value={finishGoal} maxLength={HARNESS_MAX_GOAL_CHARS} disabled={busy} onChange={e => { setFinishGoal(e.target.value); setError(''); }} /></label>
      <label>Files changed (comma or newline separated) <textarea rows={2} value={finishFiles} maxLength={4096} disabled={busy} onChange={e => setFinishFiles(e.target.value)} /></label>
      <label>Next step <textarea rows={2} value={finishNextStep} maxLength={HARNESS_MAX_NEXT_STEP_CHARS} disabled={busy} onChange={e => { setFinishNextStep(e.target.value); setError(''); }} /></label>
      <button className="settings-primary" type="submit" disabled={busy || !finishTaskId.trim() || !finishAgentId.trim() || !finishToAgent.trim() || !finishGoal.trim() || !finishNextStep.trim()}>{busy ? 'Working…' : 'Finish task'}</button>
    </form>
    {finishResult && <div role="status">
      <p>Task <strong>{finishResult.taskId}</strong> {finishResult.verified ? 'verified' : 'failed verification'}.</p>
      <ul>{finishResult.report.checks.map(check => <li key={check.name}>{check.ok ? 'Passed' : 'Failed'} · {check.name} · {check.summary}</li>)}</ul>
      <p>Handoff: {finishResult.handoff.fromAgent} → {finishResult.handoff.toAgent} · {finishResult.handoff.verifyStatus} · next: {finishResult.handoff.nextStep}</p>
    </div>}
  </section>;
}

function RetryPlanPanel({ repo }: { repo: string }) {
  const [agentId, setAgentId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [lastError, setLastError] = useState('');
  const [attempt, setAttempt] = useState('1');
  const [maxAttempts, setMaxAttempts] = useState('3');
  const [usedTurns, setUsedTurns] = useState('0');
  const [usedMinutes, setUsedMinutes] = useState('0');
  const [usedCost, setUsedCost] = useState('0');
  const [plan, setPlan] = useState<RunnerRetryPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError('');
    let args: Record<string, unknown>;
    try {
      const cleanAgent = validateHarnessId(agentId, 'Agent ID');
      const cleanPrompt = validateHarnessText(prompt, 'Prompt', HARNESS_MAX_PROMPT_CHARS, true);
      const cleanError = lastError.trim() ? validateHarnessText(lastError, 'Last error', 4000, false) : null;
      const numbers = validateRetryNumbers({ attempt, maxAttempts, usedTurns, usedMinutes, usedCostUsd: usedCost });
      args = {
        prompt: cleanPrompt,
        domain: null,
        agentId: cleanAgent,
        attempt: numbers.attempt,
        maxAttempts: numbers.maxAttempts,
        usedTurns: numbers.usedTurns,
        usedMinutes: numbers.usedMinutes,
        usedCostUsd: numbers.usedCostUsd,
        lastError: cleanError,
        repoCwd: repo || null,
        includeDiagnostics: false,
      };
    } catch (reason) {
      setError(String(reason));
      return;
    }
    setBusy(true);
    try {
      setPlan(parseRunnerRetryPlan(await invoke<unknown>('runner_retry_plan', args)));
    } catch (reason) {
      setError(`Could not plan retry: ${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  return <section className="kova-ops-panel" aria-labelledby="harness-retry-heading">
    <h2 id="harness-retry-heading">Retry planner</h2>
    <p className="ops-hint">Read-only plan from <code>runner_retry_plan</code>: checks breaker, budget and attempt caps, then searches reflections for a retry handoff. Attempts are capped at {HARNESS_MAX_ATTEMPTS}.</p>
    <form onSubmit={submit} noValidate>
      <div className="settings-form">
        <label>Agent ID <input required value={agentId} maxLength={64} disabled={busy} onChange={e => { setAgentId(e.target.value); setError(''); }} /></label>
        <label>Attempt <input type="number" min={1} value={attempt} disabled={busy} onChange={e => setAttempt(e.target.value)} /></label>
        <label>Max attempts <input type="number" min={1} max={HARNESS_MAX_ATTEMPTS} value={maxAttempts} disabled={busy} onChange={e => setMaxAttempts(e.target.value)} /></label>
      </div>
      <div className="settings-form">
        <label>Used turns <input type="number" min={0} value={usedTurns} disabled={busy} onChange={e => setUsedTurns(e.target.value)} /></label>
        <label>Used minutes <input type="number" min={0} step="0.1" value={usedMinutes} disabled={busy} onChange={e => setUsedMinutes(e.target.value)} /></label>
        <label>Used cost (USD) <input type="number" min={0} step="0.01" value={usedCost} disabled={busy} onChange={e => setUsedCost(e.target.value)} /></label>
      </div>
      <label>Prompt / task description <textarea rows={2} value={prompt} maxLength={HARNESS_MAX_PROMPT_CHARS} disabled={busy} onChange={e => { setPrompt(e.target.value); setError(''); }} /></label>
      <label>Last error (optional) <textarea rows={2} value={lastError} maxLength={4000} disabled={busy} onChange={e => setLastError(e.target.value)} /></label>
      <button type="submit" disabled={busy || !agentId.trim() || !prompt.trim()}>{busy ? 'Planning…' : 'Plan retry'}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {plan && <div role="status">
      <p><strong>{plan.shouldRetry ? 'Retry permitted' : 'Retry stopped'}</strong> · attempt {plan.attempt}/{plan.maxAttempts} · {plan.reason}</p>
      {plan.handoffPacket.recommendedModel && <p>Recommended model: {plan.handoffPacket.recommendedModel}</p>}
      {plan.handoffPacket.reflectionLessons.length > 0 && <ul>{plan.handoffPacket.reflectionLessons.map((lesson, index) => <li key={index}>{lesson}</li>)}</ul>}
      <pre>{plan.handoffPacket.summary}</pre>
    </div>}
  </section>;
}

function LeasePanel() {
  const [leases, setLeases] = useState<FileLease[]>([]);
  const [conflicts, setConflicts] = useState<LeaseConflict[] | null>(null);
  const [taskId, setTaskId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [patterns, setPatterns] = useState('');
  const [checkPatterns, setCheckPatterns] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function refresh() {
    setError('');
    try {
      setLeases(parseLeases(await invoke<unknown>('harness_lease_list')));
    } catch (reason) {
      setError(`Could not load leases: ${String(reason)}`);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
  }

  function claim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const cleanTaskId = validateHarnessId(taskId, 'Task ID');
      const cleanAgentId = validateHarnessId(agentId, 'Agent ID');
      const cleanPatterns = parsePatternList(patterns);
      const list = parseLeases(await invoke<unknown>('harness_lease_claim', { taskId: cleanTaskId, agentId: cleanAgentId, patterns: cleanPatterns }));
      setLeases(list);
      setNotice(`Lease claimed for ${cleanTaskId} by ${cleanAgentId}.`);
    });
  }

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const cleanPatterns = parsePatternList(checkPatterns);
      const list = parseLeaseConflicts(await invoke<unknown>('harness_lease_check', { patterns: cleanPatterns }));
      setConflicts(list);
      setNotice(list.length ? `${list.length} lease conflict${list.length === 1 ? '' : 's'} found.` : 'No lease conflicts for those patterns.');
    });
  }

  function release(id: string) {
    if (busy) return;
    if (!window.confirm(`Release file lease for task ${id}?`)) return;
    void run(async () => {
      const list = parseLeases(await invoke<unknown>('harness_lease_release', { taskId: validateHarnessId(id, 'Task ID') }));
      setLeases(list);
      setNotice(`Lease released for ${id}.`);
    });
  }

  return <section className="kova-ops-panel" aria-labelledby="harness-lease-heading">
    <div className="settings-row"><h2 id="harness-lease-heading">File leases</h2><button type="button" disabled={busy} onClick={() => void refresh()}>Refresh leases</button></div>
    <p className="ops-hint">Leases prevent concurrent agents from editing the same paths. Claims are bounded to 100 total leases, 32 patterns each.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {leases.length ? <ul>{leases.map(lease => <li key={lease.taskId}>
      <strong>{lease.taskId}</strong> · {lease.agentId} · {lease.patterns.join(', ')} · {new Date(lease.claimedAt).toLocaleString()}
      {' '}<button type="button" disabled={busy} onClick={() => release(lease.taskId)}>Release lease</button>
    </li>)}</ul> : <p>No active file leases.</p>}
    <form onSubmit={claim} noValidate>
      <h3>Claim lease</h3>
      <div className="settings-form">
        <label>Task ID <input required value={taskId} maxLength={64} disabled={busy} onChange={e => { setTaskId(e.target.value); setError(''); }} /></label>
        <label>Agent ID <input required value={agentId} maxLength={64} disabled={busy} onChange={e => { setAgentId(e.target.value); setError(''); }} /></label>
      </div>
      <label>Patterns (comma or newline separated) <textarea rows={2} value={patterns} disabled={busy} onChange={e => { setPatterns(e.target.value); setError(''); }} placeholder="src/ui/**" /></label>
      <button type="submit" disabled={busy || !taskId.trim() || !agentId.trim() || !patterns.trim()}>{busy ? 'Working…' : 'Claim lease'}</button>
    </form>
    <form onSubmit={check} noValidate>
      <h3>Check conflicts</h3>
      <label>Patterns to check <textarea rows={2} value={checkPatterns} disabled={busy} onChange={e => { setCheckPatterns(e.target.value); setError(''); }} placeholder="src/ui/App.tsx" /></label>
      <button type="submit" disabled={busy || !checkPatterns.trim()}>Check conflicts</button>
    </form>
    {conflicts && (conflicts.length ? <ul>{conflicts.map((conflict, index) => <li key={`${conflict.requestedPattern}-${index}`}>
      {conflict.requestedPattern} overlaps {conflict.heldPattern} held by {conflict.heldByAgent} ({conflict.heldByTask})
    </li>)}</ul> : <p role="status">No lease conflicts for those patterns.</p>)}
  </section>;
}

function HandoffPanel() {
  const [handoffs, setHandoffs] = useState<HandoffPacket[] | null>(null);
  const [filter, setFilter] = useState('');
  const [taskId, setTaskId] = useState('');
  const [fromAgent, setFromAgent] = useState('');
  const [toAgent, setToAgent] = useState('');
  const [goal, setGoal] = useState('');
  const [filesChanged, setFilesChanged] = useState('');
  const [verifyStatus, setVerifyStatus] = useState('passed');
  const [openRisks, setOpenRisks] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load(filterValue = filter) {
    setError('');
    try {
      const raw = await invoke<unknown>('harness_handoff_list', { taskId: filterValue.trim() || null });
      setHandoffs(parseHandoffs(raw));
    } catch (reason) {
      setError(`Could not load handoffs: ${String(reason)}`);
    }
  }

  useEffect(() => { void load(''); }, []);

  async function write(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const cleanTaskId = validateHarnessId(taskId, 'Task ID');
      const cleanFrom = validateHarnessId(fromAgent, 'From agent');
      const cleanTo = validateHarnessId(toAgent, 'To agent');
      const cleanGoal = validateHarnessText(goal, 'Goal', HARNESS_MAX_GOAL_CHARS, true);
      const cleanFiles = parseFileList(filesChanged);
      const cleanStatus = validateHarnessText(verifyStatus, 'Verification status', 32, true);
      const cleanRisks = parseRiskList(openRisks);
      const cleanNext = validateHarnessText(nextStep, 'Next step', HARNESS_MAX_NEXT_STEP_CHARS, true);
      const packet = parseHandoffPacket(await invoke<unknown>('harness_handoff_write', {
        taskId: cleanTaskId,
        fromAgent: cleanFrom,
        toAgent: cleanTo,
        goal: cleanGoal,
        filesChanged: cleanFiles,
        verifyStatus: cleanStatus,
        openRisks: cleanRisks,
        nextStep: cleanNext,
      }));
      setHandoffs(previous => [packet, ...(previous ?? []).filter(item => item.createdAt !== packet.createdAt || item.taskId !== packet.taskId)].slice(0, 100));
      setNotice(`Handoff written for ${packet.taskId} to ${packet.toAgent}.`);
    } catch (reason) {
      setError(`Could not write handoff: ${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }

  return <section className="kova-ops-panel" aria-labelledby="harness-handoff-heading">
    <div className="settings-row"><h2 id="harness-handoff-heading">Handoffs</h2><button type="button" disabled={busy} onClick={() => void load()}>Refresh handoffs</button></div>
    <p className="ops-hint">Typed handoff packets are capped at the newest 100. Finish task writes one automatically; this form writes one directly for mid-task transfers.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <form onSubmit={event => { event.preventDefault(); void load(); }} noValidate>
      <label>Filter by task ID (optional) <input value={filter} maxLength={64} disabled={busy} onChange={e => setFilter(e.target.value)} placeholder="All tasks" /></label>
      <button type="submit" disabled={busy}>Load handoffs</button>
    </form>
    <form onSubmit={write} noValidate>
      <h3>Write handoff</h3>
      <div className="settings-form">
        <label>Task ID <input required value={taskId} maxLength={64} disabled={busy} onChange={e => { setTaskId(e.target.value); setError(''); }} /></label>
        <label>From agent ID <input required value={fromAgent} maxLength={64} disabled={busy} onChange={e => { setFromAgent(e.target.value); setError(''); }} /></label>
        <label>To agent ID <input required value={toAgent} maxLength={64} disabled={busy} onChange={e => { setToAgent(e.target.value); setError(''); }} /></label>
        <label>Verification status <input required value={verifyStatus} maxLength={32} disabled={busy} onChange={e => { setVerifyStatus(e.target.value); setError(''); }} placeholder="passed / failed / pending" /></label>
      </div>
      <label>Goal <textarea rows={2} value={goal} maxLength={HARNESS_MAX_GOAL_CHARS} disabled={busy} onChange={e => { setGoal(e.target.value); setError(''); }} /></label>
      <label>Files changed (comma or newline separated) <textarea rows={2} value={filesChanged} disabled={busy} onChange={e => setFilesChanged(e.target.value)} /></label>
      <label>Open risks (comma or newline separated, optional) <textarea rows={2} value={openRisks} disabled={busy} onChange={e => setOpenRisks(e.target.value)} /></label>
      <label>Next step <textarea rows={2} value={nextStep} maxLength={HARNESS_MAX_NEXT_STEP_CHARS} disabled={busy} onChange={e => { setNextStep(e.target.value); setError(''); }} /></label>
      <button type="submit" disabled={busy || !taskId.trim() || !fromAgent.trim() || !toAgent.trim() || !goal.trim() || !nextStep.trim()}>{busy ? 'Working…' : 'Write handoff'}</button>
    </form>
    {handoffs === null ? <p>Loading handoffs…</p> : handoffs.length ? <ul>{handoffs.map((packet, index) => <li key={`${packet.taskId}-${packet.createdAt}-${index}`}>
      <strong>{packet.taskId}</strong> · {packet.fromAgent} → {packet.toAgent} · {packet.verifyStatus} · {new Date(packet.createdAt).toLocaleString()}
      <br />Goal: {packet.goal}
      {packet.filesChanged.length > 0 && <><br />Files: {packet.filesChanged.join(', ')}</>}
      {packet.openRisks.length > 0 && <><br />Risks: {packet.openRisks.join(', ')}</>}
      <br />Next: {packet.nextStep}
    </li>)}</ul> : <p>No handoffs recorded yet.</p>}
  </section>;
}

export default function HarnessTools() {
  const [repos, setRepos] = useState<string[]>([]);
  const [repo, setRepo] = useState('');
  const [path, setPath] = useState('');
  const [task, setTask] = useState('');
  const [trees, setTrees] = useState<Worktree[]>([]);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [desktopTools, setDesktopTools] = useState<{ id: string; installed: boolean; doctorOk: boolean; doctorStatus: string | null; failedChecks: string[]; installHint: string }[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [markdown, setMarkdown] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirtyTaskId, setDirtyTaskId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  async function loadRepos() {
    const list = await invoke<string[]>('harness_trusted_repos_list');
    setRepos(list);
    setRepo(current => list.includes(current) ? current : list[0] ?? '');
    if (!list.length) { setTrees([]); setChecks(null); }
  }
  useEffect(() => {
    if (isTauri()) void invoke<string[]>('harness_trusted_repos_list')
      .then(list => { setRepos(list); setRepo(list[0] ?? ''); }, reason => setError(String(reason)));
  }, []);
  useEffect(() => {
    setTrees([]); setChecks(null);
    if (!repo) return;
    let active = true;
    void invoke<Worktree[]>('harness_worktree_list', { repoCwd: repo })
      .then(list => { if (active) setTrees(list); }, reason => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [repo]);

  async function refreshTrees() {
    setTrees(await invoke<Worktree[]>('harness_worktree_list', { repoCwd: repo }));
  }
  function submitRepo(event: FormEvent) {
    event.preventDefault();
    if (path.trim()) void run(async () => {
      await invoke('harness_trusted_repo_add', { path: path.trim() });
      await loadRepos(); setPath(''); setNotice('Repository trusted.');
    });
  }
  function createTree(event: FormEvent) {
    event.preventDefault();
    if (repo && task.trim()) void run(async () => {
      await invoke('harness_worktree_create', { repoCwd: repo, taskId: task.trim() });
      await refreshTrees(); setTask(''); setNotice('Worktree created.');
    });
  }
  function removeTree(tree: Worktree, force = false) {
    if (force && !window.confirm(`Force-remove ${tree.path}? Uncommitted changes and ignored files in this worktree will be lost.`)) return;
    void run(async () => {
      try {
        const removed = await invoke<boolean>('harness_worktree_remove', { repoCwd: repo, taskId: tree.taskId, force });
        setDirtyTaskId(null);
        await refreshTrees();
        setNotice(removed ? 'Worktree removed.' : 'Worktree no longer exists.');
      } catch (reason) {
        const msg = String(reason);
        if (!force && msg.toLowerCase().includes('uncommitted changes')) setDirtyTaskId(tree.taskId);
        throw reason;
      }
    });
  }
  if (!isTauri()) return <main className="kova-diagnostics kova-ops ops-v1">
    <header>
      <div>
        <span className="ops-eyebrow">Operations · Harness</span>
        <h1>Harness tools</h1>
        <p>Manage trusted repositories, worktrees, orchestration, leases and handoffs.</p>
      </div>
      <button type="button" className="ops-btn" disabled>
        <Icon name="activity" size={15} />
        Refresh
      </button>
    </header>
    <OpsPreviewGrid
      message="Open the Tauri desktop app to manage trusted repositories, worktrees, orchestration, leases and handoffs."
      capabilities={[
        { icon: 'shield', title: 'Trusted repositories', description: 'Register canonical local repo paths before permitting mutating harness operations.', command: 'harness_trusted_repo_add' },
        { icon: 'branch', title: 'Worktree isolation', description: 'Create and safely remove task worktrees with dirty-worktree protection.', command: 'harness_worktree_create' },
        { icon: 'check-circle', title: 'Safety verification', description: 'Run repository verification checks and inspect pass/fail summaries.', command: 'harness_verify' },
        { icon: 'file-text', title: 'Skill drafts', description: 'Review, edit, and promote reusable markdown skill drafts generated from wins.', command: 'skill_draft_list' },
      ]}
    />
  </main>;
  return <main className="kova-diagnostics kova-ops ops-v1">
    <header>
      <div>
        <span className="ops-eyebrow">Operations · Harness</span>
        <h1>Harness tools</h1>
        <p>Manage trusted repositories, worktrees, orchestration, leases and handoffs.</p>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <section className="kova-ops-panel"><h2>Trusted repositories</h2>
      <form className="settings-form" onSubmit={submitRepo}>
        <label>Repository path <input required value={path} onChange={e => setPath(e.target.value)} /></label>
        <button disabled={busy || !path.trim()}>Trust repository</button>
      </form>
      {repos.length ? <ul>{repos.map(item => <li key={item}>{item} <button disabled={busy} onClick={() => {
        if (window.confirm('Remove this repository from the trusted list?')) void run(async () => {
          await invoke('harness_trusted_repo_remove', { path: item }); await loadRepos(); setNotice('Trust removed.');
        });
      }}>Remove trust</button></li>)}</ul> : <p>No trusted repositories.</p>}
    </section>
    <section className="kova-ops-panel"><h2>Worktrees &amp; verification</h2>
      <label>Repository <select value={repo} disabled={busy || !repos.length} onChange={e => setRepo(e.target.value)}>
        {!repos.length && <option value="">Trust a repository first</option>}{repos.map(item => <option key={item}>{item}</option>)}
      </select></label>
      <button disabled={busy || !repo} onClick={() => void run(async () => {
        const report = await invoke<{ ok: boolean; checks: Check[] }>('harness_verify', { repoCwd: repo });
        setChecks(report.checks); setNotice(report.ok ? 'Verification passed.' : 'Verification failed.');
      })}>Run verification</button>
      {checks && <ul>{checks.map(check => <li key={check.name}>{check.ok ? 'Passed' : 'Failed'} · {check.name} · {check.summary}</li>)}</ul>}
      <form className="settings-form" onSubmit={createTree}><label>Task ID <input required pattern="[A-Za-z0-9_-]+" value={task} onChange={e => setTask(e.target.value)} /></label>
        <button disabled={busy || !repo || !task.trim()}>Create worktree</button></form>
      {trees.length ? <ul>{trees.map(tree => <li key={tree.taskId}>{tree.branch} · {tree.path} <button disabled={busy} onClick={() => removeTree(tree, false)}>Remove</button>{dirtyTaskId === tree.taskId && <> <button disabled={busy} onClick={() => removeTree(tree, true)}>Force remove</button></>}</li>)}</ul> : <p>No worktrees listed.</p>}
    </section>
    <TaskOrchestrationPanel repo={repo} onWorktreesChanged={() => { void refreshTrees().catch(reason => setError(String(reason))); }} />
    <LeasePanel />
    <HandoffPanel />
    <RetryPlanPanel repo={repo} />
    <section className="kova-ops-panel"><h2>Desktop tool readiness</h2>
      <button disabled={busy} onClick={() => void run(async () => {
        setDesktopTools(await Promise.all(['deskdive', 'freefall'].map(id =>
          invoke<{ id: string; installed: boolean; doctorOk: boolean; doctorStatus: string | null; failedChecks: string[]; installHint: string }>('desktop_control_status', { id }))));
      })}>Check tools</button>
      <ul>{desktopTools.map(tool => <li key={tool.id}>{tool.id} · {tool.installed
        ? tool.id === 'deskdive' ? (tool.doctorStatus === 'ok' ? 'Doctor passed' : tool.doctorStatus === 'issues' ? `Doctor issues (${tool.failedChecks.length})` : 'Doctor unknown') : 'Installed'
        : 'Not installed'} {tool.id === 'deskdive' && tool.doctorStatus === 'issues' && tool.failedChecks.length > 0 ? ` — failed: ${tool.failedChecks.join(', ')}` : ''} {!tool.installed && tool.installHint}</li>)}</ul>
    </section>
    <section className="kova-ops-panel"><h2>Skill drafts</h2>
      <p>Suggestions use global reflection history. Review each draft for project-specific or sensitive content before saving.</p>
      <button disabled={busy} onClick={() => void run(async () => {
        setDrafts(await invoke<Draft[]>('skills_suggest_from_reflections', { minWins: 2 })); setDraft(null);
        setNotice('Skill suggestions refreshed.');
      })}>Find suggestions</button>
      {!drafts.length && <p>Suggestions require at least two winning lessons in a domain.</p>}
      <ul>{drafts.map(item => <li key={item.slug}><button onClick={() => { setDraft(item); setMarkdown(item.markdown); }}>{item.domain} · {item.winCount} lessons</button></li>)}</ul>
      {draft && <><p>Destination: {repo || 'Select a trusted repository'} / {draft.relativePath}</p>
        <textarea aria-label="Review skill markdown" rows={10} value={markdown} onChange={e => setMarkdown(e.target.value)} />
        <button disabled={busy || !repo || !markdown.trim()} onClick={() => void run(async () => {
          const saved = await invoke<string>('skills_write_draft', { repoCwd: repo, slug: draft.slug, markdown, overwrite: false });
          setNotice('Draft saved to ' + saved); setDraft(null);
        })}>Save new draft</button></>}
    </section>
  </main>;
}
