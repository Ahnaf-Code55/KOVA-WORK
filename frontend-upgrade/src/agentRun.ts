/** Frontend contracts for direct HTTPS API completion runs (Issue #260). */

export const AGENT_RUN_WORKSPACE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const AGENT_RUN_ROUTE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const AGENT_RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const AGENT_RUN_PROMPT_MAX_BYTES = 64 * 1024;
export const AGENT_RUN_POLL_MS = 250;
export const AGENT_RUN_EFFORTS = ['low', 'medium', 'high', 'extra', 'max'] as const;

export type AgentRunEffort = typeof AGENT_RUN_EFFORTS[number];
export type AgentRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type AgentRunTier = 'fast' | 'balanced' | 'frontier';

export type AgentRunRoute = {
  id: string;
  provider: string;
  model: string;
  tier: AgentRunTier;
  enabled: boolean;
  secretName: string | null;
};

export type AgentRunStartResult = {
  runId: string;
};

export type AgentRunUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number | null;
};

export type AgentRunSnapshot = {
  runId: string;
  status: AgentRunStatus;
  text: string;
  usage: AgentRunUsage | null;
  error: string | null;
  done: boolean;
};

export type AgentRunViewState = {
  runId: string;
  status: AgentRunStatus;
  text: string;
  usage: AgentRunUsage | null;
  error: string | null;
  done: boolean;
};

const RUN_STATUSES = new Set<AgentRunStatus>(['queued', 'running', 'completed', 'failed', 'cancelled']);
const TIERS = new Set<AgentRunTier>(['fast', 'balanced', 'frontier']);
const TERMINAL_STATUSES = new Set<AgentRunStatus>(['completed', 'failed', 'cancelled']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


export function validateAgentRunRunId(raw: unknown): string {
  if (typeof raw !== 'string' || !AGENT_RUN_ID_PATTERN.test(raw.trim())) {
    throw new Error('The agent run handle is invalid.');
  }
  return raw.trim();
}

/** Exact camelCase IPC payload for `agent_run_start` (Issue #260). */
export type AgentRunStartPayload = {
  workspaceId: string;
  routeId: string;
  prompt: string;
  effort: AgentRunEffort;
};

export function agentRunStartPayload(input: {
  workspaceId: unknown;
  routeId: unknown;
  prompt: unknown;
  effort?: unknown;
}): AgentRunStartPayload {
  return {
    workspaceId: validateAgentRunWorkspaceId(input.workspaceId),
    routeId: validateAgentRunRouteId(input.routeId),
    prompt: validateAgentRunPrompt(input.prompt),
    effort: normalizeAgentRunEffort(input.effort),
  };
}

export function agentRunPollPayload(runId: unknown): { runId: string } {
  return { runId: validateAgentRunRunId(runId) };
}

export function agentRunCancelPayload(runId: unknown): { runId: string } {
  return { runId: validateAgentRunRunId(runId) };
}

/** Accepts either a direct snapshot or `{ snapshot: ... }` returned by cancel. */
export function parseAgentRunCancelResult(value: unknown): AgentRunSnapshot | null {
  if (!isRecord(value)) return null;
  const candidate = isRecord(value.snapshot) ? value.snapshot : value;
  if (typeof candidate.runId !== 'string' || typeof candidate.status !== 'string') return null;
  try {
    return parseAgentRunSnapshot(candidate);
  } catch {
    return null;
  }
}

export function isValidAgentRunRouteId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_RUN_ROUTE_PATTERN.test(value);
}

export function validateAgentRunWorkspaceId(raw: unknown): string {
  if (typeof raw !== 'string' || !AGENT_RUN_WORKSPACE_PATTERN.test(raw.trim())) {
    throw new Error('Connect a workspace before starting a direct API run.');
  }
  return raw.trim();
}

export function validateAgentRunRouteId(raw: unknown): string {
  if (typeof raw !== 'string' || !AGENT_RUN_ROUTE_PATTERN.test(raw.trim())) {
    throw new Error('Select a configured model route.');
  }
  return raw.trim();
}

export function normalizeAgentRunEffort(raw: unknown): AgentRunEffort {
  if (typeof raw !== 'string') return 'medium';
  const value = raw.trim().toLowerCase();
  return (AGENT_RUN_EFFORTS as readonly string[]).includes(value) ? value as AgentRunEffort : 'medium';
}

export function validateAgentRunPrompt(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Write a prompt before starting a direct API run.');
  const value = raw.trim();
  if (!value) throw new Error('Write a prompt before starting a direct API run.');
  if (value.includes('\0')) throw new Error('Prompts must not contain NUL.');
  if (new TextEncoder().encode(value).length > AGENT_RUN_PROMPT_MAX_BYTES) {
    throw new Error('Prompts must be 64 KB or smaller.');
  }
  return value;
}

/** Parses `router_config_read` into the subset needed by the direct-run selector. */
export function parseAgentRunRoutes(value: unknown): AgentRunRoute[] {
  if (!isRecord(value)) throw new Error('The backend returned a malformed model router config.');
  if (!Array.isArray(value.routes)) throw new Error('The backend returned a malformed model router config.');
  const routes: AgentRunRoute[] = [];
  for (const item of value.routes) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!isValidAgentRunRouteId(id)) continue;
    const provider = typeof item.provider === 'string' ? item.provider.trim() : '';
    const model = typeof item.model === 'string' ? item.model.trim() : '';
    if (!provider || !model) continue;
    const tier: AgentRunTier = typeof item.tier === 'string' && TIERS.has(item.tier as AgentRunTier)
      ? item.tier as AgentRunTier
      : 'balanced';
    const secretName = typeof item.secretName === 'string' && item.secretName.trim()
      ? item.secretName.trim()
      : null;
    routes.push({
      id,
      provider,
      model,
      tier,
      enabled: item.enabled !== false,
      secretName,
    });
  }
  return routes.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.id.localeCompare(b.id));
}

export function parseAgentRunStart(value: unknown): AgentRunStartResult {
  if (!isRecord(value) || typeof value.runId !== 'string' || !AGENT_RUN_ID_PATTERN.test(value.runId)) {
    throw new Error('The backend returned a malformed agent run handle.');
  }
  return { runId: value.runId };
}

function parseUsage(value: unknown): AgentRunUsage | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new Error('The backend returned malformed agent run usage.');
  const input = value.inputTokens;
  const output = value.outputTokens;
  const total = value.totalTokens;
  const cost = value.costUsd;
  if (
    typeof input !== 'number' || !Number.isFinite(input) || input < 0 ||
    typeof output !== 'number' || !Number.isFinite(output) || output < 0 ||
    typeof total !== 'number' || !Number.isFinite(total) || total < 0
  ) {
    throw new Error('The backend returned malformed agent run usage.');
  }
  if (cost !== null && cost !== undefined && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0)) {
    throw new Error('The backend returned malformed agent run usage.');
  }
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    costUsd: typeof cost === 'number' ? cost : null,
  };
}

export function parseAgentRunSnapshot(value: unknown): AgentRunSnapshot {
  if (!isRecord(value)) throw new Error('The backend returned a malformed agent run snapshot.');
  if (typeof value.runId !== 'string' || !AGENT_RUN_ID_PATTERN.test(value.runId)) {
    throw new Error('The backend returned a malformed agent run snapshot.');
  }
  if (typeof value.status !== 'string' || !RUN_STATUSES.has(value.status as AgentRunStatus)) {
    throw new Error('The backend returned a malformed agent run snapshot.');
  }
  const status = value.status as AgentRunStatus;
  const text = typeof value.text === 'string' ? value.text : '';
  const error = typeof value.error === 'string' && value.error.trim() ? value.error.trim() : null;
  const done = typeof value.done === 'boolean' ? value.done : TERMINAL_STATUSES.has(status);
  const usage = parseUsage(value.usage);
  return { runId: value.runId, status, text, usage, error, done };
}

/** Converts a start result into the initial UI state for that run. */
export function createAgentRunState(runId: string): AgentRunViewState {
  return { runId, status: 'queued', text: '', usage: null, error: null, done: false };
}

/**
 * Applies a poll snapshot only when it belongs to the current run and the run
 * has not already reached a terminal state. Guards against stale poll responses
 * arriving after a cancel or a newer run started.
 */
export function applyAgentRunSnapshot(previous: AgentRunViewState, snapshot: AgentRunSnapshot): AgentRunViewState {
  if (previous.runId !== snapshot.runId) return previous;
  if (previous.done) return previous;
  return {
    runId: snapshot.runId,
    status: snapshot.status,
    text: snapshot.text,
    usage: snapshot.usage,
    error: snapshot.error,
    done: snapshot.done,
  };
}

export function terminalAgentRunState(previous: AgentRunViewState, status: AgentRunStatus, error: string | null = null): AgentRunViewState {
  if (previous.done) return previous;
  return {
    ...previous,
    status,
    error,
    done: true,
  };
}

export function isTerminalAgentRunStatus(status: AgentRunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function agentRunStatusLabel(status: AgentRunStatus): string {
  switch (status) {
    case 'queued': return 'Queued';
    case 'running': return 'Streaming';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'cancelled': return 'Cancelled';
  }
}

export function formatAgentRunUsage(usage: AgentRunUsage): string {
  const tokens = `${usage.inputTokens.toLocaleString()} in · ${usage.outputTokens.toLocaleString()} out · ${usage.totalTokens.toLocaleString()} total tokens`;
  return usage.costUsd === null ? tokens : `${tokens} · $${usage.costUsd.toFixed(4)}`;
}

/** Back off idle polling while keeping active streams responsive. */
export function runPollDelay(unchangedPolls: number): number {
  return unchangedPolls >= 3 ? 1000 : 400;
}
