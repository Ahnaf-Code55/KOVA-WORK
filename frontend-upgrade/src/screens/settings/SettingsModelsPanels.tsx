import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { LoadingSkeleton } from '../../UiStates';
import SettingsProvidersPanel from './SettingsProvidersPanel';

export interface SettingsPanelProps {
  onNavigate: (page: string) => void;
}

type ModelTier = 'fast' | 'balanced' | 'frontier';

interface RouteEntry {
  id: string;
  provider: string;
  model: string;
  tier: ModelTier;
  inputCostPerM: number;
  outputCostPerM: number;
  secretName: string | null;
  enabled: boolean;
  priority: number;
  maxContextTokens: number;
}

interface RouterConfig {
  version: number;
  defaultTier: ModelTier;
  autoEscalateAfterFailures: number;
  routes: RouteEntry[];
}

interface RouteHealthStats {
  routeId: string;
  calls: number;
  errors: number;
  errorRatePct: number;
  emaLatencyMs: number;
}

interface RouteDraftFields {
  priority: string;
  tier: ModelTier;
  enabled: boolean;
}

interface NewRouteForm {
  id: string;
  provider: string;
  model: string;
  tier: ModelTier;
  inputCostPerM: string;
  outputCostPerM: string;
  priority: string;
  maxContextTokens: string;
  secretName: string;
}

const TIER_OPTIONS: { value: ModelTier; label: string }[] = [
  { value: 'fast', label: 'Fast' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'frontier', label: 'Frontier' },
];

const ID_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_ROUTES = 64;

const SECRET_NAME_DENYLIST = [
  'sk-',
  'sk_live_',
  'sk_test_',
  'ghp_',
  'gho_',
  'ghs_',
  'github_pat_',
  'glpat-',
  'akia',
  'aiza',
  'xox',
  'nvapi-',
  'ya29.',
];

const INITIAL_NEW_ROUTE: NewRouteForm = {
  id: '',
  provider: '',
  model: '',
  tier: 'balanced',
  inputCostPerM: '0',
  outputCostPerM: '0',
  priority: '50',
  maxContextTokens: '128000',
  secretName: '',
};


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelTier(value: unknown): value is ModelTier {
  return value === 'fast' || value === 'balanced' || value === 'frontier';
}

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err.replace(/\.$/, '');
  if (err instanceof Error && err.message) return err.message.replace(/\.$/, '');
  return 'Unexpected desktop IPC error';
}

function parseRouterConfig(raw: unknown): RouterConfig {
  if (!isRecord(raw)) {
    throw new Error('Router configuration returned an invalid payload');
  }
  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1;
  const defaultTier: ModelTier = isModelTier(raw.defaultTier) ? raw.defaultTier : 'fast';
  const autoEscalateAfterFailures =
    typeof raw.autoEscalateAfterFailures === 'number' && Number.isFinite(raw.autoEscalateAfterFailures)
      ? Math.max(1, Math.trunc(raw.autoEscalateAfterFailures))
      : 2;
  const rawRoutes = Array.isArray(raw.routes) ? raw.routes : [];
  const routes: RouteEntry[] = rawRoutes.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`Route entry ${idx + 1} is invalid`);
    }
    const id = typeof item.id === 'string' ? item.id : '';
    const provider = typeof item.provider === 'string' ? item.provider : '';
    const model = typeof item.model === 'string' ? item.model : '';
    const tier: ModelTier = isModelTier(item.tier) ? item.tier : 'balanced';
    const inputCostPerM =
      typeof item.inputCostPerM === 'number' && Number.isFinite(item.inputCostPerM)
        ? item.inputCostPerM
        : 0;
    const outputCostPerM =
      typeof item.outputCostPerM === 'number' && Number.isFinite(item.outputCostPerM)
        ? item.outputCostPerM
        : 0;
    const secretName =
      typeof item.secretName === 'string' && item.secretName.trim().length > 0
        ? item.secretName.trim()
        : null;
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
    const priority =
      typeof item.priority === 'number' && Number.isFinite(item.priority)
        ? Math.max(0, Math.trunc(item.priority))
        : 0;
    const maxContextTokens =
      typeof item.maxContextTokens === 'number' && Number.isFinite(item.maxContextTokens) && item.maxContextTokens > 0
        ? Math.trunc(item.maxContextTokens)
        : 128000;
    return {
      id,
      provider,
      model,
      tier,
      inputCostPerM,
      outputCostPerM,
      secretName,
      enabled,
      priority,
      maxContextTokens,
    };
  });
  return { version, defaultTier, autoEscalateAfterFailures, routes };
}

function parseHealthStats(raw: unknown): RouteHealthStats[] {
  if (!Array.isArray(raw)) return [];
  const rows: RouteHealthStats[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.routeId !== 'string') continue;
    const calls = typeof item.calls === 'number' && Number.isFinite(item.calls) ? item.calls : 0;
    const errors = typeof item.errors === 'number' && Number.isFinite(item.errors) ? item.errors : 0;
    const errorRatePct =
      typeof item.errorRatePct === 'number' && Number.isFinite(item.errorRatePct)
        ? item.errorRatePct
        : 0;
    const emaLatencyMs =
      typeof item.emaLatencyMs === 'number' && Number.isFinite(item.emaLatencyMs)
        ? item.emaLatencyMs
        : 0;
    rows.push({ routeId: item.routeId, calls, errors, errorRatePct, emaLatencyMs });
  }
  return rows;
}

function parseStrictInt(raw: string, min: number, max: number, label: string): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: `${label} is required` };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, error: `Enter a whole number for ${label.toLowerCase()}` };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { value: null, error: `Enter a whole number from ${min} to ${max}` };
  }
  return { value: parsed === 0 ? 0 : parsed, error: null };
}

function parseStrictFloat(raw: string, min: number, max: number, label: string): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: `${label} is required` };
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { value: null, error: `Enter a valid number for ${label.toLowerCase()}` };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return { value: null, error: `Enter a number from ${min} to ${max}` };
  }
  return { value: parsed === 0 ? 0 : parsed, error: null };
}

function validateSecretName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!ID_TOKEN_RE.test(trimmed)) {
    return 'Use ASCII letters, numbers, dots, underscores, or hyphens (max 64 chars)';
  }
  const lower = trimmed.toLowerCase();
  if (SECRET_NAME_DENYLIST.some((prefix) => lower.startsWith(prefix))) {
    return 'Reference a Vault key name, never a raw API key or token';
  }
  if (trimmed.length > 48 || (!trimmed.includes('_') && !trimmed.includes('.'))) {
    return 'Vault key names must be at most 48 chars and contain an underscore or dot';
  }
  return null;
}

function formatCost(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatExtraValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return 'Unserializable value';
  }
}

function routeDraftMapFrom(routes: RouteEntry[]): Record<string, RouteDraftFields> {
  const map: Record<string, RouteDraftFields> = {};
  for (const r of routes) {
    map[r.id] = {
      priority: String(r.priority),
      tier: r.tier,
      enabled: r.enabled,
    };
  }
  return map;
}

function cloneRouterConfig(cfg: RouterConfig): RouterConfig {
  return {
    version: cfg.version,
    defaultTier: cfg.defaultTier,
    autoEscalateAfterFailures: cfg.autoEscalateAfterFailures,
    routes: cfg.routes.map((r) => ({ ...r })),
  };
}

export function ModelRouterPanel({ onNavigate }: SettingsPanelProps) {
  const available = isTauri();
  const requestIdRef = useRef(0);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const [loading, setLoading] = useState(available);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [healthNotice, setHealthNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [savedConfig, setSavedConfig] = useState<RouterConfig | null>(null);
  const [draftVersion, setDraftVersion] = useState(1);
  const [defaultTier, setDefaultTier] = useState<ModelTier>('fast');
  const [escalateRaw, setEscalateRaw] = useState('2');
  const [routes, setRoutes] = useState<RouteEntry[]>([]);
  const [routeEdits, setRouteEdits] = useState<Record<string, RouteDraftFields>>({});
  const [healthStats, setHealthStats] = useState<RouteHealthStats[]>([]);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [newRoute, setNewRoute] = useState<NewRouteForm>(INITIAL_NEW_ROUTE);
  const [addErrors, setAddErrors] = useState<Partial<Record<keyof NewRouteForm, string>>>({});

  const hydrateDraft = useCallback((cfg: RouterConfig) => {
    setDraftVersion(cfg.version);
    setDefaultTier(cfg.defaultTier);
    setEscalateRaw(String(cfg.autoEscalateAfterFailures));
    setRoutes(cfg.routes.map((r) => ({ ...r })));
    setRouteEdits(routeDraftMapFrom(cfg.routes));
    setConfirmDeleteId(null);
  }, []);

  const loadAll = useCallback(async () => {
    if (!available) {
      setLoading(false);
      return;
    }
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setLoadError(null);
    setHealthNotice(null);
    setActionError(null);
    setNotice(null);

    try {
      const [configRes, healthRes] = await Promise.allSettled([
        invoke<unknown>('router_config_read'),
        invoke<unknown>('router_health_stats'),
      ]);
      if (reqId !== requestIdRef.current) return;

      if (configRes.status === 'rejected') {
        throw configRes.reason;
      }
      const parsed = parseRouterConfig(configRes.value);
      setSavedConfig(cloneRouterConfig(parsed));
      hydrateDraft(parsed);

      if (healthRes.status === 'fulfilled') {
        setHealthStats(parseHealthStats(healthRes.value));
      } else {
        setHealthStats([]);
        setHealthNotice(`Health stats unavailable: ${errorMessage(healthRes.reason)}`);
      }
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      setLoadError(errorMessage(err));
    } finally {
      if (reqId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [available, hydrateDraft]);

  useEffect(() => {
    void loadAll();
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadAll]);

  const closeConfirm = useCallback((restoreFocus: boolean) => {
    setConfirmDeleteId((prev) => {
      if (prev && restoreFocus) {
        const trigger = deleteTriggerRefs.current[prev];
        window.requestAnimationFrame(() => trigger?.focus());
      }
      return null;
    });
  }, []);

  useEffect(() => {
    if (!confirmDeleteId) return;
    confirmCancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeConfirm(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDeleteId, closeConfirm]);

  const escalateParsed = useMemo(
    () => parseStrictInt(escalateRaw, 1, 20, 'Failure threshold'),
    [escalateRaw],
  );

  const priorityErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const r of routes) {
      const edit = routeEdits[r.id];
      const check = parseStrictInt(edit?.priority ?? String(r.priority), 0, 10000, 'Priority');
      if (check.error) errors[r.id] = check.error;
    }
    return errors;
  }, [routes, routeEdits]);

  const hasDraftErrors =
    Boolean(escalateParsed.error) ||
    Object.keys(priorityErrors).length > 0 ||
    routes.length === 0;

  const isDirty = useMemo(() => {
    if (!savedConfig) return false;
    if (savedConfig.defaultTier !== defaultTier) return true;
    if (String(savedConfig.autoEscalateAfterFailures) !== escalateRaw.trim()) return true;
    if (savedConfig.routes.length !== routes.length) return true;
    for (let i = 0; i < routes.length; i += 1) {
      const current = routes[i];
      const original = savedConfig.routes[i];
      if (!original || current.id !== original.id) return true;
      const edit = routeEdits[current.id];
      if (!edit) return true;
      if (edit.tier !== original.tier) return true;
      if (edit.enabled !== original.enabled) return true;
      if (edit.priority.trim() !== String(original.priority)) return true;
      if (
        current.provider !== original.provider ||
        current.model !== original.model ||
        current.inputCostPerM !== original.inputCostPerM ||
        current.outputCostPerM !== original.outputCostPerM ||
        current.secretName !== original.secretName ||
        current.maxContextTokens !== original.maxContextTokens
      ) {
        return true;
      }
    }
    return false;
  }, [savedConfig, defaultTier, escalateRaw, routes, routeEdits]);

  const handleSaveConfig = async () => {
    if (!available || !savedConfig || saving || hasDraftErrors || escalateParsed.value === null) return;
    setSaving(true);
    setActionError(null);
    setNotice(null);

    const payload: RouterConfig = {
      version: draftVersion,
      defaultTier,
      autoEscalateAfterFailures: escalateParsed.value,
      routes: routes.map((r) => {
        const edit = routeEdits[r.id];
        const parsedPriority = parseStrictInt(edit?.priority ?? String(r.priority), 0, 10000, 'Priority');
        return {
          ...r,
          tier: edit?.tier ?? r.tier,
          enabled: edit?.enabled ?? r.enabled,
          priority: parsedPriority.value ?? r.priority,
        };
      }),
    };

    try {
      const written = await invoke<unknown>('router_config_write', { config: payload });
      const parsed = parseRouterConfig(written);
      setSavedConfig(cloneRouterConfig(parsed));
      hydrateDraft(parsed);
      setNotice('Router configuration saved');
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!savedConfig) return;
    hydrateDraft(savedConfig);
    setActionError(null);
    setNotice(null);
  };

  const updateRouteEdit = (routeId: string, patch: Partial<RouteDraftFields>) => {
    setRouteEdits((prev) => ({
      ...prev,
      [routeId]: {
        priority: prev[routeId]?.priority ?? '0',
        tier: prev[routeId]?.tier ?? 'balanced',
        enabled: prev[routeId]?.enabled ?? true,
        ...patch,
      },
    }));
    setNotice(null);
    setActionError(null);
  };

  const handleConfirmDeleteRoute = (routeId: string) => {
    if (routes.length <= 1) {
      setActionError('At least one route must remain configured');
      closeConfirm(true);
      return;
    }
    setRoutes((prev) => prev.filter((r) => r.id !== routeId));
    setRouteEdits((prev) => {
      const next = { ...prev };
      delete next[routeId];
      return next;
    });
    setConfirmDeleteId(null);
    setNotice('Route removed from draft. Save router configuration to apply');
    setActionError(null);
  };

  const handleAddRoute = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNotice(null);
    setActionError(null);

    if (routes.length >= MAX_ROUTES) {
      setActionError(`Maximum of ${MAX_ROUTES} routes reached`);
      return;
    }

    const errors: Partial<Record<keyof NewRouteForm, string>> = {};
    const id = newRoute.id.trim();
    const provider = newRoute.provider.trim();
    const model = newRoute.model.trim();
    const secretName = newRoute.secretName.trim();

    if (!ID_TOKEN_RE.test(id)) {
      errors.id = 'Use ASCII letters, numbers, dots, underscores, or hyphens (max 64 chars)';
    } else if (routes.some((r) => r.id === id)) {
      errors.id = 'A route with this ID already exists';
    }
    if (!provider || provider.length > 64) {
      errors.provider = 'Enter a provider name (max 64 chars)';
    }
    if (!model || model.length > 128) {
      errors.model = 'Enter a model identifier (max 128 chars)';
    }

    const inCost = parseStrictFloat(newRoute.inputCostPerM, 0, 10000, 'Input cost');
    if (inCost.error) errors.inputCostPerM = inCost.error;

    const outCost = parseStrictFloat(newRoute.outputCostPerM, 0, 10000, 'Output cost');
    if (outCost.error) errors.outputCostPerM = outCost.error;

    const prio = parseStrictInt(newRoute.priority, 0, 10000, 'Priority');
    if (prio.error) errors.priority = prio.error;

    const ctx = parseStrictInt(newRoute.maxContextTokens, 1, 10000000, 'Context tokens');
    if (ctx.error) errors.maxContextTokens = ctx.error;

    const secretErr = validateSecretName(secretName);
    if (secretErr) errors.secretName = secretErr;

    setAddErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const entry: RouteEntry = {
      id,
      provider,
      model,
      tier: newRoute.tier,
      inputCostPerM: inCost.value ?? 0,
      outputCostPerM: outCost.value ?? 0,
      secretName: secretName ? secretName : null,
      enabled: true,
      priority: prio.value ?? 50,
      maxContextTokens: ctx.value ?? 128000,
    };

    setRoutes((prev) => [...prev, entry]);
    setRouteEdits((prev) => ({
      ...prev,
      [entry.id]: {
        priority: String(entry.priority),
        tier: entry.tier,
        enabled: true,
      },
    }));
    setNewRoute(INITIAL_NEW_ROUTE);
    setAddErrors({});
    setNotice('Route added to draft. Save router configuration to apply');
  };

  const confirmTargetRoute = confirmDeleteId
    ? routes.find((r) => r.id === confirmDeleteId) ?? null
    : null;

  return (
    <>
      <SettingsProvidersPanel />
      <section className="sp-sheet" aria-labelledby="sp-heading-router">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-router">Model router</h2>
            <p>Configure tier routing, fallback priority, and Vault key references without storing raw API keys</p>
          </div>
          <div className="sp-control-inline">
            <button type="button" className="sp-btn" onClick={() => onNavigate('Governor')}>
              Open Governor
            </button>
            {available && (
              <button
                type="button"
                className="sp-btn"
                disabled={loading || saving}
                onClick={() => void loadAll()}
              >
                Refresh
              </button>
            )}
          </div>
        </div>

        {!available ? (
          <div className="sp-empty-inline" role="status">
            <strong>Desktop app required</strong>
            <p>Model routes and adaptive health telemetry live in the local Rust router store</p>
          </div>
        ) : loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading model router configuration" count={3} variant="row" />
          </div>
        ) : (
          <>
            {(loadError || actionError || notice) && (
              <div className="sp-inline-pad">
                {loadError && (
                  <div className="sp-banner sp-banner--error" role="alert">
                    <span>{loadError}</span>
                    <button type="button" className="sp-btn" onClick={() => void loadAll()}>
                      Retry
                    </button>
                  </div>
                )}
                {actionError && (
                  <div className="sp-banner sp-banner--error" role="alert">
                    <span>{actionError}</span>
                  </div>
                )}
                {notice && (
                  <div className="sp-banner sp-banner--success" role="status" aria-live="polite">
                    <span>{notice}</span>
                  </div>
                )}
              </div>
            )}

            {savedConfig && (
              <>
                <ul className="sp-rows">
                  <li className="sp-row">
                    <div className="sp-row-label">
                      <label className="sp-row-title" htmlFor="sp-router-default-tier">Default tier</label>
                      <p className="sp-row-desc">Starting tier when task classification does not request a higher capability</p>
                      <span className="sp-provenance">router.json (v{draftVersion})</span>
                    </div>
                    <div className="sp-row-control">
                      <select
                        id="sp-router-default-tier"
                        className="sp-select"
                        value={defaultTier}
                        disabled={saving}
                        onChange={(e) => {
                          if (isModelTier(e.target.value)) {
                            setDefaultTier(e.target.value);
                            setNotice(null);
                          }
                        }}
                      >
                        {TIER_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </li>

                  <li className="sp-row">
                    <div className="sp-row-label">
                      <label className="sp-row-title" htmlFor="sp-router-escalate">Auto-escalate after failures</label>
                      <p className="sp-row-desc">Promote to the next higher tier after this many consecutive failed attempts (1 to 20)</p>
                      <span className="sp-provenance">router.json</span>
                    </div>
                    <div className="sp-row-control">
                      <div className="sp-control-inline">
                        <input
                          id="sp-router-escalate"
                          type="text"
                          inputMode="numeric"
                          className="sp-input sp-input--num"
                          value={escalateRaw}
                          disabled={saving}
                          aria-invalid={Boolean(escalateParsed.error)}
                          aria-describedby={escalateParsed.error ? 'sp-router-escalate-err' : undefined}
                          onChange={(e) => {
                            setEscalateRaw(e.target.value);
                            setNotice(null);
                          }}
                        />
                        <span className="sp-unit">fails</span>
                      </div>
                      {escalateParsed.error && (
                        <p id="sp-router-escalate-err" className="sp-field-error" role="alert">
                          {escalateParsed.error}
                        </p>
                      )}
                    </div>
                  </li>
                </ul>

                <div className="sp-sheet-head">
                  <div>
                    <h2>Configured routes ({routes.length})</h2>
                    <p>Lower priority values are preferred within the same tier before error and latency penalties</p>
                  </div>
                  <div className="sp-control-inline">
                    {isDirty && (
                      <button
                        type="button"
                        className="sp-btn"
                        disabled={saving}
                        onClick={handleDiscard}
                      >
                        Discard changes
                      </button>
                    )}
                    <button
                      type="button"
                      className="sp-btn sp-btn--primary"
                      disabled={saving || !isDirty || hasDraftErrors}
                      onClick={() => void handleSaveConfig()}
                    >
                      {saving ? 'Saving' : 'Save router config'}
                    </button>
                  </div>
                </div>

                <div className="sp-table-wrap">
                  <table className="sp-data-table">
                    <thead>
                      <tr>
                        <th scope="col">Route</th>
                        <th scope="col">Provider / model</th>
                        <th scope="col">Cost / 1M</th>
                        <th scope="col">Vault key</th>
                        <th scope="col">Tier</th>
                        <th scope="col">Priority</th>
                        <th scope="col">Enabled</th>
                        <th scope="col">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {routes.map((route) => {
                        const edit = routeEdits[route.id] ?? {
                          priority: String(route.priority),
                          tier: route.tier,
                          enabled: route.enabled,
                        };
                        const prioErr = priorityErrors[route.id];
                        const prioInputId = `sp-route-prio-${route.id}`;
                        const prioErrId = `sp-route-prio-err-${route.id}`;
                        const tierSelectId = `sp-route-tier-${route.id}`;
                        return (
                          <tr key={route.id}>
                            <td className="sp-mono">{route.id}</td>
                            <td>
                              <div>{route.provider}</div>
                              <div className="sp-mono">{route.model}</div>
                            </td>
                            <td>
                              {formatCost(route.inputCostPerM)} in / {formatCost(route.outputCostPerM)} out
                            </td>
                            <td className="sp-mono">{route.secretName ?? 'None'}</td>
                            <td>
                              <select
                                id={tierSelectId}
                                className="sp-select"
                                style={{ width: 118 }}
                                aria-label={`Tier for ${route.id}`}
                                value={edit.tier}
                                disabled={saving}
                                onChange={(e) => {
                                  if (isModelTier(e.target.value)) {
                                    updateRouteEdit(route.id, { tier: e.target.value });
                                  }
                                }}
                              >
                                {TIER_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td>
                              <input
                                id={prioInputId}
                                type="text"
                                inputMode="numeric"
                                className="sp-input sp-input--num"
                                style={{ width: 76 }}
                                aria-label={`Priority for ${route.id}`}
                                value={edit.priority}
                                disabled={saving}
                                aria-invalid={Boolean(prioErr)}
                                aria-describedby={prioErr ? prioErrId : undefined}
                                onChange={(e) => updateRouteEdit(route.id, { priority: e.target.value })}
                              />
                              {prioErr && (
                                <p
                                  id={prioErrId}
                                  className="sp-field-error"
                                  style={{ textAlign: 'left', maxWidth: 'none' }}
                                  role="alert"
                                >
                                  {prioErr}
                                </p>
                              )}
                            </td>
                            <td>
                              <button
                                type="button"
                                role="switch"
                                className="sp-switch"
                                aria-checked={edit.enabled}
                                aria-label={`Enable route ${route.id}`}
                                disabled={saving}
                                onClick={() => updateRouteEdit(route.id, { enabled: !edit.enabled })}
                              />
                            </td>
                            <td>
                              <button
                                ref={(el) => {
                                  deleteTriggerRefs.current[route.id] = el;
                                }}
                                type="button"
                                className="sp-btn sp-btn--danger"
                                disabled={saving || routes.length <= 1}
                                onClick={() => setConfirmDeleteId(route.id)}
                              >
                                Delete
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {confirmTargetRoute && (
                  <div className="sp-confirm" role="region" aria-label={`Confirm deleting route ${confirmTargetRoute.id}`}>
                    <span>Remove route {confirmTargetRoute.id} from the router draft</span>
                    <div className="sp-confirm-actions">
                      <button
                        ref={confirmCancelRef}
                        type="button"
                        className="sp-btn"
                        disabled={saving}
                        onClick={() => closeConfirm(true)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="sp-btn sp-btn--danger"
                        disabled={saving}
                        onClick={() => handleConfirmDeleteRoute(confirmTargetRoute.id)}
                      >
                        Remove route
                      </button>
                    </div>
                  </div>
                )}

                <form className="sp-form-grid" onSubmit={handleAddRoute} noValidate>
                  <div className="sp-field">
                    <label htmlFor="sp-new-route-id">New route ID</label>
                    <input
                      id="sp-new-route-id"
                      type="text"
                      className="sp-input sp-mono"
                      placeholder="custom-fast-route"
                      value={newRoute.id}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.id)}
                      aria-describedby={addErrors.id ? 'sp-new-route-id-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, id: e.target.value }))}
                    />
                    {addErrors.id && (
                      <p id="sp-new-route-id-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.id}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-provider">Provider</label>
                    <input
                      id="sp-new-route-provider"
                      type="text"
                      className="sp-input"
                      placeholder="anthropic"
                      value={newRoute.provider}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.provider)}
                      aria-describedby={addErrors.provider ? 'sp-new-route-provider-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, provider: e.target.value }))}
                    />
                    {addErrors.provider && (
                      <p id="sp-new-route-provider-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.provider}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-model">Model</label>
                    <input
                      id="sp-new-route-model"
                      type="text"
                      className="sp-input sp-mono"
                      placeholder="claude-sonnet-4"
                      value={newRoute.model}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.model)}
                      aria-describedby={addErrors.model ? 'sp-new-route-model-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, model: e.target.value }))}
                    />
                    {addErrors.model && (
                      <p id="sp-new-route-model-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.model}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-tier">Tier</label>
                    <select
                      id="sp-new-route-tier"
                      className="sp-select"
                      value={newRoute.tier}
                      disabled={saving}
                      onChange={(e) => {
                        const nextTier = e.target.value;
                        if (isModelTier(nextTier)) {
                          setNewRoute((prev) => ({ ...prev, tier: nextTier }));
                        }
                      }}
                    >
                      {TIER_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-in-cost">Input cost (USD / 1M)</label>
                    <input
                      id="sp-new-route-in-cost"
                      type="text"
                      inputMode="decimal"
                      className="sp-input"
                      value={newRoute.inputCostPerM}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.inputCostPerM)}
                      aria-describedby={addErrors.inputCostPerM ? 'sp-new-route-in-cost-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, inputCostPerM: e.target.value }))}
                    />
                    {addErrors.inputCostPerM && (
                      <p id="sp-new-route-in-cost-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.inputCostPerM}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-out-cost">Output cost (USD / 1M)</label>
                    <input
                      id="sp-new-route-out-cost"
                      type="text"
                      inputMode="decimal"
                      className="sp-input"
                      value={newRoute.outputCostPerM}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.outputCostPerM)}
                      aria-describedby={addErrors.outputCostPerM ? 'sp-new-route-out-cost-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, outputCostPerM: e.target.value }))}
                    />
                    {addErrors.outputCostPerM && (
                      <p id="sp-new-route-out-cost-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.outputCostPerM}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-priority">Priority</label>
                    <input
                      id="sp-new-route-priority"
                      type="text"
                      inputMode="numeric"
                      className="sp-input"
                      value={newRoute.priority}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.priority)}
                      aria-describedby={addErrors.priority ? 'sp-new-route-priority-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, priority: e.target.value }))}
                    />
                    {addErrors.priority && (
                      <p id="sp-new-route-priority-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.priority}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-context">Max context tokens</label>
                    <input
                      id="sp-new-route-context"
                      type="text"
                      inputMode="numeric"
                      className="sp-input"
                      value={newRoute.maxContextTokens}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.maxContextTokens)}
                      aria-describedby={addErrors.maxContextTokens ? 'sp-new-route-context-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, maxContextTokens: e.target.value }))}
                    />
                    {addErrors.maxContextTokens && (
                      <p id="sp-new-route-context-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.maxContextTokens}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-new-route-secret">Vault key name (optional)</label>
                    <input
                      id="sp-new-route-secret"
                      type="text"
                      className="sp-input sp-mono"
                      placeholder="provider_api_key"
                      value={newRoute.secretName}
                      disabled={saving}
                      aria-invalid={Boolean(addErrors.secretName)}
                      aria-describedby={addErrors.secretName ? 'sp-new-route-secret-err' : undefined}
                      onChange={(e) => setNewRoute((prev) => ({ ...prev, secretName: e.target.value }))}
                    />
                    {addErrors.secretName && (
                      <p id="sp-new-route-secret-err" className="sp-field-error" style={{ textAlign: 'left', maxWidth: 'none' }} role="alert">
                        {addErrors.secretName}
                      </p>
                    )}
                  </div>

                  <div className="sp-field">
                    <label htmlFor="sp-add-route-btn">Draft action</label>
                    <button id="sp-add-route-btn" type="submit" className="sp-btn" disabled={saving}>
                      Add route
                    </button>
                  </div>
                </form>
              </>
            )}
          </>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-router-health">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-router-health">Route health telemetry</h2>
            <p>In-memory call counts, error rates, and exponential moving average latency recorded this session</p>
          </div>
          <button type="button" className="sp-btn" onClick={() => onNavigate('Governor')}>
            View Governor
          </button>
        </div>

        {!available ? (
          <div className="sp-empty-inline" role="status">
            <strong>Desktop app required</strong>
            <p>Live route health stats are collected by the Tauri desktop runtime</p>
          </div>
        ) : loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading route health stats" count={2} variant="row" />
          </div>
        ) : loadError ? (
          <div className="sp-empty-inline" role="status">
            <strong>Telemetry unavailable</strong>
            <p>Fix the router configuration error above and retry</p>
          </div>
        ) : healthNotice ? (
          <div className="sp-inline-pad">
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{healthNotice}</span>
            </div>
          </div>
        ) : healthStats.length === 0 ? (
          <div className="sp-empty-inline" role="status">
            <strong>No telemetry recorded yet</strong>
            <p>Route metrics appear here after agent tasks record outcomes in this session</p>
          </div>
        ) : (
          <div className="sp-table-wrap">
            <table className="sp-data-table">
              <thead>
                <tr>
                  <th scope="col">Route ID</th>
                  <th scope="col">Calls</th>
                  <th scope="col">Errors</th>
                  <th scope="col">Error rate</th>
                  <th scope="col">EMA latency</th>
                </tr>
              </thead>
              <tbody>
                {healthStats.map((stat) => (
                  <tr key={stat.routeId}>
                    <td className="sp-mono">{stat.routeId}</td>
                    <td>{stat.calls}</td>
                    <td>{stat.errors}</td>
                    <td>{stat.errorRatePct.toFixed(1)}%</td>
                    <td>{Math.round(stat.emaLatencyMs)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
