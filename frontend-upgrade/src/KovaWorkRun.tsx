import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { detectRunTarget } from './engineRouting';
import { runPollDelay } from './agentRun';
import { isOpenCodeFreeModel } from './lastModel';
import { PREVIEW_PROVIDERS } from './providersCatalog';
import { TRUSTED_REPOS_CHANGED_EVENT, emitTrustedReposChanged, loadLastFolder, pickAndTrustFolder, pickFolderOnly } from './pickFolder';
import { classifyKitKind, extractKitsFromOutput, kitKindLabel, type KitItem } from './kits';
import { emitToast } from './toastLogic';
import { MarkdownOutput } from './components/MarkdownOutput';
import { KovaThinking } from './components/KovaThinking';
import { extractThinkingAndText, searchActivity, suggestFollowUps } from './components/outputLogic';
import { composeSystemPrompt, loadSystemPromptConfig } from './systemPrompt';
import { stripContextHints } from './promptTokens';
import { loadCapabilities } from './capabilities';
import { compactTurns, loadSessionTurns, saveSessionTurns } from './sessionTurns';
import kovaLogo from './assets/kova-logo.png';
import './kits.css';

type RunHandle = { runId: string; providerId: string; bin: string; repoCwd: string };
type RunPoll = {
  runId: string;
  chunk: string;
  nextOffset: number;
  done: boolean;
  exitCode: number | null;
  error: string | null;
  cliSession?: string | null;
};

type PermissionMode = 'manual' | 'ask' | 'accept_edits' | 'bypass';
type PendingApproval = {
  callId: string;
  toolName: string;
  summary: string;
  argsPreview: string;
  allowAcceptEdits: boolean;
};
type EngineToolOutcome = { call_id: string; name: string; ok: boolean; output: string; summary?: string; running?: boolean; change?: { path: string; added: number; removed: number; diff: string } };
type EngineUsage = { inputTokens: number; outputTokens: number; totalTokens: number };
type EngineHandle = { runId: string; sessionId: string };
type EnginePoll = {
  runId: string;
  sessionId: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'limited' | 'incomplete' | 'failed' | 'cancelled';
  turns: number;
  text: string;
  plan?: string;
  toolCalls: EngineToolOutcome[];
  usage: EngineUsage;
  pendingApproval: PendingApproval | null;
  permissionMode: PermissionMode;
  fallbackFrom?: string | null;
  maxTokensBudget?: number;
  lastEventSeq?: number | null;
  error: string | null;
  done: boolean;
};

type ActiveRun = { runId: string; turnId: string; mode: 'cli' | 'engine' };

const STREAM_SAVE_THROTTLE_MS = 1000;
const POLL_INTERVAL_MS = runPollDelay(0);
const DEFAULT_MAX_TOKENS_BUDGET = 250_000;

function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 100_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(count / 1000)}k`;
}

function formatTokensPerSecond(turn: MessageTurn): string | null {
  if (!turn.usage) return null;
  const tok = turn.usage.outputTokens > 0 ? turn.usage.outputTokens : turn.usage.totalTokens;
  if (!Number.isFinite(tok) || tok <= 0) return null;
  const elapsedMs = turn.durationMs ?? (turn.startedAt ? Date.now() - turn.startedAt : 0);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 50) return null;
  const rate = tok / (elapsedMs / 1000);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return `${rate >= 100 ? Math.round(rate) : rate.toFixed(1)} t/s`;
}

type MessageTurn = {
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
  toolCalls?: EngineToolOutcome[];
  plan?: string;
  usage?: EngineUsage;
  chainStatus?: 'ok' | 'broken' | 'error';
  startedAt?: number;
  durationMs?: number;
  status: 'running' | 'done' | 'limited' | 'error';
};

function settingsSectionForError(error: string): 'vault' | 'models' | 'repos' | null {
  if (error.includes('Missing Vault API key') || error.includes('Secret vault')) return 'vault';
  if (error.includes('Authentication failed')) return 'models';
  if (error.includes('not trusted') || error.includes('Trusted repos')) return 'repos';
  return null;
}

const ENGINE_PROVIDERS = PREVIEW_PROVIDERS.filter(
  p => p.authMethod === 'api_key' || p.authMethod === 'local',
);

function ActionGlyph({ kind }: { kind: 'copy' | 'check' | 'fork' | 'revert' | 'edit' | 'regen' }) {
  const p = {
    width: 11,
    height: 11,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (kind === 'check') return <svg {...p}><path d="m5 12.5 4.2 4.2L19 7" /></svg>;
  if (kind === 'edit') {
    return (
      <svg {...p}>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    );
  }
  if (kind === 'regen') {
    return (
      <svg {...p}>
        <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
        <path d="M21 3v5h-5" />
        <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        <path d="M3 21v-5h5" />
      </svg>
    );
  }
  if (kind === 'copy') {
    return (
      <svg {...p}>
        <rect x="9" y="9" width="11" height="11" rx="2.2" />
        <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
      </svg>
    );
  }
  if (kind === 'fork') {
    return (
      <svg {...p}>
        <circle cx="6" cy="5.5" r="2.2" />
        <circle cx="18" cy="5.5" r="2.2" />
        <circle cx="12" cy="18.5" r="2.2" />
        <path d="M6 7.7v2.1a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.7M12 12.8v3.5" />
      </svg>
    );
  }
  return (
    <svg {...p}>
      <path d="M4 9h10a5 5 0 1 1 0 10H9" />
      <path d="m8 5-4 4 4 4" />
    </svg>
  );
}

function MessageActions({
  targetKey,
  copiedKey,
  onCopy,
  onFork,
  onRevert,
  onEdit,
  onRegen,
  meta,
}: {
  targetKey: string;
  copiedKey: string | null;
  onCopy: () => void;
  onFork: () => void;
  onRevert: () => void;
  onEdit?: () => void;
  onRegen?: () => void;
  meta?: React.ReactNode;
}) {
  const copied = copiedKey === targetKey;
  return (
    <div className="kova-msg-actions" role="group" aria-label="Message actions">
      <button type="button" className="kova-msg-act" aria-label={copied ? 'Copied' : 'Copy'} title={copied ? 'Copied' : 'Copy'} onClick={onCopy}>
        <ActionGlyph kind={copied ? 'check' : 'copy'} />
      </button>
      {onEdit && (
        <button type="button" className="kova-msg-act" aria-label="Edit prompt" title="Edit and resend" onClick={onEdit}>
          <ActionGlyph kind="edit" />
        </button>
      )}
      {onRegen && (
        <button type="button" className="kova-msg-act" aria-label="Regenerate response" title="Regenerate response" onClick={onRegen}>
          <ActionGlyph kind="regen" />
        </button>
      )}
      <button type="button" className="kova-msg-act" aria-label="Fork from here" title="Fork into new session" onClick={onFork}>
        <ActionGlyph kind="fork" />
      </button>
      <button type="button" className="kova-msg-act" aria-label="Revert to here" title="Revert and edit prompt" onClick={onRevert}>
        <ActionGlyph kind="revert" />
      </button>
      {meta}
    </div>
  );
}

export default function KovaWorkRun({
  workspaceId,
  chatSessionId,
  chatSessionTitle,
  providerId,
  runMode = 'engine',
  permissionMode = 'ask',
  engineProviderId: controlledProviderId,
  engineModel: controlledModel,
  engineEffort,
  pendingPrompt,
  resetKey,
  onClearPending,
  onOpenSettings,
  onOpenConnectors,
  onForkPrompt,
  onRevertPrompt,
  onBusyChange,
  stopSignal,
  compactSignal,
  onKitsExtracted,
  onOpenKit,
  kitsEnabled = true,
  onActiveChange,
}: {
  workspaceId?: string;
  chatSessionId?: string | null;
  chatSessionTitle?: string;
  providerId: string;
  runMode?: 'engine' | 'cli';
  permissionMode?: PermissionMode;
  engineProviderId?: string;
  engineModel?: string;
  engineEffort?: string;
  onEngineModelChange?: (model: string) => void;
  pendingPrompt: string;
  resetKey?: string | number;
  onClearPending: () => void;
  onOpenSettings: (section?: 'models' | 'vault' | 'repos') => void;
  onOpenConnectors?: () => void;
  onForkPrompt: (prompt: string) => void;
  onRevertPrompt: (prompt: string) => void;
  onBusyChange?: (busy: boolean) => void;
  stopSignal?: number;
  compactSignal?: number;
  onKitsExtracted?: (kits: KitItem[]) => void;
  onOpenKit?: (kit: KitItem) => void;
  kitsEnabled?: boolean;
  onActiveChange?: (active: boolean) => void;
}) {
  const available = isTauri();
  const [repoCwd, setRepoCwd] = useState('');
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [trustCandidate, setTrustCandidate] = useState('');
  const [trustPrompt, setTrustPrompt] = useState<string | null>(null);
  const [trustError, setTrustError] = useState('');
  const [trustBusy, setTrustBusy] = useState(false);
  const [internalProviderId] = useState('openrouter-api');
  const [internalModel] = useState('anthropic/claude-sonnet-4');
  const engineProviderId = controlledProviderId ?? internalProviderId;
  const engineModel = controlledModel ?? internalModel;
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);
  const [activeRun, setActiveRun] = useState<ActiveRun | null>(null);
  const activeRunRef = useRef<ActiveRun | null>(null);
  activeRunRef.current = activeRun;
  const [startingTurnId, setStartingTurnId] = useState<string | null>(null);
  const startingTurnIdRef = useRef<string | null>(null);
  startingTurnIdRef.current = startingTurnId;
  const startSeqRef = useRef(0);
  const [turns, setTurns] = useState<MessageTurn[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const offsetRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyPersistRef = useRef(false);
  const latestPersistRef = useRef<{ scopeKey: string; chatSessionId: string | null | undefined; engineSessionId: string | null; turns: MessageTurn[] }>({
    scopeKey: workspaceId || 'company',
    chatSessionId,
    engineSessionId: null,
    turns: [],
  });
  const runScrollRef = useRef<HTMLElement>(null);
  const nearBottomRef = useRef(true);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [showJumpDown, setShowJumpDown] = useState(false);
  const sessionIdRef = useRef<string | null>(null);
  const prevStopRef = useRef(stopSignal ?? 0);
  const prevCompactRef = useRef(compactSignal ?? 0);
  const emittedKitTurnsRef = useRef(new Set<string>());
  const notifiedTurnsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!onKitsExtracted) return;
    for (const turn of turns) {
      if (turn.status !== 'done' || !turn.output || emittedKitTurnsRef.current.has(turn.id)) continue;
      emittedKitTurnsRef.current.add(turn.id);
      const found = extractKitsFromOutput(turn.output, turn.id, turn.prompt);
      if (found.length > 0) onKitsExtracted(found);
    }
  }, [turns, onKitsExtracted]);

  const selectedEngineProvider = ENGINE_PROVIDERS.find(p => p.id === engineProviderId);
  const scopeKey = workspaceId || 'company';
  const hydratedSessionRef = useRef<string | null>(null);
  const prevResetRef = useRef<string | number | undefined>(resetKey);
  const prevScopeRef = useRef(scopeKey);

  function flushPersist() {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!dirtyPersistRef.current) return;
    dirtyPersistRef.current = false;
    const snap = latestPersistRef.current;
    if (snap.chatSessionId && snap.turns.length > 0) {
      saveSessionTurns(snap.scopeKey, snap.chatSessionId, snap.engineSessionId, snap.turns);
    }
  }

  function clearPendingPersist() {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    dirtyPersistRef.current = false;
  }

  function cancelActiveRunIfAny() {
    startSeqRef.current += 1;
    const current = activeRunRef.current;
    const pendingTurn = current?.turnId ?? startingTurnIdRef.current;
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    setActiveRun(null);
    setStartingTurnId(null);
    setPendingApproval(null);
    if (available && current) {
      const cmd = current.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      void invoke(cmd, { runId: current.runId }).catch(() => {});
    }
    if (pendingTurn) {
      setTurns(prev => prev.map(t => (
        t.id === pendingTurn && t.status === 'running'
          ? { ...t, status: 'error', error: t.error || 'Cancelled' }
          : t
      )));
    }
  }

  useEffect(() => {
    const resetChanged = prevResetRef.current !== resetKey;
    const scopeChanged = prevScopeRef.current !== scopeKey;
    prevResetRef.current = resetKey;
    prevScopeRef.current = scopeKey;
    if (resetChanged && !chatSessionId) {
      cancelActiveRunIfAny();
      clearPendingPersist();
      setTurns([]);
      sessionIdRef.current = null;
      hydratedSessionRef.current = null;
      return;
    }
    if (!chatSessionId) {
      if (hydratedSessionRef.current !== null || scopeChanged) {
        cancelActiveRunIfAny();
        flushPersist();
        setTurns([]);
        sessionIdRef.current = null;
        hydratedSessionRef.current = null;
      }
      return;
    }
    const targetKey = `${scopeKey}:${chatSessionId}`;
    if (hydratedSessionRef.current === targetKey && !resetChanged && !scopeChanged) return;
    // Do not wipe the live turn we just started when a brand-new chatSessionId is assigned.
    if (hydratedSessionRef.current === null && !scopeChanged && !resetChanged && (activeRunRef.current !== null || startingTurnIdRef.current !== null)) {
      hydratedSessionRef.current = targetKey;
      return;
    }
    flushPersist();
    cancelActiveRunIfAny();
    const saved = loadSessionTurns(scopeKey, chatSessionId);
    setTurns(saved.turns);
    sessionIdRef.current = saved.engineSessionId;
    hydratedSessionRef.current = targetKey;

    if (saved.turns.length === 0 && available && chatSessionTitle) {
      let alive = true;
      const wanted = chatSessionTitle.trim().toLowerCase();
      void invoke<Array<{ id: string; title: string }>>('engine_session_list', { workspaceId: scopeKey })
        .then(async list => {
          if (!alive || !Array.isArray(list)) return;
          const match = list.find(s => s.id === chatSessionId) ?? list.find(s => (s.title || '').trim().toLowerCase() === wanted);
          if (!match) return;
          const events = await invoke<Array<{ seq: number; eventType: string; payloadJson: string; createdAtMs: number }>>(
            'engine_session_events',
            { sessionId: match.id },
          );
          if (!alive || !Array.isArray(events)) return;
          const recovered: MessageTurn[] = [];
          for (const ev of events) {
            let text = '';
            let limited = false;
            try {
              const p = JSON.parse(ev.payloadJson) as { text?: unknown; stopReason?: unknown };
              if (typeof p.text === 'string') text = p.text;
              limited = p.stopReason === 'run_limit';
            } catch {
              continue;
            }
            if (!text.trim()) continue;
            if (ev.eventType === 'user_prompt') {
              recovered.push({
                id: `sql-${ev.seq}`,
                mode: 'engine',
                prompt: text,
                output: '',
                error: '',
                bin: '',
                sessionId: match.id,
                endSeq: ev.seq,
                startedAt: ev.createdAtMs,
                status: 'done',
              });
            } else if (ev.eventType === 'assistant_message' && recovered.length > 0) {
              recovered[recovered.length - 1] = {
                ...recovered[recovered.length - 1],
                output: limited ? [recovered[recovered.length - 1].output, text].filter(Boolean).join('\n\n') : text,
                endSeq: ev.seq,
                status: limited ? 'limited' : 'done',
              };
            }
          }
          if (recovered.length > 0 && hydratedSessionRef.current === targetKey) {
            sessionIdRef.current = match.id;
            setTurns(recovered);
            clearPendingPersist();
            saveSessionTurns(scopeKey, chatSessionId, match.id, recovered);
          }
        })
        .catch(() => {});
      return () => { alive = false; };
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, chatSessionId, chatSessionTitle, scopeKey, available]);

  useEffect(() => {
    if (!chatSessionId) return;
    const targetKey = `${scopeKey}:${chatSessionId}`;
    if (hydratedSessionRef.current !== targetKey) return;
    if (turns.length === 0) {
      clearPendingPersist();
      return;
    }
    latestPersistRef.current = { scopeKey, chatSessionId, engineSessionId: sessionIdRef.current, turns };
    dirtyPersistRef.current = true;
    const hasRunning = turns.some(t => t.status === 'running');
    if (!hasRunning) {
      flushPersist();
      return;
    }
    if (saveTimerRef.current === null) {
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        flushPersist();
      }, STREAM_SAVE_THROTTLE_MS);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, chatSessionId, turns]);

  useEffect(() => () => {
    startSeqRef.current += 1;
    const current = activeRunRef.current;
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    if (available && current) {
      const cmd = current.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      void invoke(cmd, { runId: current.runId }).catch(() => {});
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dirtyPersistRef.current) {
      dirtyPersistRef.current = false;
      const snap = latestPersistRef.current;
      if (snap.chatSessionId && snap.turns.length > 0) {
        saveSessionTurns(snap.scopeKey, snap.chatSessionId, snap.engineSessionId, snap.turns);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const running = activeRun !== null || startingTurnId !== null;

  useEffect(() => {
    onBusyChange?.(running);
  }, [running, onBusyChange]);

  useEffect(() => {
    if (stopSignal !== undefined && stopSignal !== prevStopRef.current) {
      prevStopRef.current = stopSignal;
      if (activeRunRef.current) void cancelRun();
      else if (startingTurnIdRef.current) {
        const id = startingTurnIdRef.current;
        startSeqRef.current += 1;
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        setTurns(previous => previous.map(turn => turn.id === id
          ? { ...turn, status: 'error', error: 'Cancelled' }
          : turn));
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopSignal]);

  useEffect(() => {
    if (compactSignal !== undefined && compactSignal !== prevCompactRef.current) {
      prevCompactRef.current = compactSignal;
      setTurns(prev => (prev.length > 4 ? compactTurns(prev, 4) : prev));
    }
  }, [compactSignal]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    const refresh = (ev?: Event) => {
      const selected = (ev as CustomEvent<{ selected?: string }> | undefined)?.detail?.selected;
      if (selected) {
        setRepoCwd(selected);
        return;
      }
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive) return;
        if (Array.isArray(list) && list.length > 0) {
          const saved = loadLastFolder();
          setRepoCwd(prev => {
            if (prev && list.includes(prev)) return prev;
            if (saved && list.includes(saved)) return saved;
            return list[0];
          });
        } else {
          setRepoCwd('');
        }
      }, () => {});
    };
    refresh();
    invoke<string>('harness_current_dir').then(cwd => {
      if (alive && typeof cwd === 'string' && cwd.trim()) {
        setTrustCandidate(prev => prev || cwd.trim());
      }
    }, () => {});
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    };
  }, [available]);

  function startPromptWithRepo(prompt: string, targetRepo: string) {
    const seq = ++startSeqRef.current;
    const prevRun = activeRunRef.current;
    const prevTurnId = prevRun?.turnId ?? startingTurnIdRef.current;
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    setActiveRun(null);
    setStartingTurnId(null);
    setPendingApproval(null);
    if (prevRun) {
      const prevCmd = prevRun.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      void invoke(prevCmd, { runId: prevRun.runId }).catch(() => {});
    }
    const target = detectRunTarget(prompt);
    const openCodeFree = runMode === 'engine' && isOpenCodeFreeModel(engineProviderId, engineModel);
    const mode: 'cli' | 'engine' = runMode === 'cli' || openCodeFree ? 'cli' : target.mode;
    const resolvedCliProvider = openCodeFree ? 'opencode-sub' : target.mode === 'cli' && target.providerId ? target.providerId : providerId;
    const id = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const markPrevSuperseded = (prev: MessageTurn[]) => (
      prevTurnId
        ? prev.map(t => (t.id === prevTurnId && t.status === 'running' ? { ...t, status: 'error' as const, error: t.error || 'Cancelled' } : t))
        : prev
    );

    if (mode === 'engine') {
      const model = engineModel.trim() || selectedEngineProvider?.modelHint || '';
      if (!model) {
        setTurns(prev => [...markPrevSuperseded(prev), { id, mode, prompt, output: '', error: 'Enter a model ID first.', bin: '', status: 'error' }]);
        return;
      }
      startingTurnIdRef.current = id;
      setStartingTurnId(id);
      setTurns(prev => [...markPrevSuperseded(prev), { id, mode, prompt, output: '', error: '', bin: `${engineProviderId} · ${model}`, status: 'running', toolCalls: [], startedAt: Date.now() }]);
      const caps = loadCapabilities();
      invoke<EngineHandle>('engine_run_start', {
        workspaceId: workspaceId || 'company',
        provider: engineProviderId,
        model,
        effort: engineEffort ?? null,
        repoCwd: targetRepo,
        prompt,
        sessionId: sessionIdRef.current,
        secretName: selectedEngineProvider?.secretName ?? null,
        permissionMode,
        systemPrompt: composeSystemPrompt(loadSystemPromptConfig()),
        toolAccess: caps.toolAccess,
        capabilities: {
          autoMemory: caps.autoMemory,
          mcpBinding: caps.mcpBinding,
          pluginsSkills: caps.pluginsSkills,
        },
      }).then(
        handle => {
          if (seq !== startSeqRef.current) {
            void invoke('engine_run_cancel', { runId: handle.runId }).catch(() => {});
            return;
          }
          sessionIdRef.current = handle.sessionId;
          startingTurnIdRef.current = null;
          setStartingTurnId(null);
          const nextRun: ActiveRun = { runId: handle.runId, turnId: id, mode: 'engine' };
          activeRunRef.current = nextRun;
          setActiveRun(nextRun);
          setTurns(prev => prev.map(t => (t.id === id ? { ...t, sessionId: handle.sessionId } : t)));
        },
        reason => {
          if (seq !== startSeqRef.current) return;
          startingTurnIdRef.current = null;
          setStartingTurnId(null);
          if (!targetRepo && String(reason) === 'repo_cwd is required') {
            setTurns(prev => prev.filter(t => t.id !== id));
            setTrustError('');
            setTrustPrompt(prompt);
            return;
          }
          setTurns(prev => prev.map(t => (t.id === id ? { ...t, status: 'error', error: String(reason) } : t)));
        },
      );
      return;
    }

    startingTurnIdRef.current = id;
    setStartingTurnId(id);
    offsetRef.current = 0;
    setTurns(prev => [...markPrevSuperseded(prev), { id, mode, prompt, output: '', error: '', bin: '', status: 'running', startedAt: Date.now() }]);
    const previousCliSession = openCodeFree
      ? [...turns].reverse().find(t => t.mode === 'cli' && t.bin === 'opencode' && t.sessionId)?.sessionId
      : undefined;
    invoke<RunHandle>('agent_run_start', {
      providerId: resolvedCliProvider,
      repoCwd: targetRepo,
      prompt,
      model: openCodeFree ? engineModel : null,
      cliSession: previousCliSession ?? null,
    }).then(
      handle => {
        if (seq !== startSeqRef.current) {
          void invoke('agent_run_cancel', { runId: handle.runId }).catch(() => {});
          return;
        }
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        const nextRun: ActiveRun = { runId: handle.runId, turnId: id, mode: 'cli' };
        activeRunRef.current = nextRun;
        setActiveRun(nextRun);
        setTurns(prev => prev.map(t => (t.id === id ? { ...t, bin: handle.bin } : t)));
      },
      reason => {
        if (seq !== startSeqRef.current) return;
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        setTurns(prev => prev.map(t => (t.id === id ? { ...t, status: 'error', error: String(reason) } : t)));
      },
    );
  }

  async function browseTrustFolder() {
    if (!available || trustBusy) return;
    setTrustError('');
    try {
      const picked = await pickFolderOnly(trustCandidate);
      if (picked) setTrustCandidate(picked);
    } catch (reason) {
      setTrustError(String(reason));
    }
  }

  async function resetBreakerAndRetry(errMsg: string, resumePrompt: string) {
    if (!available) return;
    const match = errMsg.match(/Circuit breaker is open for '([^']+)'/);
    const agentId = match?.[1] || engineProviderId;
    try {
      await invoke('harness_breaker_reset', { agentId });
    } catch {
      // Surface through a clean retry if breaker is already closed or reset failed.
    }
    sendInteractivePrompt(resumePrompt);
  }

  async function pickFolderAndRetry(resumePrompt?: string) {
    if (!available || trustBusy) return;
    setTrustBusy(true);
    setTrustError('');
    try {
      const chosen = await pickAndTrustFolder(repoCwd || trustCandidate);
      if (chosen) {
        setRepoCwd(chosen);
        setTrustCandidate(chosen);
        setTrustPrompt(null);
        if (resumePrompt) startPromptWithRepo(resumePrompt, chosen);
      }
    } catch (reason) {
      setTrustError(String(reason));
    } finally {
      setTrustBusy(false);
    }
  }

  async function confirmTrustFolder() {
    const clean = trustCandidate.trim();
    if (!clean || trustBusy) return;
    setTrustBusy(true);
    setTrustError('');
    try {
      const updated = await invoke<string[]>('harness_trusted_repo_add', { path: clean });
      const chosen = Array.isArray(updated) && updated.length > 0 ? updated[updated.length - 1] : clean;
      setRepoCwd(chosen);
      emitTrustedReposChanged({ selected: chosen, repos: Array.isArray(updated) ? updated : [chosen] });
      const resume = trustPrompt;
      setTrustPrompt(null);
      if (resume) startPromptWithRepo(resume, chosen);
    } catch (reason) {
      setTrustError(String(reason));
    } finally {
      setTrustBusy(false);
    }
  }

  useEffect(() => {
    if (!pendingPrompt.trim()) return;
    const prompt = pendingPrompt.trim();
    onClearPending();
    if (activeRunRef.current || startingTurnIdRef.current) {
      setQueuedPrompts(previous => [...previous, prompt]);
      return;
    }
    if (!available) {
      const target = detectRunTarget(prompt);
      const mode: 'cli' | 'engine' = runMode === 'cli' ? 'cli' : target.mode;
      const id = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setTurns(prev => [...prev, {
        id,
        mode,
        prompt,
        output: '',
        error: 'Open the Tauri desktop app to run the Rust engine or a signed-in coding CLI.',
        bin: '',
        status: 'error',
      }]);
      return;
    }
    sendInteractivePrompt(prompt);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrompt, onClearPending, available, providerId, runMode, repoCwd, engineProviderId, engineModel, selectedEngineProvider, workspaceId]);

  useEffect(() => {
    if (running || pendingPrompt.trim() || !queuedPrompts.length) return;
    const [next, ...rest] = queuedPrompts;
    setQueuedPrompts(rest);
    sendInteractivePrompt(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, pendingPrompt, queuedPrompts]);

  useEffect(() => {
    const interrupt = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && activeRunRef.current) {
        void cancelRun();
      }
    };
    window.addEventListener('keydown', interrupt);
    return () => window.removeEventListener('keydown', interrupt);
  }, []);

  useEffect(() => {
    if (!available || !activeRun) return;
    let alive = true;
    let timer: number | undefined;
    let lastSnapshot = '';
    let unchangedPolls = 0;
    const { runId, turnId, mode } = activeRun;

    const isCurrent = () => (
      alive &&
      activeRunRef.current?.runId === runId &&
      activeRunRef.current?.turnId === turnId
    );

    const poll = () => {
      if (!isCurrent()) return;
      if (mode === 'engine') {
        invoke<EnginePoll>('engine_run_poll', { runId }).then(res => {
          if (!isCurrent()) return;
          const snapshot = JSON.stringify(res);
          if (snapshot !== lastSnapshot) {
            lastSnapshot = snapshot;
            unchangedPolls = 0;
            setPendingApproval(res.done ? null : (res.pendingApproval ?? null));
            setTurns(prev => prev.map(t => (
              t.id === turnId
                ? {
                  ...t,
                  output: res.text,
                  plan: res.plan || t.plan,
                  toolCalls: res.toolCalls,
                  usage: res.usage,
                  sessionId: res.sessionId,
                  fallbackFrom: typeof res.fallbackFrom === 'string' && res.fallbackFrom.trim()
                    ? res.fallbackFrom.trim()
                    : t.fallbackFrom,
                  maxTokensBudget: typeof res.maxTokensBudget === 'number' && Number.isFinite(res.maxTokensBudget) && res.maxTokensBudget > 0
                    ? res.maxTokensBudget
                    : t.maxTokensBudget,
                  endSeq: typeof res.lastEventSeq === 'number' && Number.isFinite(res.lastEventSeq) && res.lastEventSeq >= 0
                    ? Math.floor(res.lastEventSeq)
                    : t.endSeq,
                  durationMs: res.done && t.startedAt
                    ? Math.max(100, Date.now() - t.startedAt)
                    : t.durationMs,
                  status: res.done ? (res.status === 'completed' ? 'done' : res.status === 'limited' ? 'limited' : 'error') : 'running',
                  error: res.error ?? (res.status === 'cancelled' ? 'Cancelled' : ''),
                }
                : t
            )));
          } else {
            unchangedPolls++;
          }
          if (res.done) {
            activeRunRef.current = null;
            setActiveRun(null);
            return;
          }
          timer = window.setTimeout(poll, runPollDelay(unchangedPolls));
        }, reason => {
          if (!isCurrent()) return;
          setPendingApproval(null);
          setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, status: 'error', error: String(reason) } : t)));
          activeRunRef.current = null;
          setActiveRun(null);
        });
        return;
      }

      invoke<RunPoll>('agent_run_poll', {
        runId,
        offset: offsetRef.current,
      }).then(res => {
        if (!isCurrent()) return;
        if (res.nextOffset > offsetRef.current) {
          offsetRef.current = res.nextOffset;
          if (res.chunk) {
            setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, output: t.output + res.chunk } : t)));
            if (runScrollRef.current && nearBottomRef.current) {
              runScrollRef.current.scrollTop = runScrollRef.current.scrollHeight;
            }
          }
        }
        if (res.cliSession) {
          setTurns(prev => prev.map(t => t.id === turnId && t.sessionId !== res.cliSession ? { ...t, sessionId: res.cliSession! } : t));
        }
        if (res.done) {
          const nextError = res.error
            ? res.error
            : res.exitCode && res.exitCode !== 0
              ? `Exited with code ${res.exitCode}`
              : '';
          setTurns(prev => prev.map(t => (
            t.id === turnId
              ? { ...t, status: nextError ? 'error' : 'done', error: nextError }
              : t
          )));
          activeRunRef.current = null;
          setActiveRun(null);
          return;
        }
        timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }, reason => {
        if (!isCurrent()) return;
        setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, status: 'error', error: String(reason) } : t)));
        activeRunRef.current = null;
        setActiveRun(null);
      });
    };

    timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [available, activeRun]);

  async function respondApproval(decision: 'approve' | 'accept_edits' | 'deny') {
    const current = activeRunRef.current;
    if (!available || !current || !pendingApproval) return;
    const callId = pendingApproval.callId;
    setPendingApproval(null);
    try {
      await invoke('engine_run_approve', { runId: current.runId, callId, decision });
    } catch {
      // Poll loop surfaces errors.
    }
  }

  async function cancelRun() {
    const current = activeRunRef.current;
    if (!available || !current) return;
    setPendingApproval(null);
    try {
      const cmd = current.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      await invoke(cmd, { runId: current.runId });
    } catch {
      // Poll loop surfaces errors.
    }
  }

  function copyText(key: string, text: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1200);
  }

  function revertBackendSession(index: number, target: MessageTurn) {
    const prevSid = target.sessionId ?? sessionIdRef.current;
    const priorEndSeq = index === 0 ? 0 : turns[index - 1]?.endSeq;
    if (available && prevSid && typeof priorEndSeq === 'number' && Number.isFinite(priorEndSeq) && priorEndSeq >= 0) {
      return invoke('engine_session_revert', { sessionId: prevSid, toSeq: Math.floor(priorEndSeq) });
    }
  }

  function revertTo(index: number) {
    const target = turns[index];
    if (!target) return;
    const current = activeRunRef.current;
    const pendingTurn = current?.turnId ?? startingTurnIdRef.current;
    const revertingActive = pendingTurn !== null && turns.slice(index).some(t => t.id === pendingTurn);
    if (revertingActive) {
      cancelActiveRunIfAny();
    }
    void revertBackendSession(index, target)?.catch(() => {});
    if (index === 0) sessionIdRef.current = null;
    setTurns(prev => prev.slice(0, index));
    onRevertPrompt(stripContextHints(target.prompt));
  }

  const hasContent = running || turns.length > 0 || Boolean(trustPrompt);

  function sendInteractivePrompt(prompt: string) {
    const clean = prompt.trim();
    if (!clean || !available) return;
    if (!repoCwd && !isOpenCodeFreeModel(engineProviderId, engineModel) && (runMode === 'cli' || detectRunTarget(clean).mode === 'cli')) {
      setTrustError('');
      setTrustPrompt(clean);
      return;
    }
    startPromptWithRepo(clean, repoCwd);
  }

  async function rerunFromIndex(index: number, nextPrompt: string) {
    const clean = nextPrompt.trim();
    const target = turns[index];
    if (!available || !clean || !target || activeRunRef.current || startingTurnIdRef.current) return;
    const seq = ++startSeqRef.current;
    startingTurnIdRef.current = target.id;
    setStartingTurnId(target.id);
    try {
      await revertBackendSession(index, target);
    } catch (reason) {
      if (seq === startSeqRef.current) {
        setTurns(prev => prev.map(turn => turn.id === target.id
          ? { ...turn, error: `Could not regenerate the response: ${String(reason)}` }
          : turn));
      }
      return;
    } finally {
      if (seq === startSeqRef.current) {
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
      }
    }
    if (seq !== startSeqRef.current) return;
    if (index === 0) sessionIdRef.current = null;
    setEditingIdx(null);
    setEditDraft('');
    setTurns(prev => prev.slice(0, index));
    sendInteractivePrompt(clean);
  }

  function openCanvasFromSnippet(title: string, language: string, content: string) {
    if (!onOpenKit) return;
    const kit: KitItem = {
      id: `kit-canvas-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: title.slice(0, 64),
      kind: classifyKitKind(language, content),
      language,
      content,
      createdAtMs: Date.now(),
      version: 1,
    };
    onOpenKit(kit);
  }

  function handleRunScroll() {
    const el = runScrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist <= 96;
    nearBottomRef.current = near;
    setShowJumpDown(!near && el.scrollHeight > el.clientHeight + 48);
  }

  function jumpToBottom() {
    const el = runScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    nearBottomRef.current = true;
    setShowJumpDown(false);
  }

  useEffect(() => {
    onActiveChange?.(hasContent);
  }, [hasContent, onActiveChange]);

  useEffect(() => {
    if (!hasContent || !runScrollRef.current || !nearBottomRef.current) return;
    runScrollRef.current.scrollTop = runScrollRef.current.scrollHeight;
  }, [hasContent, turns]);

  if (!hasContent) return null;

  const approvalTarget = document.getElementById('kova-prompt-approval');
  const approvalCard = pendingApproval ? (
        <div className="kova-trust-card" role="dialog" aria-label="Approve tool action">
          <strong className="kova-trust-title">
            Allow <span className="sp-mono">{pendingApproval.toolName}</span>?
          </strong>
          <p className="kova-trust-desc">{pendingApproval.summary}</p>
          <pre className="kova-run-log" style={{ maxHeight: 110, margin: 0 }}>{pendingApproval.argsPreview}</pre>
          <div className="kova-trust-actions">
            <button type="button" className="kova-trust-btn-primary" onClick={() => void respondApproval('approve')}>
              Approve
            </button>
            {pendingApproval.allowAcceptEdits && (
              <button type="button" className="kova-trust-btn" onClick={() => void respondApproval('accept_edits')}>
                Accept edits
              </button>
            )}
            <button type="button" className="kova-trust-btn" onClick={() => void respondApproval('deny')}>
              Deny
            </button>
          </div>
        </div>
  ) : null;

  return (
    <section ref={runScrollRef} onScroll={handleRunScroll} className="kova-run" aria-label="Live agent output">
      {trustPrompt && (
        <div className="kova-trust-card" role="dialog" aria-label="Trust this folder">
          <strong className="kova-trust-title">Do you trust this folder?</strong>
          <p className="kova-trust-desc">
            KOVA will be able to read, create, edit, move, delete files, and run allowlisted commands inside this directory.
          </p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="text"
              className="kova-trust-input"
              style={{ flex: 1 }}
              aria-label="Folder path to trust"
              placeholder="/path/to/your/project"
              value={trustCandidate}
              disabled={trustBusy}
              onChange={e => setTrustCandidate(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void confirmTrustFolder(); }}
            />
            <button type="button" className="kova-trust-btn" disabled={trustBusy} onClick={() => void browseTrustFolder()}>
              Browse…
            </button>
          </div>
          {trustError && <p className="kova-run-error" role="alert">{trustError}</p>}
          <div className="kova-trust-actions">
            <button type="button" className="kova-trust-btn-primary" disabled={trustBusy || !trustCandidate.trim()} onClick={() => void confirmTrustFolder()}>
              {trustBusy ? 'Trusting…' : 'Yes, trust this folder'}
            </button>
            <button type="button" className="kova-trust-btn" disabled={trustBusy} onClick={() => setTrustPrompt(null)}>
              Not now
            </button>
          </div>
        </div>
      )}
      {approvalCard && (approvalTarget ? createPortal(approvalCard, approvalTarget) : approvalCard)}
      {turns.length > 0 && (
        <div className="kova-turns">
          {turns.map((turn, idx) => {
            const parsed = extractThinkingAndText(turn.output || '');
            const isLast = idx === turns.length - 1;
            const followUps = isLast && turn.status === 'done' && parsed.body
              ? suggestFollowUps(turn.prompt, parsed.body)
              : [];
            const hasSteps = Boolean(turn.plan || parsed.thinking) || Boolean(turn.toolCalls && turn.toolCalls.length > 0);
            const stepsOpen = expandedThinking[turn.id] ?? (turn.status === 'running');

            return (
              <div key={turn.id} className="kova-turn">
                <div className="kova-msg kova-msg-user">
                  {editingIdx === idx ? (
                    <div className="kova-inline-edit">
                      <textarea
                        aria-label="Edit prompt"
                        value={editDraft}
                        autoFocus
                        onChange={e => setEditDraft(e.target.value)}
                        onKeyDown={e => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            rerunFromIndex(idx, editDraft);
                          } else if (e.key === 'Escape') {
                            setEditingIdx(null);
                          }
                        }}
                      />
                      <div className="kova-inline-edit-actions">
                        <button type="button" className="kova-ui-btn" onClick={() => setEditingIdx(null)}>
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="kova-ui-btn"
                          disabled={!editDraft.trim()}
                          onClick={() => rerunFromIndex(idx, editDraft)}
                        >
                          Save &amp; Send
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="kova-msg-bubble">{stripContextHints(turn.prompt)}</p>
                      <MessageActions
                        targetKey={`${turn.id}-u`}
                        copiedKey={copiedKey}
                        onCopy={() => copyText(`${turn.id}-u`, stripContextHints(turn.prompt))}
                        onEdit={() => { setEditingIdx(idx); setEditDraft(stripContextHints(turn.prompt)); }}
                        onFork={() => onForkPrompt(stripContextHints(turn.prompt))}
                        onRevert={() => revertTo(idx)}
                      />
                    </>
                  )}
                </div>

                {!parsed.body && turn.fallbackFrom && (
                  <p className="kova-run-tps">switched from {turn.fallbackFrom}</p>
                )}

                {turn.error && (() => {
                  const targetSection = settingsSectionForError(turn.error);
                  const isWebSearchBlocked =
                    turn.error.includes('Live web search was rate-limited') ||
                    turn.error.includes('Brave Search, Exa, or Tavily');
                  return (
                    <p className="kova-run-error" role="alert">
                      {turn.error}
                      {(turn.error.includes('not trusted') || turn.error.includes('Trusted repos')) && (
                        <>
                          {' '}
                          <button type="button" className="kova-run-link" onClick={() => void pickFolderAndRetry(turn.prompt)}>
                            Choose folder…
                          </button>
                        </>
                      )}
                      {turn.error.includes('Circuit breaker is open') && (
                        <>
                          {' '}
                          <button type="button" className="kova-run-link" onClick={() => void resetBreakerAndRetry(turn.error, turn.prompt)}>
                            Reset breaker &amp; retry
                          </button>
                        </>
                      )}
                      {isWebSearchBlocked && onOpenConnectors && (
                        <>
                          {' '}
                          <button type="button" className="kova-run-link" onClick={onOpenConnectors}>
                            Set up search connector
                          </button>
                        </>
                      )}
                      {targetSection && (
                        <>
                          {' '}
                          <button type="button" className="kova-run-link" onClick={() => onOpenSettings(targetSection)}>
                            Open Settings
                          </button>
                        </>
                      )}
                    </p>
                  );
                })()}

                {(turn.output || turn.status === 'running') && (
                  <div className="kova-msg kova-msg-ai" data-running={turn.status === 'running' ? 'true' : undefined}>
                    <div className="kova-ai-row">
                      <span className="kova-ai-gutter" aria-hidden="true">
                        <img src={kovaLogo} alt="" width={20} height={20} />
                      </span>
                      <div className="kova-ai-body">
                        {hasSteps && (
                          <div className="kova-steps">
                            <button
                              type="button"
                              className="kova-steps-toggle"
                              aria-expanded={stepsOpen}
                              onClick={() => setExpandedThinking(prev => ({ ...prev, [turn.id]: !stepsOpen }))}
                            >
                              {turn.status !== 'running' && turn.durationMs
                                ? `Worked for ${Math.floor(turn.durationMs / 60000)}m ${Math.round(turn.durationMs / 1000) % 60}s`
                                : turn.plan || parsed.thinking ? 'Plan and activity' : 'Steps'}
                              {turn.toolCalls && turn.toolCalls.length > 0 ? ` · ${turn.toolCalls.length} tool call${turn.toolCalls.length === 1 ? '' : 's'}` : ''}
                            </button>
                            {stepsOpen && (
                              <div className="kova-steps-body">
                                {turn.plan && <div><strong>Plan</strong><div>{turn.plan}</div></div>}
                                {parsed.thinking && <div>{parsed.thinking}</div>}
                                {turn.toolCalls?.map(tc => {
                                  const labels: Record<string, string> = {
                                    read_file: tc.running ? 'Reading' : 'Read',
                                    write_file: tc.running ? 'Writing' : 'Wrote',
                                    edit_file: tc.running ? 'Editing' : 'Edited',
                                    run_command: tc.running ? 'Running' : 'Ran',
                                    start_preview: tc.running ? 'Starting preview' : 'Started preview',
                                  };
                                  const query = tc.name === 'run_command' ? searchActivity(tc.summary) : null;
                                  const searching = query !== null;
                                  const label = searching ? (tc.running ? 'Searching' : 'Searched') : tc.change ? 'Edited' : labels[tc.name] ?? tc.name.replaceAll('_', ' ');
                                  const display = searching ? query : tc.change ? tc.change.path.split(/[\\/]/).pop() : tc.summary;
                                  return (
                                    <details className="kova-activity-item" key={tc.call_id}>
                                      <summary>
                                        <span aria-label={tc.running ? 'Running' : tc.ok ? 'Completed' : 'Failed'}>
                                          {searching ? (
                                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5" /><path d="m10 10 4 4" /></svg>
                                          ) : tc.change ? (
                                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="m3 10 7.5-7.5 3 3L6 13l-4 1z" /></svg>
                                          ) : tc.running ? '◌' : tc.ok ? '✓' : '×'}
                                        </span>
                                        {' '}{label}{' '}{display && display !== tc.name && <span className={tc.change ? 'kova-activity-file' : 'kova-activity-text'}>{display}</span>}
                                        {tc.change && <><b className="change-added"> +{tc.change.added}</b><b className="change-removed"> -{tc.change.removed}</b></>}
                                      </summary>
                                      {tc.output && <pre>{tc.output}</pre>}
                                    </details>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                        {turn.status === 'running' && !parsed.body && (
                          <KovaThinking
                            startedAt={turn.startedAt}
                            activity={(() => {
                              const current = turn.toolCalls?.find(tc => tc.running);
                              const query = current?.name === 'run_command' ? searchActivity(current.summary) : null;
                              return query ? `Searching ${query}` : undefined;
                            })()}
                            label={turn.toolCalls && turn.toolCalls.length > 0
                              ? turn.toolCalls[turn.toolCalls.length - 1].name
                              : (turn.bin || undefined)}
                            onStop={() => void cancelRun()}
                          />
                        )}
                        {parsed.body && (
                          <div className="kova-run-panel">
                            <MarkdownOutput
                              text={parsed.body}
                              onPrompt={sendInteractivePrompt}
                              onOpenCanvas={onOpenKit ? openCanvasFromSnippet : undefined}
                            />
                          </div>
                        )}
                        {turn.status === 'running' && parsed.body && (
                          <KovaThinking
                            compact
                            startedAt={turn.startedAt}
                            label={turn.toolCalls && turn.toolCalls.length > 0
                              ? turn.toolCalls[turn.toolCalls.length - 1].name
                              : undefined}
                            onStop={() => void cancelRun()}
                          />
                        )}
                        {(() => {
                          const turnKits = kitsEnabled && turn.status === 'done' ? extractKitsFromOutput(parsed.body || turn.output, turn.id, turn.prompt) : [];
                          if (turnKits.length === 0) return null;
                          return (
                            <div className="kova-kit-cards" aria-label="Generated Kits">
                              {turnKits.map(kit => (
                                <button
                                  key={kit.id}
                                  type="button"
                                  className="kova-kit-card"
                                  onClick={() => onOpenKit?.(kit)}
                                >
                                  <span className="kova-kit-card-left">
                                    <span className="kits-kind-pill">{kitKindLabel(kit.kind, kit.language)}</span>
                                    <span className="kova-kit-card-copy">
                                      <span className="kova-kit-card-title">{kit.title}</span>
                                      <span className="kova-kit-card-meta">v{kit.version} · {kit.content.split('\n').length} lines</span>
                                    </span>
                                  </span>
                                  <span className="kova-kit-card-cta">Open Kit ›</span>
                                </button>
                              ))}
                            </div>
                          );
                        })()}
                        {turn.status !== 'running' && Boolean(turn.toolCalls?.some(tc => tc.change)) && (
                          <details className="kova-file-changes">
                            <summary>
                              Edited {[...new Set(turn.toolCalls?.flatMap(tc => tc.change ? [tc.change.path] : []))].length} files
                              <span>View changes</span>
                            </summary>
                            {turn.toolCalls?.filter(tc => tc.change).map(tc => (
                              <details key={tc.call_id} className="kova-activity-item">
                                <summary>{tc.change!.path} <b className="change-added">+{tc.change!.added}</b> <b className="change-removed">-{tc.change!.removed}</b></summary>
                                <pre>{tc.change!.diff}</pre>
                              </details>
                            ))}
                          </details>
                        )}
                        {parsed.body && (() => {
                          const tps = formatTokensPerSecond(turn);
                          const tokTotal = turn.usage && turn.usage.totalTokens > 0
                            ? `${formatTokenCount(turn.usage.totalTokens)} tok`
                            : null;
                          const budget = turn.maxTokensBudget ?? DEFAULT_MAX_TOKENS_BUDGET;
                          const tipParts: string[] = [];
                          if (turn.usage && turn.usage.totalTokens > 0) {
                            tipParts.push(`${formatTokenCount(turn.usage.outputTokens)} out · ${formatTokenCount(turn.usage.totalTokens)} / ${formatTokenCount(budget)} tok`);
                          }
                          if (turn.durationMs) tipParts.push(`${(turn.durationMs / 1000).toFixed(1)}s`);
                          const metaText = [
                            tps,
                            tokTotal,
                            turn.fallbackFrom ? `switched from ${turn.fallbackFrom}` : null,
                          ].filter(Boolean).join(' · ');
                          const metaNode = metaText ? (
                            <span className="kova-run-tps" title={tipParts.join(' · ') || undefined}>
                              {metaText}
                            </span>
                          ) : null;
                          return (
                            <MessageActions
                              targetKey={`${turn.id}-a`}
                              copiedKey={copiedKey}
                              onCopy={() => copyText(`${turn.id}-a`, parsed.body)}
                              onRegen={() => rerunFromIndex(idx, turn.prompt)}
                              onFork={() => onForkPrompt(stripContextHints(turn.prompt))}
                              onRevert={() => revertTo(idx)}
                              meta={metaNode}
                            />
                          );
                        })()}
                        {followUps.length > 0 && (
                          <div className="kova-followups" aria-label="Follow-up suggestions">
                            {followUps.map(label => (
                              <button
                                key={label}
                                type="button"
                                className="kova-followup-chip"
                                onClick={() => sendInteractivePrompt(label)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {queuedPrompts.length > 0 && (
        <div className="kova-steps-body" aria-label="Queued messages">
          {queuedPrompts.map((prompt, index) => (
            <div key={index}>Queued · {prompt} <button type="button" onClick={() =>
              setQueuedPrompts(previous => previous.filter((_, i) => i !== index))
            }>Remove</button></div>
          ))}
        </div>
      )}
      {showJumpDown && (
        <button type="button" className="kova-jump-bottom" onClick={jumpToBottom} aria-label="Scroll to latest message">
          ↓ Latest
        </button>
      )}
    </section>
  );
}
