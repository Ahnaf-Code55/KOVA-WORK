import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  createRequestGate,
  formatEpochMs,
  isAgentBreaker,
  isAgentCardMatchResult,
  isBudgetCheckResult,
  isCliStatus,
  isReflectionEntry,
  isRouterEstimateResult,
  isRouterSelectResult,
  isRouterConfig,
  isRunnerRetryPlanResult,
  parseAgentCardMatchResult,
  parseBudgetConfig,
  parseRouterConfig,
  parseRouterEstimateResult,
  parseRouterSelectResult,
  parseRouterVaultNames,
  parseRunnerRetryPlanResult,
} from '../governorEvals';
import type {
  AgentBreaker,
  AgentCardMatchResult,
  BudgetCheckResult,
  BudgetConfig,
  CliStatus,
  ReflectionEntry,
  RouteConfig,
  RouteTier,
  RouterConfig,
  RouterEstimateResult,
  RouterSelectResult,
  RunnerRetryPlanResult,
} from '../governorEvals';
import { EmptyState, LoadingSkeleton } from '../UiStates';
import { GOVERNOR_REFLECTION_LIMIT, capList } from '../stressLimits';
import { parseRouteHealthStats } from '../desktopIpc';
import type { RouteHealthStats } from '../desktopIpc';
import { parseRetryStepResult } from '../retryTimeline';
import type { RetryStepResult } from '../retryTimeline';
import {
  isSchedulerMissionId,
  isSchedulerTarget,
  parseParsedSchedule,
  parseScheduledMission,
  parseScheduledMissionList,
  SCHEDULER_MISSION_CAP,
  SCHEDULER_NAME_MAX,
  SCHEDULER_PROMPT_MAX,
  SCHEDULER_TARGET_MAX,
} from '../schedulerUi';
import type { ParsedSchedule, ScheduledMission } from '../schedulerUi';
import { Icon } from './work-icons';
import OpsPreviewGrid from './OpsPreviewGrid';
import './diagnostics.css';
import './ops.css';
import './ops-v1.css';
import './page2.css';

const LOOP_HISTORY_CAP = 50;
const SCHEDULE_PREVIEW_DEBOUNCE_MS = 200;

export default function Governor() {
  const available = isTauri();
  const [breakers, setBreakers] = useState<AgentBreaker[]>([]);
  const [breakersLoading, setBreakersLoading] = useState(false);
  const [breakersError, setBreakersError] = useState('');
  const [resettingAgent, setResettingAgent] = useState<string | null>(null);

  const [clis, setClis] = useState<CliStatus[]>([]);
  const [cliLoading, setCliLoading] = useState(false);
  const [cliError, setCliError] = useState('');

  const [routeHealth, setRouteHealth] = useState<RouteHealthStats[]>([]);
  const [routeHealthLoading, setRouteHealthLoading] = useState(false);
  const [routeHealthError, setRouteHealthError] = useState('');

  const loadRouteHealth = useCallback(async () => {
    if (!available) return;
    setRouteHealthLoading(true);
    setRouteHealthError('');
    try {
      const res = await invoke<unknown>('router_health_stats');
      setRouteHealth(parseRouteHealthStats(res));
    } catch (reason) {
      setRouteHealthError(String(reason));
    } finally {
      setRouteHealthLoading(false);
    }
  }, [available]);

  useEffect(() => {
    void loadRouteHealth();
  }, [loadRouteHealth]);

  const [budget, setBudget] = useState<BudgetConfig>({ maxTurns: 40, maxMinutes: 30, maxCostUsd: 5 });
  const [budgetMessage, setBudgetMessage] = useState('');
  const [budgetError, setBudgetError] = useState('');
  const [savingBudget, setSavingBudget] = useState(false);

  const [usedTurns, setUsedTurns] = useState('12');
  const [usedMinutes, setUsedMinutes] = useState('8');
  const [usedCost, setUsedCost] = useState('1.2');
  const [budgetCheck, setBudgetCheck] = useState<BudgetCheckResult | null>(null);
  const [checkingBudget, setCheckingBudget] = useState(false);

  const [reflections, setReflections] = useState<ReflectionEntry[]>([]);
  const [reflectionsTotal, setReflectionsTotal] = useState(0);
  const [reflectionsLoading, setReflectionsLoading] = useState(false);
  const [reflectionsError, setReflectionsError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchDomain, setSearchDomain] = useState('');

  const [taskId, setTaskId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [domain, setDomain] = useState('');
  const [outcome, setOutcome] = useState('win');
  const [lesson, setLesson] = useState('');
  const [addingReflection, setAddingReflection] = useState(false);
  const [reflectionNotice, setReflectionNotice] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [loopHistory, setLoopHistory] = useState<(RetryStepResult & { reportedCostUsd: number; repoCwd: string | null })[]>([]);
  // shortcut: IPC cannot cancel an active step; invalidate its result when backend cancellation is available.
  const loopGeneration = useRef(0);
  const [loopRunning, setLoopRunning] = useState(false);
  const [loopPaused, setLoopPaused] = useState(false);
  const [loopError, setLoopError] = useState('');
  const [loopPrompt, setLoopPrompt] = useState('');
  const [loopRepoCwd, setLoopRepoCwd] = useState('');
  const [loopMessage, setLoopMessage] = useState('');

  const [routines, setRoutines] = useState<ScheduledMission[]>([]);
  const [routineError, setRoutineError] = useState('');
  const [routineNotice, setRoutineNotice] = useState('');
  const [routineLoading, setRoutineLoading] = useState(false);
  const [routineId, setRoutineId] = useState('');
  const [routineName, setRoutineName] = useState('');
  const [routinePrompt, setRoutinePrompt] = useState('');
  const [routineExpr, setRoutineExpr] = useState('');
  const [routineTarget, setRoutineTarget] = useState('notification');
  const [routinePreview, setRoutinePreview] = useState<ParsedSchedule | null>(null);
  const [routinePreviewErr, setRoutinePreviewErr] = useState('');
  const [dueCount, setDueCount] = useState<number | null>(null);

  /* ---------- Smart Model Router state ---------- */
  const [routerConfig, setRouterConfig] = useState<RouterConfig | null>(null);
  const [routerLoading, setRouterLoading] = useState(false);
  const [routerError, setRouterError] = useState('');
  const [routerConfigError, setRouterConfigError] = useState('');
  const [savingRouter, setSavingRouter] = useState(false);
  const [routerEditMode, setRouterEditMode] = useState(false);
  const [editedRoutes, setEditedRoutes] = useState<RouteConfig[]>([]);
  const [vaultNames, setVaultNames] = useState<string[] | null>(null);
  const [vaultError, setVaultError] = useState(false);
  const vaultGate = useRef(createRequestGate());

  const [selectModel, setSelectModel] = useState('');
  const [preferTier, setPreferTier] = useState('');
  const [selectResult, setSelectResult] = useState<RouterSelectResult | null>(null);
  const [selectingModel, setSelectingModel] = useState(false);

  const [estimateModel, setEstimateModel] = useState('');
  const [estimateRoute, setEstimateRoute] = useState('');
  const [estimateInputTokens, setEstimateInputTokens] = useState('1000');
  const [estimateOutputTokens, setEstimateOutputTokens] = useState('500');
  const [estimateResult, setEstimateResult] = useState<RouterEstimateResult | null>(null);
  const [estimatingCost, setEstimatingCost] = useState(false);

  const [cardSkill, setCardSkill] = useState('');
  const [cardResult, setCardResult] = useState<AgentCardMatchResult | null>(null);
  const [matchingCard, setMatchingCard] = useState(false);

  const [retryTaskId, setRetryTaskId] = useState('');
  const [retryFailures, setRetryFailures] = useState('0');
  const [retryLastError, setRetryLastError] = useState('');
  const [retryPlan, setRetryPlan] = useState<RunnerRetryPlanResult | null>(null);
  const [planningRetry, setPlanningRetry] = useState(false);

  const breakersGate = useRef(createRequestGate());
  const clisGate = useRef(createRequestGate());
  const budgetGate = useRef(createRequestGate());
  const budgetCheckGate = useRef(createRequestGate());
  const reflectionsGate = useRef(createRequestGate());
  const routerGate = useRef(createRequestGate());
  const routinesGate = useRef(createRequestGate());
  const schedulePreviewGate = useRef(createRequestGate());
  const schedulePreviewTimer = useRef<number | null>(null);

  function clearBudgetCheck() {
    budgetCheckGate.current.invalidate();
    setBudgetCheck(null);
    setCheckingBudget(false);
  }

  const loadBreakers = useCallback(async () => {
    if (!available) return;
    const token = breakersGate.current.next();
    setBreakersLoading(true);
    setBreakersError('');
    try {
      const res = await invoke<unknown>('harness_breaker_status');
      if (!breakersGate.current.isCurrent(token)) return;
      setBreakers(Array.isArray(res) ? res.filter(isAgentBreaker) : []);
    } catch (reason) {
      if (!breakersGate.current.isCurrent(token)) return;
      setBreakersError(String(reason));
    } finally {
      if (breakersGate.current.isCurrent(token)) setBreakersLoading(false);
    }
  }, [available]);

  const loadClis = useCallback(async () => {
    if (!available) return;
    const token = clisGate.current.next();
    setCliLoading(true);
    setCliError('');
    try {
      const res = await invoke<unknown>('harness_cli_status');
      if (!clisGate.current.isCurrent(token)) return;
      setClis(Array.isArray(res) ? res.filter(isCliStatus) : []);
    } catch (reason) {
      if (!clisGate.current.isCurrent(token)) return;
      setCliError(String(reason));
    } finally {
      if (clisGate.current.isCurrent(token)) setCliLoading(false);
    }
  }, [available]);

  const loadBudget = useCallback(async () => {
    if (!available) return;
    const token = budgetGate.current.next();
    setBudgetError('');
    try {
      const res = await invoke<unknown>('harness_budget_read');
      if (!budgetGate.current.isCurrent(token)) return;
      setBudget(parseBudgetConfig(res));
    } catch (reason) {
      if (!budgetGate.current.isCurrent(token)) return;
      setBudgetError(String(reason));
    }
  }, [available]);

  const loadRouterConfig = useCallback(async () => {
    if (!available) return;
    const token = routerGate.current.next();
    setRouterLoading(true);
    setRouterConfigError('');
    try {
      const res = await invoke<unknown>('router_config_read');
      if (!routerGate.current.isCurrent(token)) return;
      if (!isRouterConfig(res)) throw new Error('Malformed router config response.');
      setRouterConfig(res);
      setEditedRoutes(res.routes.map(r => ({ ...r })));
    } catch (reason) {
      if (!routerGate.current.isCurrent(token)) return;
      setRouterConfigError(String(reason));
    } finally {
      if (routerGate.current.isCurrent(token)) setRouterLoading(false);
    }
  }, [available]);

  const loadReflections = useCallback(async (query: string, domainFilter: string) => {
    if (!available) return;
    const token = reflectionsGate.current.next();
    setReflectionsLoading(true);
    setReflectionsError('');
    try {
      const res = await invoke<unknown>('harness_reflection_search', {
        query: query.trim() || null,
        domain: domainFilter.trim() || null,
        limit: GOVERNOR_REFLECTION_LIMIT,
      });
      if (!reflectionsGate.current.isCurrent(token)) return;
      const validated = Array.isArray(res) ? res.filter(isReflectionEntry) : [];
      const bounded = capList(validated, GOVERNOR_REFLECTION_LIMIT);
      setReflections(bounded.items);
      setReflectionsTotal(bounded.total);
    } catch (reason) {
      if (!reflectionsGate.current.isCurrent(token)) return;
      setReflectionsError(String(reason));
    } finally {
      if (reflectionsGate.current.isCurrent(token)) setReflectionsLoading(false);
    }
  }, [available]);

  const loadRoutines = useCallback(async () => {
    if (!available) return;
    const token = routinesGate.current.next();
    setRoutineLoading(true);
    setRoutineError('');
    try {
      const [listRaw, dueRaw] = await Promise.all([
        invoke<unknown>('scheduler_list'),
        invoke<unknown>('scheduler_due_missions', { nowMs: Date.now(), advance: false }),
      ]);
      if (!routinesGate.current.isCurrent(token)) return;
      setRoutines(parseScheduledMissionList(listRaw));
      setDueCount(parseScheduledMissionList(dueRaw).length);
    } catch (reason) {
      if (!routinesGate.current.isCurrent(token)) return;
      setRoutineError(String(reason));
    } finally {
      if (routinesGate.current.isCurrent(token)) setRoutineLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (!available) return;
    void loadBreakers();
    void loadClis();
    void loadBudget();
    void loadRouterConfig();
    void loadReflections('', '');
    void loadRoutines();
    return () => {
      breakersGate.current.invalidate();
      clisGate.current.invalidate();
      budgetGate.current.invalidate();
      budgetCheckGate.current.invalidate();
      reflectionsGate.current.invalidate();
      routerGate.current.invalidate();
      routinesGate.current.invalidate();
      schedulePreviewGate.current.invalidate();
      if (schedulePreviewTimer.current !== null) {
        window.clearTimeout(schedulePreviewTimer.current);
        schedulePreviewTimer.current = null;
      }
    };
  }, [available, loadBreakers, loadClis, loadBudget, loadRouterConfig, loadReflections, loadRoutines]);

  const loadVaultNames = useCallback(async () => {
    const token = vaultGate.current.next();
    setVaultNames(null);
    setVaultError(false);
    try {
      const names = parseRouterVaultNames(await invoke<unknown>('secrets_list'));
      if (vaultGate.current.isCurrent(token)) setVaultNames(names);
    } catch {
      if (vaultGate.current.isCurrent(token)) setVaultError(true);
    }
  }, []);

  useEffect(() => {
    if (!available || !routerEditMode) return;
    void loadVaultNames();
    return () => vaultGate.current.invalidate();
  }, [available, routerEditMode, loadVaultNames]);

  const referencesReady = vaultNames !== null && editedRoutes
    .every(route => !route.secretName || vaultNames.includes(route.secretName));

  async function refreshAll() {
    if (!available || refreshing) return;
    setRefreshing(true);
    setBudgetMessage('');
    try {
      await Promise.all([
        loadBreakers(),
        loadClis(),
        loadBudget(),
        loadRouterConfig(),
        loadReflections(searchQuery, searchDomain),
        loadRoutines(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }

  async function resetBreaker(id: string) {
    if (!available || resettingAgent) return;
    setResettingAgent(id);
    setBreakersError('');
    try {
      await invoke('harness_breaker_reset', { agentId: id });
      await loadBreakers();
    } catch (reason) {
      setBreakersError(`Could not reset ${id}: ${String(reason)}`);
    } finally {
      setResettingAgent(null);
    }
  }

  async function saveBudget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || savingBudget) return;
    setSavingBudget(true);
    setBudgetMessage('');
    setBudgetError('');
    try {
      const payload = {
        maxTurns: Number(budget.maxTurns),
        maxMinutes: Number(budget.maxMinutes),
        maxCostUsd: Number(budget.maxCostUsd),
      };
      if (!Number.isFinite(payload.maxTurns) || payload.maxTurns <= 0) {
        throw new Error('Max turns must be a positive number.');
      }
      if (!Number.isFinite(payload.maxMinutes) || payload.maxMinutes <= 0) {
        throw new Error('Max minutes must be a positive number.');
      }
      if (!Number.isFinite(payload.maxCostUsd) || payload.maxCostUsd <= 0) {
        throw new Error('Max cost USD must be a positive number.');
      }
      budgetGate.current.invalidate();
      clearBudgetCheck();
      await invoke('harness_budget_write', { payload });
      budgetGate.current.invalidate();
      clearBudgetCheck();
      setBudget(payload);
      setBudgetMessage('Budget limits saved.');
    } catch (reason) {
      setBudgetError(String(reason));
    } finally {
      setSavingBudget(false);
    }
  }

  async function runBudgetCheck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || checkingBudget) return;
    const token = budgetCheckGate.current.next();
    setCheckingBudget(true);
    setBudgetError('');
    try {
      const res = await invoke<unknown>('harness_budget_check', {
        usedTurns: Math.max(0, Math.trunc(Number(usedTurns) || 0)),
        usedMinutes: Math.max(0, Number(usedMinutes) || 0),
        usedCostUsd: Math.max(0, Number(usedCost) || 0),
      });
      if (!budgetCheckGate.current.isCurrent(token)) return;
      if (!isBudgetCheckResult(res)) throw new Error('Malformed budget check response.');
      setBudgetCheck(res);
    } catch (reason) {
      if (!budgetCheckGate.current.isCurrent(token)) return;
      setBudgetError(String(reason));
    } finally {
      if (budgetCheckGate.current.isCurrent(token)) setCheckingBudget(false);
    }
  }

  async function searchReflections(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available) return;
    await loadReflections(searchQuery, searchDomain);
  }

  async function addReflection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || addingReflection) return;
    if (!taskId.trim() || !agentId.trim() || !domain.trim() || !lesson.trim()) {
      setReflectionsError('Task ID, agent ID, domain, and lesson are required.');
      return;
    }
    setAddingReflection(true);
    setReflectionsError('');
    setReflectionNotice('');
    try {
      await invoke('harness_reflection_add', {
        taskId: taskId.trim(),
        agentId: agentId.trim(),
        domain: domain.trim(),
        outcome: outcome.trim() || 'note',
        lesson: lesson.trim(),
      });
      setTaskId('');
      setLesson('');
      setReflectionNotice('Reflection saved to Harness² memory.');
      await loadReflections(searchQuery, searchDomain);
    } catch (reason) {
      setReflectionsError(String(reason));
    } finally {
      setAddingReflection(false);
    }
  }

  /* ---------- Smart Model Router handlers ---------- */

  async function saveRouterConfig() {
    if (!available || !routerConfig || savingRouter || !referencesReady) return;
    setSavingRouter(true);
    setRouterConfigError('');
    setRouterMessage('');
    try {
      const config: RouterConfig = {
        version: routerConfig.version,
        defaultTier: routerConfig.defaultTier,
        autoEscalateAfterFailures: routerConfig.autoEscalateAfterFailures,
        routes: editedRoutes.map(r => ({
          ...r,
          secretName: r.secretName?.trim() ? r.secretName.trim() : null,
        })),
      };
      const res = await invoke<unknown>('router_config_write', { config });
      if (!isRouterConfig(res)) throw new Error('Malformed router config write response.');
      setRouterConfig(res);
      setRouterEditMode(false);
      setEditedRoutes(res.routes.map(r => ({ ...r })));
      setRouterMessage('Route config saved.');
    } catch (reason) {
      setRouterConfigError(String(reason));
    } finally {
      setSavingRouter(false);
    }
  }

  const [routerMessage, setRouterMessage] = useState('');

  async function runModelSelect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || selectingModel) return;
    setSelectingModel(true);
    setSelectResult(null);
    try {
      const res = await invoke<unknown>('router_select_model', {
        model: selectModel.trim() || null,
        preferTier: preferTier.trim() || null,
      });
      if (!isRouterSelectResult(res)) throw new Error('Malformed model select response.');
      setSelectResult(res);
    } catch (reason) {
      setRouterError(String(reason));
    } finally {
      setSelectingModel(false);
    }
  }

  async function runCostEstimate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || estimatingCost) return;
    setEstimatingCost(true);
    setEstimateResult(null);
    try {
      const res = await invoke<unknown>('router_estimate_cost', {
        model: estimateModel.trim() || null,
        inputTokens: Number(estimateInputTokens) || 0,
        outputTokens: Number(estimateOutputTokens) || 0,
        route: estimateRoute.trim() || null,
      });
      if (!isRouterEstimateResult(res)) throw new Error('Malformed cost estimate response.');
      setEstimateResult(res);
    } catch (reason) {
      setRouterError(String(reason));
    } finally {
      setEstimatingCost(false);
    }
  }

  async function matchAgentCard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || matchingCard) return;
    setMatchingCard(true);
    setCardResult(null);
    try {
      const res = await invoke<unknown>('harness_agent_card_match', {
        skill: cardSkill.trim(),
      });
      if (!isAgentCardMatchResult(res)) throw new Error('Malformed agent card match response.');
      setCardResult(res);
    } catch (reason) {
      setRouterError(String(reason));
    } finally {
      setMatchingCard(false);
    }
  }

  async function planRetry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || planningRetry) return;
    setPlanningRetry(true);
    setRetryPlan(null);
    try {
      const res = await invoke<unknown>('runner_retry_plan', {
        taskId: retryTaskId.trim(),
        failureCount: Number(retryFailures) || 0,
        lastError: retryLastError.trim() || null,
      });
      if (!isRunnerRetryPlanResult(res)) throw new Error('Malformed retry plan response.');
      setRetryPlan(res);
    } catch (reason) {
      setRouterError(String(reason));
    } finally {
      setPlanningRetry(false);
    }
  }

  const turnsPct = budget.maxTurns > 0
    ? Math.min(100, Math.round(((Number(usedTurns) || 0) / budget.maxTurns) * 100))
    : 0;

  const routeTiers: { id: RouteTier; label: string }[] = [
    { id: 'fast', label: 'Fast' },
    { id: 'balanced', label: 'Balanced' },
    { id: 'frontier', label: 'Frontier' },
  ];

  async function runSelfHealingStep() {
    if (!available || loopRunning || loopPaused || !loopPrompt.trim()) return;
    setLoopRunning(true);
    setLoopError('');
    setLoopMessage('');
    const prev = loopHistory[loopHistory.length - 1];
    const generation = ++loopGeneration.current;
    const reportedCostUsd = Math.max(0, Number(usedCost) || 0);
    const repoCwd = loopRepoCwd.trim() || null;
    try {
      const raw = await invoke<unknown>('runner_retry_step', {
        taskId: (taskId.trim() || 'self-heal-task'),
        agentId: (agentId.trim() || 'kova-lead'),
        prompt: loopPrompt.trim(),
        domain: domain.trim() || null,
        repoCwd,
        attempt: prev ? prev.attempt : 0,
        maxAttempts: 3,
        usedTurns: Math.max(0, Math.trunc(Number(usedTurns) || 0)),
        usedMinutes: Math.max(0, Number(usedMinutes) || 0),
        usedCostUsd: Math.max(0, Number(usedCost) || 0),
        lastError: prev?.handoffPacket.summary ?? null,
      });
      if (generation !== loopGeneration.current) return;
      const step = parseRetryStepResult(raw);
      setLoopHistory(cur => [...cur, { ...step, reportedCostUsd, repoCwd }].slice(-LOOP_HISTORY_CAP));
      setLoopMessage(`Attempt ${step.attempt}/${step.maxAttempts}: ${step.status} — ${step.reason}`);
    } catch (reason) {
      if (generation === loopGeneration.current) setLoopError(String(reason));
    } finally {
      if (generation === loopGeneration.current) setLoopRunning(false);
    }
  }

  async function rollbackCheckpoint(cpId: string, repoCwd: string | null) {
    if (!available || !cpId || !repoCwd) return;
    if (!window.confirm(`Restore checkpoint ${cpId} in ${repoCwd}? This resets tracked files and the index to the snapshot.`)) return;
    setLoopError('');
    try {
      await invoke('checkpoint_restore', { id: cpId, repoCwd });
      setLoopMessage(`Rolled back to checkpoint ${cpId}.`);
    } catch (reason) {
      setLoopError(String(reason));
    }
  }

  function clearSchedulePreview() {
    if (schedulePreviewTimer.current !== null) {
      window.clearTimeout(schedulePreviewTimer.current);
      schedulePreviewTimer.current = null;
    }
    schedulePreviewGate.current.invalidate();
    setRoutinePreview(null);
    setRoutinePreviewErr('');
  }

  function previewSchedule(expr: string) {
    setRoutineExpr(expr);
    if (schedulePreviewTimer.current !== null) {
      window.clearTimeout(schedulePreviewTimer.current);
      schedulePreviewTimer.current = null;
    }
    const token = schedulePreviewGate.current.next();
    const trimmed = expr.trim();
    if (!available || !trimmed) {
      setRoutinePreview(null);
      setRoutinePreviewErr('');
      return;
    }
    schedulePreviewTimer.current = window.setTimeout(() => {
      schedulePreviewTimer.current = null;
      void invoke<unknown>('scheduler_parse', { expression: trimmed })
        .then(raw => {
          if (!schedulePreviewGate.current.isCurrent(token)) return;
          setRoutinePreview(parseParsedSchedule(raw));
          setRoutinePreviewErr('');
        })
        .catch(reason => {
          if (!schedulePreviewGate.current.isCurrent(token)) return;
          setRoutinePreview(null);
          setRoutinePreviewErr(String(reason));
        });
    }, SCHEDULE_PREVIEW_DEBOUNCE_MS);
  }

  async function saveRoutine(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || routineLoading) return;
    setRoutineError('');
    setRoutineNotice('');
    if (!isSchedulerMissionId(routineId.trim())) {
      setRoutineError('ID must be 1–64 chars using letters, numbers, hyphens, or underscores.');
      return;
    }
    if (!routineName.trim() || routineName.trim().length > SCHEDULER_NAME_MAX) {
      setRoutineError(`Name must be 1–${SCHEDULER_NAME_MAX} chars.`);
      return;
    }
    if (!routinePrompt.trim() || routinePrompt.trim().length > SCHEDULER_PROMPT_MAX) {
      setRoutineError(`Prompt must be 1–${SCHEDULER_PROMPT_MAX} chars.`);
      return;
    }
    if (!isSchedulerTarget(routineTarget.trim())) {
      setRoutineError(`Target must be notification, relay:<room>, or job_queue (max ${SCHEDULER_TARGET_MAX} chars).`);
      return;
    }
    setRoutineLoading(true);
    try {
      parseScheduledMission(await invoke<unknown>('scheduler_upsert', {
        id: routineId.trim(),
        name: routineName.trim(),
        prompt: routinePrompt.trim(),
        expression: routineExpr.trim(),
        target: routineTarget.trim(),
      }));
      setRoutineNotice(`Saved routine '${routineId.trim()}'.`);
      setRoutineId('');
      setRoutineName('');
      setRoutinePrompt('');
      setRoutineExpr('');
      clearSchedulePreview();
      await loadRoutines();
    } catch (reason) {
      setRoutineError(String(reason));
    } finally {
      setRoutineLoading(false);
    }
  }

  async function toggleRoutine(id: string, paused: boolean) {
    if (!available || routineLoading) return;
    setRoutineError('');
    try {
      parseScheduledMission(await invoke<unknown>('scheduler_toggle', { id, paused }));
      await loadRoutines();
    } catch (reason) {
      setRoutineError(String(reason));
    }
  }

  async function deleteRoutine(id: string) {
    if (!available || routineLoading) return;
    setRoutineError('');
    setRoutineNotice('');
    try {
      const remaining = parseScheduledMissionList(await invoke<unknown>('scheduler_delete', { id }));
      setRoutines(remaining);
      if (routineId === id) {
        setRoutineId('');
        setRoutineName('');
        setRoutinePrompt('');
        setRoutineExpr('');
        clearSchedulePreview();
      }
      setRoutineNotice(`Deleted routine '${id}'.`);
    } catch (reason) {
      setRoutineError(String(reason));
    }
  }

  return <main className="kova-diagnostics kova-ops ops-v1">
    <header>
      <div>
        <span className="ops-eyebrow">Operations · Governance</span>
        <h1>Governor &amp; CLI readiness</h1>
        <p>Circuit breakers, budget preflight limits, Smart Model Router, Harness² agent cards, retry planner, and local CLI availability.</p>
      </div>
      <button type="button" className="ops-btn" disabled={!available || refreshing} onClick={() => void refreshAll()}>
        <Icon name="activity" size={15} />
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </header>

    {!available ? <OpsPreviewGrid
      message="Open the Tauri desktop app to inspect live harness breakers, budget limits, router config, and local CLIs."
      capabilities={[
        { icon: 'shield', title: 'Agent circuit breakers', description: 'Track open, half-open, and closed breakers per agent with failure counts and resets.', command: 'harness_breaker_status' },
        { icon: 'activity', title: 'Budget preflight limits', description: 'Enforce max turns, max minutes, and spend ceilings before launching runs.', command: 'harness_budget_read' },
        { icon: 'branch', title: 'Smart Model Router', description: 'Configure task-tier routing rules backed by Vault-stored provider key names.', command: 'router_health_stats' },
        { icon: 'layers', title: 'Harness² agent cards', description: 'Review per-agent roles, guardrails, and runtime retry policies.', command: 'harness_agents' },
        { icon: 'calendar', title: 'Scheduled routines', description: 'Manage cron schedules and preview upcoming trigger times locally.', command: 'scheduler_list' },
        { icon: 'folder', title: 'Local CLI readiness', description: 'Probe installed coding CLIs and confirm executable availability.', command: 'cli_status' },
      ]}
    /> : <>
      <section className="kova-ops-panel" aria-labelledby="gov-breakers-heading">
        <div className="kova-ops-head">
          <h2 id="gov-breakers-heading">Agent circuit breakers</h2>
          <span className="kova-ops-meta">{breakers.length} tracked</span>
        </div>
        {breakersError && <div className="ops-alert" role="alert">
          <span>{breakersError}</span>
          <button type="button" className="ops-btn ops-btn--sm" onClick={() => void loadBreakers()} disabled={breakersLoading}>Retry breakers</button>
        </div>}
        {breakersLoading && !breakers.length ? <LoadingSkeleton label="Loading circuit breakers…" count={3} variant="card" />
          : breakers.length === 0 ? <EmptyState
            title="No breaker state recorded yet"
            description="Breakers trip automatically when an agent hits consecutive failures."
          />
          : <div className="kova-ops-grid">{breakers.map(b => <article className="kova-ops-card" key={b.agentId}>
            <div className="kova-ops-card-head">
              <strong>{b.agentId}</strong>
              <span className="kova-ops-badge" data-state={b.state}>{b.state.replace('_', ' ')}</span>
            </div>
            <p className="kova-ops-meta">
              <span>Failures: {b.consecutiveFailures}/{b.maxFailures}</span>
              <span>Cooldown: {Math.round(b.cooldownMs / 1000)}s</span>
            </p>
            <p className="kova-ops-meta">Updated {formatEpochMs(b.updatedAtMs)}</p>
            <button type="button" className="ops-btn ops-btn--sm" disabled={resettingAgent === b.agentId} onClick={() => void resetBreaker(b.agentId)}>
              {resettingAgent === b.agentId ? 'Resetting…' : 'Reset breaker'}
            </button>
          </article>)}</div>}
      </section>

      <section className="kova-ops-panel" aria-labelledby="gov-cli-heading">
        <div className="kova-ops-head">
          <h2 id="gov-cli-heading">Local CLI readiness</h2>
          <span className="kova-ops-meta">{clis.filter(c => c.available).length}/{clis.length} available</span>
        </div>
        {cliError && <div className="ops-alert" role="alert">
          <span>{cliError}</span>
          <button type="button" className="ops-btn ops-btn--sm" onClick={() => void loadClis()} disabled={cliLoading}>Retry CLIs</button>
        </div>}
        {cliLoading && !clis.length ? <LoadingSkeleton label="Checking local CLIs…" count={4} variant="card" />
          : clis.length === 0 ? <EmptyState title="No local CLI status reported" />
          : <div className="kova-ops-grid">{clis.map(c => <article className="kova-ops-card" key={c.name}>
            <div className="kova-ops-card-head">
              <strong>{c.name}</strong>
              <span className="kova-ops-badge" data-state={c.available ? 'available' : 'missing'}>
                {c.available ? 'Ready' : 'Missing'}
              </span>
            </div>
          </article>)}</div>}
      </section>

      <section className="kova-ops-panel" aria-labelledby="gov-budget-heading">
        <div className="kova-ops-head">
          <h2 id="gov-budget-heading">Budget guardrails &amp; preflight check</h2>
          <span className="kova-ops-meta">Limits apply per harness run</span>
        </div>
        {budgetError && <div className="ops-alert" role="alert"><span>{budgetError}</span></div>}
        {budgetMessage && <p className="ops-success" role="status">{budgetMessage}</p>}
        <div className="ops-budget-grid">
          <div className="ops-subpanel">
            <h3>Budget limits</h3>
            <form className="kova-ops-form" onSubmit={saveBudget}>
              <div className="kova-ops-fields">
                <div className="kova-ops-field">
                  <label htmlFor="budget-turns">Max turns</label>
                  <input id="budget-turns" type="number" min={1} value={budget.maxTurns} disabled={savingBudget}
                    onChange={e => { setBudget(b => ({ ...b, maxTurns: Number(e.target.value) })); setBudgetMessage(''); clearBudgetCheck(); }} />
                </div>
                <div className="kova-ops-field">
                  <label htmlFor="budget-minutes">Max minutes</label>
                  <input id="budget-minutes" type="number" min={1} step="0.5" value={budget.maxMinutes} disabled={savingBudget}
                    onChange={e => { setBudget(b => ({ ...b, maxMinutes: Number(e.target.value) })); setBudgetMessage(''); clearBudgetCheck(); }} />
                </div>
                <div className="kova-ops-field">
                  <label htmlFor="budget-cost">Max cost (USD)</label>
                  <input id="budget-cost" type="number" min={0.1} step="0.1" value={budget.maxCostUsd} disabled={savingBudget}
                    onChange={e => { setBudget(b => ({ ...b, maxCostUsd: Number(e.target.value) })); setBudgetMessage(''); clearBudgetCheck(); }} />
                </div>
              </div>
              <div className="kova-ops-row">
                <button type="submit" className="kova-ops-primary" disabled={savingBudget}>
                  <Icon name="shield" size={14} />
                  {savingBudget ? 'Saving…' : 'Save limits'}
                </button>
                <span className="ops-hint">Fields lock while limits are saving.</span>
              </div>
            </form>
          </div>

          <div className="ops-subpanel">
            <h3>Preflight check</h3>
            <form className="kova-ops-form" onSubmit={runBudgetCheck}>
              <div className="kova-ops-fields">
                <div className="kova-ops-field">
                  <label htmlFor="check-turns">Simulated turns used</label>
                  <input id="check-turns" type="number" min={0} value={usedTurns}
                    onChange={e => { setUsedTurns(e.target.value); clearBudgetCheck(); }} />
                </div>
                <div className="kova-ops-field">
                  <label htmlFor="check-minutes">Simulated minutes used</label>
                  <input id="check-minutes" type="number" min={0} step="0.5" value={usedMinutes}
                    onChange={e => { setUsedMinutes(e.target.value); clearBudgetCheck(); }} />
                </div>
                <div className="kova-ops-field">
                  <label htmlFor="check-cost">Simulated cost (USD)</label>
                  <input id="check-cost" type="number" min={0} step="0.1" value={usedCost}
                    onChange={e => { setUsedCost(e.target.value); clearBudgetCheck(); }} />
                </div>
              </div>
              <div className="kova-ops-meter" role="progressbar" aria-label="Turn usage" aria-valuenow={turnsPct} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${turnsPct}%` }} />
              </div>
              <div className="kova-ops-row">
                <button type="submit" className="ops-btn" disabled={checkingBudget}>
                  {checkingBudget ? 'Checking…' : 'Check preflight'}
                </button>
                {budgetCheck && <>
                  <span className="kova-ops-badge" data-state={budgetCheck.status}>{budgetCheck.status}</span>
                  <span className="kova-ops-meta">{budgetCheck.reason}</span>
                </>}
              </div>
            </form>
          </div>
        </div>
      </section>

      {/* ---------- Smart Model Router: config ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-router-heading">
        <div className="kova-ops-head">
          <h2 id="gov-router-heading">Smart Model Router</h2>
          <span className="kova-ops-meta">{routerConfig ? routerConfig.routes.length : 0} routes</span>
        </div>
        {routerConfigError && <div className="ops-alert" role="alert">
          <span>{routerConfigError}</span>
          <button type="button" className="ops-btn ops-btn--sm" onClick={() => void loadRouterConfig()} disabled={routerLoading}>Retry router</button>
        </div>}
        {routerError && <div className="ops-alert" role="alert"><span>{routerError}</span></div>}
        {routerMessage && <p className="ops-success" role="status">{routerMessage}</p>}
        {routerLoading && !routerConfig ? <LoadingSkeleton label="Loading router config…" count={3} variant="card" />
          : routerConfig ? (
          <>
            <div className="kova-ops-table-wrap">
              <table>
                <thead>
                  <tr><th>Route</th><th>Provider / model</th><th>Tier</th><th>Priority</th><th>Enabled</th><th>Vault secretName</th></tr>
                </thead>
                <tbody>
                  {routerConfig.routes.map(cfg => (
                    <tr key={cfg.id}>
                      <td>{cfg.id}</td>
                      <td>{cfg.provider} / {cfg.model}</td>
                      <td>{cfg.tier}</td>
                      <td>{cfg.priority}</td>
                      <td>{cfg.enabled ? 'Yes' : 'No'}</td>
                      <td>{cfg.secretName ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="kova-ops-row">
              <button type="button" className="ops-btn" disabled={savingRouter || routerEditMode} onClick={() => setRouterEditMode(true)}>
                {routerEditMode ? 'Editing…' : 'Edit routes'}
              </button>
              <button type="button" className="ops-btn" disabled={savingRouter || !routerEditMode || !referencesReady} onClick={() => void saveRouterConfig()}>
                {savingRouter ? 'Saving…' : 'Save routes'}
              </button>
              <button type="button" className="ops-btn ops-btn--ghost" disabled={!routerEditMode} onClick={() => { setRouterEditMode(false); setEditedRoutes(routerConfig.routes.map(r => ({ ...r }))); }}>
                Cancel
              </button>
            </div>
            {routerEditMode && (
              <div className="kova-ops-form">
                {vaultError && <p role="alert">Could not load vault references. <button type="button" onClick={() => void loadVaultNames()}>Retry</button></p>}
                {vaultNames === null && !vaultError && <p role="status">Loading vault references…</p>}
                {editedRoutes.map(cfg => (
                  <div key={cfg.id} className="kova-ops-fields">
                    <div className="kova-ops-field">
                      <label>{cfg.id} tier</label>
                      <select value={cfg.tier} onChange={e => setEditedRoutes(rs => rs.map(r => r.id === cfg.id ? { ...r, tier: e.target.value as RouteTier } : r))}>
                        {routeTiers.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                      </select>
                    </div>
                    <div className="kova-ops-field">
                      <label>{cfg.id} priority</label>
                      <input type="number" min={0} value={cfg.priority} onChange={e => setEditedRoutes(rs => rs.map(r => r.id === cfg.id ? { ...r, priority: Math.max(0, Number(e.target.value) || 0) } : r))} />
                    </div>
                    <div className="kova-ops-field">
                      <label>{cfg.id} enabled</label>
                      <input type="checkbox" checked={cfg.enabled} onChange={e => setEditedRoutes(rs => rs.map(r => r.id === cfg.id ? { ...r, enabled: e.target.checked } : r))} />
                    </div>
                    <div className="kova-ops-field">
                      <label htmlFor={`router-secret-${cfg.id}`}>{cfg.id} vault reference</label>
                      <select id={`router-secret-${cfg.id}`} disabled={!vaultNames || savingRouter}
                        value={cfg.secretName && !vaultNames?.includes(cfg.secretName) ? '!' : cfg.secretName ?? ''}
                        onChange={e => setEditedRoutes(rs => rs.map(r => r.id === cfg.id ? { ...r, secretName: e.target.value || null } : r))}>
                        {cfg.secretName && !vaultNames?.includes(cfg.secretName) && <option value="!" disabled>Reference unavailable — choose or clear</option>}
                        <option value="">No vault reference</option>
                        {vaultNames?.map(secret => <option key={secret} value={secret}>{secret}</option>)}
                      </select>
                      <span className="ops-hint">Add credentials in Vault, then select their name here.</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : <EmptyState title="No router config available" />}

        {/* ---------- Model selector tester ---------- */}
        <div className="kova-ops-panel-sub" aria-labelledby="gov-router-select-heading">
          <h3 id="gov-router-select-heading">Model selector (dry-run)</h3>
          <form className="kova-ops-form" onSubmit={runModelSelect}>
            <div className="kova-ops-fields">
              <div className="kova-ops-field">
                <label htmlFor="router-model">Model</label>
                <input id="router-model" value={selectModel} placeholder="claude-3-5-sonnet" onChange={e => setSelectModel(e.target.value)} />
              </div>
              <div className="kova-ops-field">
                <label htmlFor="router-prefer-tier">Prefer tier (optional)</label>
                <select id="router-prefer-tier" value={preferTier} onChange={e => setPreferTier(e.target.value)}>
                  <option value="">Any tier</option>
                  {routeTiers.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </div>
            </div>
            <div className="kova-ops-row">
              <button type="submit" className="kova-ops-primary" disabled={selectingModel}>
                {selectingModel ? 'Selecting…' : 'Select model'}
              </button>
            </div>
          </form>
          {selectResult && (
            <div className="kova-ops-card">
              <div className="kova-ops-card-head">
                <strong>Selection result</strong>
                <span className="kova-ops-badge" data-state={selectResult.escalated ? 'escalated' : 'ok'}>{selectResult.escalated ? 'Escalated' : 'Normal'}</span>
              </div>
              <p className="kova-ops-meta">{selectResult.reason}</p>
              <p className="kova-ops-meta">Fallback chain: {selectResult.fallbackChain.join(' → ')}</p>
              {selectResult.skippedProviders.length > 0 && (
                <p className="kova-ops-meta">Skipped providers: {selectResult.skippedProviders.join(', ')}</p>
              )}
            </div>
          )}
        </div>

        {/* ---------- Cost estimate ---------- */}
        <div className="kova-ops-panel-sub" aria-labelledby="gov-router-estimate-heading">
          <h3 id="gov-router-estimate-heading">Cost estimate (dry-run)</h3>
          <form className="kova-ops-form" onSubmit={runCostEstimate}>
            <div className="kova-ops-fields">
              <div className="kova-ops-field">
                <label htmlFor="estimate-model">Model</label>
                <input id="estimate-model" value={estimateModel} placeholder="claude-3-5-sonnet" onChange={e => setEstimateModel(e.target.value)} />
              </div>
              <div className="kova-ops-field">
                <label htmlFor="estimate-route">Route (optional)</label>
                <input id="estimate-route" value={estimateRoute} placeholder="fast" onChange={e => setEstimateRoute(e.target.value)} />
              </div>
              <div className="kova-ops-field">
                <label htmlFor="estimate-input-tokens">Input tokens</label>
                <input id="estimate-input-tokens" type="number" min={0} value={estimateInputTokens} onChange={e => setEstimateInputTokens(e.target.value)} />
              </div>
              <div className="kova-ops-field">
                <label htmlFor="estimate-output-tokens">Output tokens</label>
                <input id="estimate-output-tokens" type="number" min={0} value={estimateOutputTokens} onChange={e => setEstimateOutputTokens(e.target.value)} />
              </div>
            </div>
            <div className="kova-ops-row">
              <button type="submit" className="kova-ops-primary" disabled={estimatingCost}>
                {estimatingCost ? 'Estimating…' : 'Estimate cost'}
              </button>
            </div>
          </form>
          {estimateResult && (
            <div className="kova-ops-card">
              <div className="kova-ops-card-head"><strong>Cost estimate</strong></div>
              <p className="kova-ops-meta">Model: {estimateResult.model}</p>
              <p className="kova-ops-meta">Route: {estimateResult.route} ({estimateResult.tier})</p>
              <p className="kova-ops-meta">Tokens: {estimateResult.inputTokens} in + {estimateResult.outputTokens} out</p>
              <p className="kova-ops-meta"><strong>Estimated cost: ${estimateResult.estimatedCostUsd.toFixed(4)} USD</strong></p>
            </div>
          )}
        </div>
      </section>

      {/* ---------- Harness² Agent Cards ---------- */}
      {/* ---------- Router health stats (#184/#205) ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-router-health-heading">
        <div className="kova-ops-head">
          <h2 id="gov-router-health-heading">Router health stats</h2>
          <span className="kova-ops-meta">
            <button type="button" className="ops-btn ops-btn--sm" disabled={!available || routeHealthLoading} onClick={() => void loadRouteHealth()}>
              {routeHealthLoading ? 'Refreshing…' : 'Refresh'}
            </button>
          </span>
        </div>
        {routeHealthError && <div className="ops-alert" role="alert"><span>{routeHealthError}</span></div>}
        {routeHealth.length === 0 ? (
          <p className="kova-ops-meta" role="status">No route outcomes recorded yet this session — stats appear after routed calls.</p>
        ) : (
          <div className="kova-ops-table-wrap">
            <table>
              <thead><tr><th>Route</th><th>Calls</th><th>Errors</th><th>Error rate</th><th>EMA latency</th></tr></thead>
              <tbody>
                {routeHealth.map(stats => (
                  <tr key={stats.routeId}>
                    <td>{stats.routeId}</td>
                    <td>{stats.calls}</td>
                    <td>{stats.errors}</td>
                    <td>{stats.errorRatePct.toFixed(1)}%</td>
                    <td>{stats.emaLatencyMs.toFixed(1)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="kova-ops-panel" aria-labelledby="gov-cards-heading">
        <div className="kova-ops-head">
          <h2 id="gov-cards-heading">Harness² agent cards</h2>
          <span className="kova-ops-meta">Skill-based agent lookup</span>
        </div>
        <form className="kova-ops-form" onSubmit={matchAgentCard}>
          <div className="kova-ops-fields">
            <div className="kova-ops-field">
              <label htmlFor="card-skill">Skill</label>
              <input id="card-skill" value={cardSkill} placeholder="code, plan, review, build, summarize" onChange={e => setCardSkill(e.target.value)} />
            </div>
          </div>
          <div className="kova-ops-row">
            <button type="submit" className="kova-ops-primary" disabled={matchingCard}>
              {matchingCard ? 'Matching…' : 'Find agent card'}
            </button>
          </div>
        </form>
        {cardResult && (
          <div className="kova-ops-card">
            <div className="kova-ops-card-head"><strong>Card match: {cardResult.skill}</strong></div>
            <p className="kova-ops-meta">{cardResult.reason}</p>
            <p className="kova-ops-meta">Winning agent: {cardResult.winningAgent ?? 'none'}</p>
            <div className="kova-ops-table-wrap">
              <table>
                <thead><tr><th>Agent</th><th>Skills</th><th>Healthy</th><th>Load</th></tr></thead>
                <tbody>
                  {cardResult.candidates.map(c => (
                    <tr key={c.agentId}>
                      <td>{c.agentId}</td>
                      <td>{c.skills.join(', ')}</td>
                      <td>{c.healthy ? 'Yes' : 'No'}</td>
                      <td>{c.currentLoad}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* ---------- Runner Retry Planner ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-retry-heading">
        <div className="kova-ops-head">
          <h2 id="gov-retry-heading">Runner retry planner</h2>
          <span className="kova-ops-meta">Preview retry decisions before they run</span>
        </div>
        <form className="kova-ops-form" onSubmit={planRetry}>
          <div className="kova-ops-fields">
            <div className="kova-ops-field">
              <label htmlFor="retry-task-id">Task ID</label>
              <input id="retry-task-id" value={retryTaskId} placeholder="task-42" onChange={e => setRetryTaskId(e.target.value)} />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="retry-failures">Prior failures</label>
              <input id="retry-failures" type="number" min={0} value={retryFailures} onChange={e => setRetryFailures(e.target.value)} />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="retry-last-error">Last error (optional)</label>
              <input id="retry-last-error" value={retryLastError} placeholder="e.g. timeout, rate limit, auth failure" onChange={e => setRetryLastError(e.target.value)} />
            </div>
          </div>
          <div className="kova-ops-row">
            <button type="submit" className="kova-ops-primary" disabled={planningRetry}>
              {planningRetry ? 'Planning…' : 'Plan retry'}
            </button>
          </div>
        </form>
        {retryPlan && (
          <div className="kova-ops-card">
            <div className="kova-ops-card-head">
              <strong>Retry plan: {retryPlan.taskId}</strong>
              <span className="kova-ops-badge" data-state={retryPlan.retryRecommended ? 'recommended' : 'not-recommended'}>{retryPlan.retryRecommended ? 'Retry recommended' : 'Max attempts reached'}</span>
            </div>
            <p className="kova-ops-meta">Max attempts: {retryPlan.maxAttempts}</p>
            {retryPlan.escalatedRoute && <p className="kova-ops-meta">Escalated route: {retryPlan.escalatedRoute}</p>}
            <div className="kova-ops-table-wrap">
              <table>
                <thead><tr><th>Attempt</th><th>Route</th><th>Action</th><th>Reason</th></tr></thead>
                <tbody>
                  {retryPlan.plan.map(s => (
                    <tr key={s.attempt}>
                      <td>{s.attempt}</td>
                      <td>{s.route}</td>
                      <td>{s.action}</td>
                      <td>{s.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="kova-ops-fields">
              <div className="kova-ops-field">
                <label>Top reflections</label>
                <ul>{retryPlan.topReflections.map((r, i) => <li key={i}>{r}</li>)}</ul>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ---------- Autonomous Self-Healing Retry Loop (#104) ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-loop-heading">
        <div className="kova-ops-head">
          <h2 id="gov-loop-heading">Autonomous self-healing loop (Harness²)</h2>
          <span className="kova-ops-meta">{loopHistory.length} attempt{loopHistory.length === 1 ? '' : 's'}</span>
        </div>
        {loopError && <div className="ops-alert" role="alert">{loopError}</div>}
        {loopMessage && <p className="ops-success" role="status">{loopMessage}</p>}
        <div className="kova-ops-fields">
          <div className="kova-ops-field">
            <label htmlFor="loop-prompt">Task prompt</label>
            <input id="loop-prompt" value={loopPrompt} placeholder="Fix failing check using BM25 reflections…" onChange={e => setLoopPrompt(e.target.value)} />
          </div>
          <div className="kova-ops-field">
            <label htmlFor="loop-cwd">Repo CWD (optional for checkpoint/verify)</label>
            <input id="loop-cwd" value={loopRepoCwd} placeholder="/path/to/repo" onChange={e => setLoopRepoCwd(e.target.value)} />
          </div>
        </div>
        <div className="kova-ops-row">
          <button type="button" className="kova-ops-primary" disabled={!available || loopRunning || loopPaused || !loopPrompt.trim()} onClick={() => void runSelfHealingStep()}>
            <Icon name="play" size={14} />
            {loopRunning ? 'Running step…' : 'Run retry step'}
          </button>
          <button type="button" className="ops-btn" aria-pressed={loopPaused} onClick={() => setLoopPaused(p => !p)}>
            {loopPaused ? 'Resume loop' : 'Pause'}
          </button>
          <button type="button" className="ops-btn" disabled={!loopHistory.length && !loopRunning} onClick={() => {
            loopGeneration.current++;
            setLoopRunning(false);
            setLoopHistory([]);
            setLoopError('');
            setLoopMessage(loopRunning ? 'Timeline cleared. The in-flight backend step may still finish.' : 'Retry timeline cleared.');
          }}>
            Abort &amp; clear
          </button>
        </div>
        <p className="kova-ops-meta">Pause prevents new steps. An in-flight step may finish after abort.</p>
        {loopHistory.length > 0 && (
          <ul className="p2-timeline">
            {loopHistory.map((step, idx) => (
              <li key={`${step.taskId}-${step.attempt}-${idx}`}>
                <div className="kova-ops-card-head">
                  <strong>Attempt {step.attempt}/{step.maxAttempts} · {step.status}</strong>
                  <span className="kova-ops-meta">{step.reflectionsUsed} reflection{step.reflectionsUsed === 1 ? '' : 's'} · {step.handoffPacket.diagnostics.length} diagnostic{step.handoffPacket.diagnostics.length === 1 ? '' : 's'}</span>
                </div>
                <p>{step.reason}</p>
                <p className="kova-ops-meta">
                  Checkpoint: {step.checkpoint?.id ?? 'None'} · Reported cumulative cost: ${step.reportedCostUsd.toFixed(2)}
                </p>
                <details>
                  <summary>Retry handoff packet</summary>
                  <p className="kova-ops-meta">Attempt {step.handoffPacket.attempt}/{step.handoffPacket.maxAttempts}
                    {step.handoffPacket.recommendedModel ? ` · recommended model ${step.handoffPacket.recommendedModel}` : ''}</p>
                  <p>{step.handoffPacket.summary}</p>
                  {step.handoffPacket.reflectionLessons.length > 0 && (
                    <>
                      <p className="kova-ops-meta">Reflection lessons</p>
                      <ul>
                        {step.handoffPacket.reflectionLessons.map((lesson, lessonIdx) => (
                          <li key={lessonIdx}>{lesson}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {step.handoffPacket.diagnostics.length > 0 && (
                    <>
                      <p className="kova-ops-meta">Diagnostics</p>
                      <ul>
                        {step.handoffPacket.diagnostics.map((diag, diagIdx) => (
                          <li key={diagIdx}>{diag.file}:{diag.line}:{diag.column} [{diag.severity}] {diag.message} ({diag.source})</li>
                        ))}
                      </ul>
                    </>
                  )}
                </details>
                <div className="kova-ops-row">
                  {step.checkpoint && (
                    <button type="button" className="ops-btn ops-btn--sm" onClick={() => void rollbackCheckpoint(step.checkpoint!.id, step.repoCwd)}>
                      Rollback to {step.checkpoint.id}
                    </button>
                  )}
                  <button type="button" className="ops-btn ops-btn--sm" onClick={() => {
                    void navigator.clipboard?.writeText(step.handoffPacket.summary);
                    setLoopMessage('Copied retry handoff summary.');
                  }}>
                    Copy handoff summary
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ---------- Natural-Language Routine Scheduler (#192) ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-scheduler-heading">
        <div className="kova-ops-head">
          <h2 id="gov-scheduler-heading">Routine scheduler</h2>
          <span className="kova-ops-meta">{routines.length}/{SCHEDULER_MISSION_CAP}{dueCount !== null ? ` · ${dueCount} due` : ''}</span>
        </div>
        {routineError && <div className="ops-alert" role="alert">{routineError}</div>}
        {routineNotice && <p className="ops-success" role="status">{routineNotice}</p>}
        <form className="kova-ops-form" onSubmit={e => void saveRoutine(e)}>
          <div className="kova-ops-fields">
            <div className="kova-ops-field">
              <label htmlFor="sched-id">Routine ID</label>
              <input id="sched-id" value={routineId} maxLength={64} placeholder="daily-eval" onChange={e => setRoutineId(e.target.value)} required />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="sched-name">Name</label>
              <input id="sched-name" value={routineName} maxLength={SCHEDULER_NAME_MAX} placeholder="Daily eval sweep" onChange={e => setRoutineName(e.target.value)} required />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="sched-expr">Schedule</label>
              <input id="sched-expr" value={routineExpr} maxLength={80} placeholder="weekdays at 08:30" onChange={e => void previewSchedule(e.target.value)} required />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="sched-target">Target</label>
              <input id="sched-target" value={routineTarget} maxLength={SCHEDULER_TARGET_MAX} placeholder="notification" onChange={e => setRoutineTarget(e.target.value)} required />
            </div>
          </div>
          {routinePreview && <p className="ops-hint" role="status">Parsed: {routinePreview.summary}</p>}
          {routinePreviewErr && <p className="ops-alert" role="alert">{routinePreviewErr}</p>}
          <div className="kova-ops-field">
            <label htmlFor="sched-prompt">Mission prompt</label>
            <textarea id="sched-prompt" rows={2} maxLength={SCHEDULER_PROMPT_MAX} value={routinePrompt} onChange={e => setRoutinePrompt(e.target.value)} placeholder="Run self-check and report results" required />
          </div>
          <div className="kova-ops-row">
            <button type="submit" className="kova-ops-primary" disabled={!available || routineLoading || routines.length >= SCHEDULER_MISSION_CAP}>
              Save routine
            </button>
            <button type="button" className="ops-btn" disabled={!available || routineLoading} onClick={() => void loadRoutines()}>
              Refresh routines
            </button>
          </div>
        </form>
        {routines.length > 0 && (
          <ul className="kova-ops-list">
            {routines.map(m => (
              <li key={m.id}>
                <div className="kova-ops-card-head">
                  <strong>{m.name} ({m.id})</strong>
                  <span className="kova-ops-meta">{m.schedule.summary} · {m.target} · next {formatEpochMs(m.nextRunMs)}</span>
                </div>
                <div className="kova-ops-row">
                  <button type="button" className="ops-btn ops-btn--sm" onClick={() => {
                    setRoutineId(m.id);
                    setRoutineName(m.name);
                    setRoutinePrompt(m.prompt);
                    setRoutineExpr(m.schedule.raw);
                    setRoutineTarget(m.target);
                  }}>Edit</button>
                  <button type="button" className="ops-btn ops-btn--sm" onClick={() => void toggleRoutine(m.id, !m.paused)}>
                    {m.paused ? 'Resume' : 'Pause'}
                  </button>
                  <button type="button" className="ops-btn ops-btn--sm" aria-label={`Delete routine ${m.id}`} onClick={() => void deleteRoutine(m.id)}>
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ---------- Harness² reflections (existing) ---------- */}
      <section className="kova-ops-panel" aria-labelledby="gov-reflections-heading">
        <div className="kova-ops-head">
          <h2 id="gov-reflections-heading">Harness² reflections</h2>
          <span className="kova-ops-meta">{reflections.length} shown{reflectionsTotal > reflections.length ? ` of ${reflectionsTotal}` : ''}</span>
        </div>
        {reflectionsError && <div className="ops-alert" role="alert">
          <span>{reflectionsError}</span>
          <button type="button" className="ops-btn ops-btn--sm" onClick={() => void loadReflections(searchQuery, searchDomain)} disabled={reflectionsLoading}>Retry reflections</button>
        </div>}
        {reflectionNotice && <p className="ops-success" role="status">{reflectionNotice}</p>}
        <form className="kova-ops-row ops-search-row" onSubmit={searchReflections}>
          <input aria-label="Search reflections" placeholder="Search lessons…" value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)} style={{ flex: '1 1 200px' }} />
          <input aria-label="Filter by domain" placeholder="Domain (e.g. rust)" value={searchDomain}
            onChange={e => setSearchDomain(e.target.value)} style={{ flex: '0 1 180px' }} />
          <button type="submit" className="ops-btn" aria-busy={reflectionsLoading}>
            <Icon name="search" size={14} />
            {reflectionsLoading ? 'Searching…' : 'Search'}
          </button>
        </form>

        <form className="kova-ops-form ops-reflection-form" onSubmit={addReflection}>
          <div className="kova-ops-fields">
            <div className="kova-ops-field">
              <label htmlFor="refl-task">Task ID</label>
              <input id="refl-task" value={taskId} placeholder="issue-25" onChange={e => setTaskId(e.target.value)} />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="refl-agent">Agent ID</label>
              <input id="refl-agent" value={agentId} placeholder="kova-lead" onChange={e => setAgentId(e.target.value)} />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="refl-domain">Domain</label>
              <input id="refl-domain" value={domain} placeholder="rust-backend" onChange={e => setDomain(e.target.value)} />
            </div>
            <div className="kova-ops-field">
              <label htmlFor="refl-outcome">Outcome</label>
              <select id="refl-outcome" value={outcome} onChange={e => setOutcome(e.target.value)}>
                <option value="win">win</option>
                <option value="regression">regression</option>
                <option value="note">note</option>
              </select>
            </div>
          </div>
          <div className="kova-ops-field">
            <label htmlFor="refl-lesson">Lesson learned</label>
            <textarea id="refl-lesson" rows={2} value={lesson} placeholder="Short reusable lesson…"
              onChange={e => setLesson(e.target.value)} />
          </div>
          <div className="kova-ops-row">
            <button type="submit" className="kova-ops-primary" disabled={addingReflection}>
              <Icon name="plus" size={14} />
              {addingReflection ? 'Saving…' : 'Add reflection'}
            </button>
          </div>
        </form>

        {reflectionsLoading && !reflections.length
          ? <LoadingSkeleton className="ui-skeleton-group--spaced" label="Loading reflections…" count={2} variant="row" />
          : reflections.length === 0
            ? <EmptyState className="ui-empty-state--spaced" title="No reflections match this filter yet." />
            : <ul className="kova-ops-list">{reflections.map(r => <li key={r.id}>
              <div className="kova-ops-card-head">
                <strong>{r.domain} · {r.taskId}</strong>
                <span className="kova-ops-meta">{r.agentId} · {r.outcome} · {formatEpochMs(r.createdAt)}</span>
              </div>
              <p>{r.lesson}</p>
            </li>)}</ul>}
      </section>
    </>}
  </main>;
}
