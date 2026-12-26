import { safeGetItem, safeRemoveItem, safeSetItem } from './storage.ts';

export const MAX_SAVED_TURNS = 40;
export const MAX_SAVED_TURN_OUTPUT = 24_000;
export const MAX_SAVED_TOOL_CALLS = 40;
export const MAX_SAVED_TOOL_OUTPUT = 2000;
const SESSION_TURNS_PREFIX = 'kova-session-turns:';

export type SavedTurn = {
  id: string;
  mode: 'cli' | 'engine';
  prompt: string;
  output: string;
  error: string;
  bin: string;
  sessionId?: string;
  endSeq?: number;
  fallbackFrom?: string;
  maxTokensBudget?: number;
  plan?: string;
  toolCalls?: { call_id: string; name: string; ok: boolean; output: string; summary?: string; running?: boolean; change?: { path: string; added: number; removed: number; diff: string } }[];
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  chainStatus?: 'ok' | 'broken' | 'error';
  startedAt?: number;
  durationMs?: number;
  status: 'running' | 'done' | 'limited' | 'error';
};

export type SavedSessionThread = {
  engineSessionId: string | null;
  turns: SavedTurn[];
  updatedAtMs: number;
};

function sanitizeScope(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'company';
}

function sanitizeSessionId(chatSessionId: string): string {
  return chatSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function storageKey(scope: string, chatSessionId: string): string {
  return `${SESSION_TURNS_PREFIX}${sanitizeScope(scope)}:${sanitizeSessionId(chatSessionId)}`;
}

function sanitizeToolCalls(raw: unknown): SavedTurn['toolCalls'] {
  if (!Array.isArray(raw)) return undefined;
  return raw.slice(0, MAX_SAVED_TOOL_CALLS).filter(tc => (
    tc && typeof tc === 'object' && !Array.isArray(tc) &&
    typeof (tc as Record<string, unknown>).call_id === 'string' &&
    typeof (tc as Record<string, unknown>).name === 'string' &&
    typeof (tc as Record<string, unknown>).ok === 'boolean' &&
    typeof (tc as Record<string, unknown>).output === 'string'
  )).map(tc => {
    const t = tc as Record<string, unknown>;
    const change = t.change && typeof t.change === 'object' ? t.change as Record<string, unknown> : null;
    return {
      call_id: String(t.call_id).slice(0, 120),
      name: String(t.name).slice(0, 80),
      ok: Boolean(t.ok),
      output: String(t.output).slice(0, MAX_SAVED_TOOL_OUTPUT),
      ...(typeof t.summary === 'string' ? { summary: t.summary.slice(0, 300) } : {}),
      ...(change && typeof change.path === 'string' &&
        typeof change.added === 'number' && Number.isSafeInteger(change.added) && change.added >= 0 &&
        typeof change.removed === 'number' && Number.isSafeInteger(change.removed) && change.removed >= 0 && typeof change.diff === 'string'
        ? { change: { path: change.path.slice(0, 1024), added: change.added, removed: change.removed, diff: change.diff.slice(0, 16000) } } : {}),
    };
  });
}

function sanitizeEndSeq(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function sanitizeFallbackFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

function sanitizeMaxTokensBudget(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

function sanitizeTurn(raw: unknown): SavedTurn | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.prompt !== 'string') return null;
  const mode = r.mode === 'cli' ? 'cli' : 'engine';
  const interrupted = r.status === 'running';
  const rawStatus = r.status === 'done' || r.status === 'limited' || r.status === 'error' ? r.status : interrupted ? 'error' : 'done';
  const rawError = typeof r.error === 'string' ? r.error : '';
  const errorText = interrupted ? (rawError.trim() ? rawError : 'Interrupted') : rawError;
  const toolCalls = sanitizeToolCalls(r.toolCalls);
  const usage = r.usage && typeof r.usage === 'object' && !Array.isArray(r.usage)
    ? {
        inputTokens: Number((r.usage as Record<string, unknown>).inputTokens) || 0,
        outputTokens: Number((r.usage as Record<string, unknown>).outputTokens) || 0,
        totalTokens: Number((r.usage as Record<string, unknown>).totalTokens) || 0,
      }
    : undefined;

  return {
    id: r.id.slice(0, 120),
    mode,
    prompt: r.prompt.slice(0, 8000),
    output: typeof r.output === 'string' ? r.output.slice(0, MAX_SAVED_TURN_OUTPUT) : '',
    error: errorText.slice(0, 2000),
    bin: typeof r.bin === 'string' ? r.bin.slice(0, 160) : '',
    sessionId: typeof r.sessionId === 'string' ? r.sessionId.slice(0, 160) : undefined,
    endSeq: sanitizeEndSeq(r.endSeq),
    fallbackFrom: sanitizeFallbackFrom(r.fallbackFrom),
    maxTokensBudget: sanitizeMaxTokensBudget(r.maxTokensBudget),
    plan: typeof r.plan === 'string' ? r.plan.slice(0, 4096) : undefined,
    toolCalls,
    usage,
    chainStatus: r.chainStatus === 'ok' || r.chainStatus === 'broken' || r.chainStatus === 'error' ? r.chainStatus : undefined,
    startedAt: typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : undefined,
    durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0
      ? Math.round(r.durationMs)
      : undefined,
    status: rawStatus,
  };
}

export function loadSessionTurns(scope: string, chatSessionId: string | null | undefined): SavedSessionThread {
  if (!chatSessionId) return { engineSessionId: null, turns: [], updatedAtMs: 0 };
  try {
    const raw = safeGetItem(storageKey(scope, chatSessionId));
    if (!raw) return { engineSessionId: null, turns: [], updatedAtMs: 0 };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const turns = Array.isArray(parsed.turns)
      ? parsed.turns.slice(-MAX_SAVED_TURNS).map(sanitizeTurn).filter((t): t is SavedTurn => t !== null)
      : [];
    return {
      engineSessionId: typeof parsed.engineSessionId === 'string' && parsed.engineSessionId.trim()
        ? parsed.engineSessionId.trim().slice(0, 160)
        : null,
      turns,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? parsed.updatedAtMs : 0,
    };
  } catch {
    return { engineSessionId: null, turns: [], updatedAtMs: 0 };
  }
}

export function saveSessionTurns(
  scope: string,
  chatSessionId: string | null | undefined,
  engineSessionId: string | null,
  turns: readonly SavedTurn[],
): void {
  if (!chatSessionId) return;
  const trimmed = turns.slice(-MAX_SAVED_TURNS).map(t => {
    const interrupted = t.status === 'running';
    const errorText = interrupted
      ? (t.error.trim() ? t.error : 'Interrupted')
      : t.error;
    return {
      ...t,
      id: t.id.slice(0, 120),
      prompt: t.prompt.slice(0, 8000),
      output: t.output.slice(0, MAX_SAVED_TURN_OUTPUT),
      error: errorText.slice(0, 2000),
      bin: t.bin.slice(0, 160),
      sessionId: typeof t.sessionId === 'string' ? t.sessionId.slice(0, 160) : undefined,
      endSeq: sanitizeEndSeq(t.endSeq),
      fallbackFrom: sanitizeFallbackFrom(t.fallbackFrom),
      maxTokensBudget: sanitizeMaxTokensBudget(t.maxTokensBudget),
      toolCalls: sanitizeToolCalls(t.toolCalls),
      durationMs: typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs > 0
        ? Math.round(t.durationMs)
        : undefined,
      status: interrupted ? 'error' : t.status,
    };
  });
  const payload: SavedSessionThread = {
    engineSessionId: engineSessionId ? engineSessionId.slice(0, 160) : null,
    turns: trimmed,
    updatedAtMs: Date.now(),
  };
  safeSetItem(storageKey(scope, chatSessionId), JSON.stringify(payload));
}

export function deleteSessionTurns(scope: string, chatSessionId: string | null | undefined): void {
  if (!chatSessionId) return;
  safeRemoveItem(storageKey(scope, chatSessionId));
}

const COMPACT_MARKER_PREFIX = 'compact-';
const COMPACT_COUNT_RE = /^Compacted (\d+) earlier turns?$/i;
const COMPACT_PREVIEW_LINE_RE = /^-\s+\d+\.\s+(.+)$/;
const MAX_COMPACT_PREVIEWS = 6;
const MAX_COMPACT_PREVIEW_CHARS = 72;

function briefPromptPreview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_COMPACT_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_COMPACT_PREVIEW_CHARS - 1)}…`;
}

/**
 * Pure helper that summarizes older turns into a single compact marker turn
 * while preserving the last `keepLast` turns intact so long threads stay snappy.
 */
export function compactTurns(turns: readonly SavedTurn[], keepLast = 4): SavedTurn[] {
  const keep = Number.isFinite(keepLast) && keepLast >= 0 ? Math.floor(keepLast) : 4;
  if (turns.length <= keep) return [...turns];

  const splitIdx = keep === 0 ? turns.length : turns.length - keep;
  const older = turns.slice(0, splitIdx);
  const recent = keep === 0 ? [] : turns.slice(splitIdx);

  if (older.length === 1 && older[0].id.startsWith(COMPACT_MARKER_PREFIX)) {
    return [...turns];
  }

  let promptCount = 0;
  const previews: string[] = [];
  let lastSessionId: string | undefined;
  let lastEndSeq: number | undefined;

  for (const turn of older) {
    if (turn.sessionId) lastSessionId = turn.sessionId;
    const validEndSeq = sanitizeEndSeq(turn.endSeq);
    if (validEndSeq !== undefined) {
      lastEndSeq = lastEndSeq === undefined ? validEndSeq : Math.max(lastEndSeq, validEndSeq);
    }

    if (turn.id.startsWith(COMPACT_MARKER_PREFIX)) {
      const countMatch = turn.prompt.match(COMPACT_COUNT_RE);
      promptCount += countMatch ? Math.max(1, Number(countMatch[1])) : 1;
      for (const line of turn.output.split('\n')) {
        const previewMatch = line.match(COMPACT_PREVIEW_LINE_RE);
        if (previewMatch && previews.length < MAX_COMPACT_PREVIEWS) {
          previews.push(previewMatch[1]);
        }
      }
      continue;
    }

    promptCount += 1;
    if (previews.length < MAX_COMPACT_PREVIEWS) {
      const preview = briefPromptPreview(turn.prompt);
      if (preview) previews.push(preview);
    }
  }

  const remaining = Math.max(0, promptCount - previews.length);
  const header = `Summary of ${promptCount} earlier turn${promptCount === 1 ? '' : 's'} (last ${recent.length} preserved):`;
  const bullets = previews.map((p, idx) => `- ${idx + 1}. ${p}`);
  if (remaining > 0) bullets.push(`- …and ${remaining} more`);

  const marker: SavedTurn = {
    id: `${COMPACT_MARKER_PREFIX}${older[0]?.id ?? 'head'}-${promptCount}`.slice(0, 120),
    mode: 'engine',
    prompt: `Compacted ${promptCount} earlier turn${promptCount === 1 ? '' : 's'}`,
    output: [header, ...bullets].join('\n'),
    error: '',
    bin: 'compact',
    sessionId: lastSessionId,
    endSeq: lastEndSeq,
    startedAt: older[0]?.startedAt,
    status: 'done',
  };

  return [marker, ...recent];
}

export type KeyedStorage = {
  readonly length: number;
  key(index: number): string | null;
  removeItem(key: string): unknown;
};

/**
 * Removes saved turn buckets under `scope` whose session IDs are no longer in `activeSessionIds`.
 * Leaves other scopes untouched.
 */
export function pruneOrphanedSessionTurns(
  scope: string,
  activeSessionIds: Iterable<string>,
  storage?: KeyedStorage | null,
): number {
  let target: KeyedStorage | null = null;
  if (storage !== undefined) {
    target = storage;
  } else {
    try {
      target = (globalThis.localStorage as KeyedStorage | undefined) ?? null;
    } catch {
      return 0;
    }
  }
  if (!target || typeof target.length !== 'number' || typeof target.key !== 'function' || typeof target.removeItem !== 'function') {
    return 0;
  }
  const prefix = `${SESSION_TURNS_PREFIX}${sanitizeScope(scope)}:`;
  const keep = new Set<string>();
  for (const id of activeSessionIds) {
    if (typeof id !== 'string') continue;
    const safeId = sanitizeSessionId(id);
    if (safeId) keep.add(`${prefix}${safeId}`);
  }
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i);
      if (typeof key === 'string' && key.startsWith(prefix) && !keep.has(key)) {
        toRemove.push(key);
      }
    }
  } catch {
    return 0;
  }
  let removed = 0;
  for (const key of toRemove) {
    try {
      target.removeItem(key);
      removed += 1;
    } catch {
      // Ignore restricted-WebView removal failures.
    }
  }
  return removed;
}
