import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { EmptyState, LoadingSkeleton } from '../UiStates';
import { Icon } from './work-icons';
import WorkspaceBundle from './WorkspaceBundle';
import { ModelRouterPanel, BudgetsPanel } from './settings/SettingsModelsPanels';
import { TrustedReposPanel, CliRuntimePanel, SchedulesPanel } from './settings/SettingsHarnessPanels';
import { EngineSessionsMemoryPanel } from './settings/SettingsEnginePanel';
import { LocalServersPanel, IntegrationsPanel, ExtensionsSettingsPanel } from './settings/SettingsServicesPanels';
import { SecretVaultPanel, ContextCachePanel } from './settings/SettingsStoragePanels';
import { previewWorkspaceInvoke } from '../previewWorkspaces';
import { parseWorkspaceSnapshot, type WorkspaceRecord } from '../workspace';
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  applyReducedMotion,
  applyTheme,
  cloneSettings,
  diffSettingsPatch,
  filterSettingsSections,
  formatBytes,
  formatSettingsHash,
  formatUpdatedTimestamp,
  normalizeAppSettings,
  parseSettingsMeta,
  parseSettingsSectionFromHash,
  persistBrowserPreferences,
  readBrowserSettings,
  resetSettingsSection,
  validateAppSettings,
  type AppSettings,
  type NotificationSeverity,
  type ResettableSectionId,
  type SettingsMeta,
  type SettingsSectionId,
  type ThemeMode,
} from '../settingsLogic';
import {
  CAPABILITY_CATALOG,
  defaultCapabilities,
  loadCapabilities,
  saveCapabilities,
  type CapabilitiesState,
  type CapabilityGroup,
} from '../capabilities';
import {
  TOAST_CATEGORY_META,
  emitToast,
  loadToastPrefs,
  saveToastPrefs,
  type ToastPrefs,
} from '../toastLogic';
import {
  DEFAULT_SYSTEM_PROMPT,
  MAX_PROMPT_PART_CHARS,
  isAllowedPromptFile,
  loadSystemPromptConfig,
  saveSystemPromptConfig,
  type SystemPromptConfig,
} from '../systemPrompt';
import './settings-page.css';

const CORE_SETTINGS_IDS: ReadonlySet<SettingsSectionId> = new Set([
  'general',
  'capabilities',
  'models',
  'repos',
  'extensions',
  'vault',
]);

export interface SettingsProps {
  visible: boolean;
  activeWorkspaceId: string | null;
  botEnabled: boolean;
  sidebarHidden: boolean;
  onBotEnabledChange: (enabled: boolean) => void;
  onSidebarHiddenChange: (hidden: boolean) => void;
  onRunSetupWizard?: () => void;
  onNavigate: (page: string) => void;
  onBack?: () => void;
}

function CapabilitiesSheet({
  onBotEnabledChange,
}: {
  onBotEnabledChange: (enabled: boolean) => void;
}) {
  const [caps, setCaps] = useState<CapabilitiesState>(() => loadCapabilities());
  const [toastPrefs, setToastPrefs] = useState<ToastPrefs>(() => loadToastPrefs());
  const [promptCfg, setPromptCfg] = useState<SystemPromptConfig>(() => loadSystemPromptConfig());
  const [promptErr, setPromptErr] = useState('');
  const mdInputRef = useRef<HTMLInputElement>(null);
  const groups: CapabilityGroup[] = ['Workbench', 'Agent & Tools', 'Interface'];

  function updatePromptCfg(next: SystemPromptConfig) {
    setPromptCfg(next);
    saveSystemPromptConfig(next);
  }

  function handleLoadMdFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!isAllowedPromptFile(file.name)) {
      setPromptErr('Choose a .md, .markdown, or .txt file.');
      return;
    }
    const MAX_MD_FILE_BYTES = 256 * 1024;
    if (file.size > MAX_MD_FILE_BYTES) {
      setPromptErr('Prompt file must be 256 KB or smaller.');
      return;
    }
    setPromptErr('');
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result.slice(0, MAX_PROMPT_PART_CHARS) : '';
      updatePromptCfg({
        ...promptCfg,
        mdEnabled: true,
        mdFilename: file.name,
        mdPrompt: text,
      });
    };
    reader.onerror = () => setPromptErr('Could not read the selected file.');
    reader.readAsText(file);
  }

  function update(next: CapabilitiesState) {
    setCaps(next);
    saveCapabilities(next);
  }

  function updateToast(next: ToastPrefs) {
    setToastPrefs(next);
    saveToastPrefs(next);
  }

  return (
    <div className="sp-stack">
      <section className="sp-sheet" aria-label="Tool access mode">
        <div className="sp-sheet-head">
          <div>
            <h2>Tool access</h2>
            <p>Every turn mounts all enabled built-in, skill, browser, web, and MCP tools.</p>
          </div>
          <button
            type="button"
            className="sp-btn"
            onClick={() => {
              const reset = defaultCapabilities();
              update(reset);
              onBotEnabledChange(reset.floatingAssistant);
            }}
          >
            Reset defaults
          </button>
        </div>
        <ul className="sp-rows">
          <li className="sp-row">
            <div className="sp-row-label">
              <span className="sp-row-title">Loading policy</span>
              <p className="sp-row-desc">Toggle individual capabilities below to enable or disable specific tool groups</p>
            </div>
            <div className="sp-row-control">
              <span className="sp-provenance">Always full</span>
            </div>
          </li>
        </ul>
      </section>

      {groups.map((groupName) => (
        <section key={groupName} className="sp-sheet" aria-label={`${groupName} capabilities`}>
          <div className="sp-sheet-head">
            <div>
              <h2>{groupName}</h2>
              <p>Enable or disable individual {groupName.toLowerCase()} features immediately</p>
            </div>
          </div>
          <ul className="sp-rows">
            {CAPABILITY_CATALOG.filter((item) => item.group === groupName).map((item) => (
              <li key={item.id} className="sp-row">
                <div className="sp-row-label">
                  <label className="sp-row-title" htmlFor={`sp-cap-${item.id}`}>{item.label}</label>
                  <p className="sp-row-desc">{item.description}</p>
                </div>
                <div className="sp-row-control">
                  <SwitchControl
                    id={`sp-cap-${item.id}`}
                    checked={Boolean(caps[item.id])}
                    label={item.label}
                    onChange={(enabled) => {
                      const next = { ...caps, [item.id]: enabled };
                      update(next);
                      if (item.id === 'floatingAssistant') onBotEnabledChange(enabled);
                    }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section className="sp-sheet" aria-label="Notifications and toasts">
        <div className="sp-sheet-head">
          <div>
            <h2>Notifications &amp; toasts</h2>
            <p>Choose which events show toast alerts in KOVA-WORK</p>
          </div>
          <button
            type="button"
            className="sp-btn"
            onClick={() => emitToast({
              category: 'product_updates',
              title: 'Kits, Capabilities & Toasts ready',
              body: 'Sample notification — adjust any category below.',
            })}
          >
            Preview toast
          </button>
        </div>
        <ul className="sp-rows">
          {TOAST_CATEGORY_META.map((cat) => (
            <li key={cat.id} className="sp-row">
              <div className="sp-row-label">
                <label className="sp-row-title" htmlFor={`sp-toast-${cat.id}`}>{cat.label}</label>
                <p className="sp-row-desc">{cat.description}</p>
              </div>
              <div className="sp-row-control">
                <SwitchControl
                  id={`sp-toast-${cat.id}`}
                  checked={toastPrefs[cat.id]}
                  label={cat.label}
                  onChange={(enabled) => updateToast({ ...toastPrefs, [cat.id]: enabled })}
                />
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="sp-sheet" aria-label="System prompt">
        <div className="sp-sheet-head">
          <div>
            <h2>System prompt</h2>
            <p>Customize base instructions sent on every engine run. Turn off to use KOVA&apos;s calm default.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="sp-btn"
              onClick={() => updatePromptCfg({ ...promptCfg, customPrompt: DEFAULT_SYSTEM_PROMPT })}
            >
              Reset default
            </button>
            <SwitchControl
              id="sp-custom-sys-enabled"
              checked={promptCfg.customEnabled}
              label="Use custom system prompt"
              onChange={(enabled) => updatePromptCfg({ ...promptCfg, customEnabled: enabled })}
            />
          </div>
        </div>
        <div style={{ padding: '12px 16px', display: 'grid', gap: 8 }}>
          <textarea
            aria-label="Custom system prompt"
            value={promptCfg.customPrompt}
            maxLength={MAX_PROMPT_PART_CHARS}
            rows={5}
            spellCheck={false}
            onChange={(e) => updatePromptCfg({ ...promptCfg, customPrompt: e.target.value })}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--sp-hairline, var(--line))',
              background: 'var(--sp-recessed-bg, var(--surface))',
              color: 'var(--sp-ink, var(--text))',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />
          <span style={{ fontSize: 11, color: 'var(--sp-ink-muted, var(--muted))' }}>
            {promptCfg.customEnabled ? 'Active override' : 'Disabled (using default)'} · {promptCfg.customPrompt.length} / {MAX_PROMPT_PART_CHARS} chars
          </span>
        </div>
      </section>

      <section className="sp-sheet" aria-label="Markdown file prompt">
        <div className="sp-sheet-head">
          <div>
            <h2>.md file prompt</h2>
            <p>Attach a Markdown instructions file (for example AGENTS.md, CLAUDE.md, or notes.md) appended to every run.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              ref={mdInputRef}
              type="file"
              accept=".md,.markdown,.txt"
              hidden
              onChange={handleLoadMdFile}
            />
            <button type="button" className="sp-btn" onClick={() => mdInputRef.current?.click()}>
              Load .md file…
            </button>
            {promptCfg.mdPrompt && (
              <button
                type="button"
                className="sp-btn"
                onClick={() => updatePromptCfg({ ...promptCfg, mdFilename: '', mdPrompt: '' })}
              >
                Clear
              </button>
            )}
            <SwitchControl
              id="sp-md-prompt-enabled"
              checked={promptCfg.mdEnabled}
              label="Include .md file prompt"
              onChange={(enabled) => updatePromptCfg({ ...promptCfg, mdEnabled: enabled })}
            />
          </div>
        </div>
        <div style={{ padding: '12px 16px', display: 'grid', gap: 8 }}>
          {promptErr && (
            <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--danger)' }}>{promptErr}</p>
          )}
          <textarea
            aria-label="Markdown file prompt"
            placeholder="Load a .md file above or paste Markdown instructions here…"
            value={promptCfg.mdPrompt}
            maxLength={MAX_PROMPT_PART_CHARS}
            rows={6}
            spellCheck={false}
            onChange={(e) => updatePromptCfg({ ...promptCfg, mdPrompt: e.target.value })}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--sp-hairline, var(--line))',
              background: 'var(--sp-recessed-bg, var(--surface))',
              color: 'var(--sp-ink, var(--text))',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />
          <span style={{ fontSize: 11, color: 'var(--sp-ink-muted, var(--muted))' }}>
            {promptCfg.mdFilename ? `${promptCfg.mdFilename} · ` : ''}{promptCfg.mdPrompt.length} / {MAX_PROMPT_PART_CHARS} chars
          </span>
        </div>
      </section>
    </div>
  );
}

interface AuditStatsSummary {
  totalEvents: number;
  earliestMs: number | null;
  latestMs: number | null;
  byCategory: Record<string, number>;
}

function parseAuditStatsSummary(raw: unknown): AuditStatsSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.totalEvents !== 'number' || !Number.isFinite(obj.totalEvents)) return null;
  const byCategory: Record<string, number> = {};
  if (obj.byCategory && typeof obj.byCategory === 'object' && !Array.isArray(obj.byCategory)) {
    for (const [key, val] of Object.entries(obj.byCategory as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val)) byCategory[key] = val;
    }
  }
  return {
    totalEvents: obj.totalEvents,
    earliestMs: typeof obj.earliestMs === 'number' && Number.isFinite(obj.earliestMs) ? obj.earliestMs : null,
    latestMs: typeof obj.latestMs === 'number' && Number.isFinite(obj.latestMs) ? obj.latestMs : null,
    byCategory,
  };
}

function SwitchControl({
  id,
  checked,
  label,
  disabled,
  onChange,
}: {
  id: string;
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      className="sp-switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

function SegmentedControl<T extends string>({
  groupLabel,
  options,
  value,
  disabled,
  onChange,
}: {
  groupLabel: string;
  options: { value: T; label: string }[];
  value: T;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div className="sp-segmented" role="group" aria-label={groupLabel}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className="sp-seg-btn"
          aria-pressed={value === opt.value}
          disabled={disabled}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export default function Settings({
  visible,
  activeWorkspaceId,
  botEnabled,
  sidebarHidden,
  onBotEnabledChange,
  onSidebarHiddenChange,
  onRunSetupWizard,
  onNavigate,
  onBack,
}: SettingsProps) {
  const available = isTauri();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    () => parseSettingsSectionFromHash(window.location.hash) ?? 'general',
  );
  const [showAdvanced, setShowAdvanced] = useState<boolean>(() => {
    const initial = parseSettingsSectionFromHash(window.location.hash);
    return Boolean(initial && !CORE_SETTINGS_IDS.has(initial));
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');

  const [saved, setSaved] = useState<AppSettings>(() => readBrowserSettings());
  const [draft, setDraft] = useState<AppSettings>(() => readBrowserSettings());

  const [meta, setMeta] = useState<SettingsMeta | null>(null);
  const [auditStats, setAuditStats] = useState<AuditStatsSummary | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [workspaceError, setWorkspaceError] = useState('');
  const [confirmReset, setConfirmReset] = useState<ResettableSectionId | 'all' | null>(null);
  const [maxTurnsInput, setMaxTurnsInput] = useState(() => String(saved.harness.maxTurns));
  const [maxMinutesInput, setMaxMinutesInput] = useState(() => String(saved.harness.maxMinutes));
  const [maxCostInput, setMaxCostInput] = useState(() => String(saved.harness.maxCostUsd));

  const initialBotRef = useRef(botEnabled);
  const initialSidebarRef = useRef(sidebarHidden);
  const loadSeqRef = useRef(0);
  const metaSeqRef = useRef(0);
  const resetTriggerRefs = useRef<Partial<Record<ResettableSectionId | 'all', HTMLButtonElement | null>>>({});
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const navBtnRefs = useRef<Partial<Record<SettingsSectionId, HTMLButtonElement | null>>>({});

  const syncNumericInputs = useCallback((next: AppSettings) => {
    setMaxTurnsInput(String(next.harness.maxTurns));
    setMaxMinutesInput(String(next.harness.maxMinutes));
    setMaxCostInput(String(next.harness.maxCostUsd));
  }, []);

  const refreshMeta = useCallback(() => {
    if (!available) return;
    const seq = ++metaSeqRef.current;
    invoke<unknown>('settings_meta')
      .then((raw) => {
        if (seq === metaSeqRef.current) setMeta(parseSettingsMeta(raw));
      })
      .catch(() => {});
  }, [available]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError('');
    setWorkspaceError('');
    try {
      if (available) {
        const [rawSettings, rawMeta, rawWs, rawAudit] = await Promise.allSettled([
          invoke<unknown>('settings_get'),
          invoke<unknown>('settings_meta'),
          invoke<unknown>('workspace_list'),
          invoke<unknown>('audit_stats'),
        ]);
        if (seq !== loadSeqRef.current) return;

        if (rawSettings.status === 'fulfilled') {
          const normalized = normalizeAppSettings(rawSettings.value);
          setSaved(normalized);
          setDraft(cloneSettings(normalized));
          syncNumericInputs(normalized);
          applyTheme(normalized.theme);
          applyReducedMotion(normalized.reducedMotion);
          persistBrowserPreferences(normalized);
        } else {
          setLoadError(String(rawSettings.reason));
        }

        if (rawMeta.status === 'fulfilled') {
          setMeta(parseSettingsMeta(rawMeta.value));
        }

        if (rawAudit.status === 'fulfilled') {
          setAuditStats(parseAuditStatsSummary(rawAudit.value));
        }

        if (rawWs.status === 'fulfilled') {
          try {
            setWorkspaces(parseWorkspaceSnapshot(rawWs.value).snapshot.workspaces);
          } catch (reason) {
            setWorkspaceError(String(reason));
          }
        } else {
          setWorkspaceError(String(rawWs.reason));
        }
      } else {
        const local = readBrowserSettings();
        local.showFloatingAgent = initialBotRef.current;
        local.sidebarDefaultHidden = initialSidebarRef.current;
        setSaved(local);
        setDraft(cloneSettings(local));
        syncNumericInputs(local);
        applyTheme(local.theme);
        applyReducedMotion(local.reducedMotion);

        try {
          const snap = await previewWorkspaceInvoke('workspace_list');
          if (seq !== loadSeqRef.current) return;
          setWorkspaces(parseWorkspaceSnapshot(snap).snapshot.workspaces);
        } catch (reason) {
          if (seq !== loadSeqRef.current) return;
          setWorkspaceError(String(reason));
        }
        setMeta(null);
        setAuditStats(null);
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [available, syncNumericInputs]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!visible) return;
    const fromHash = parseSettingsSectionFromHash(window.location.hash);
    if (fromHash) setActiveSection(fromHash);
  }, [visible]);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseSettingsSectionFromHash(window.location.hash);
      if (parsed) setActiveSection(parsed);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const btn = navBtnRefs.current[activeSection];
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeSection]);

  useEffect(() => {
    if (!confirmReset) return;
    confirmCancelRef.current?.focus();
    const target = confirmReset;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setConfirmReset(null);
        resetTriggerRefs.current[target]?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmReset]);

  function selectSection(section: SettingsSectionId) {
    setActiveSection(section);
    if (!CORE_SETTINGS_IDS.has(section)) setShowAdvanced(true);
    setConfirmReset(null);
    setNotice('');
    setSaveError('');
    const nextHash = formatSettingsHash(section);
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  }

  function updateDraft(updater: (prev: AppSettings) => AppSettings) {
    setNotice('');
    setSaveError('');
    setDraft((prev) => updater(prev));
  }

  const errors = useMemo(() => validateAppSettings(draft), [draft]);
  const hasValidationError = Object.keys(errors).length > 0;
  const { patch, count: dirtyCount } = useMemo(() => diffSettingsPatch(saved, draft), [saved, draft]);
  const isDirty = dirtyCount > 0;

  const filteredSections = useMemo(() => filterSettingsSections(searchQuery), [searchQuery]);
  const activeMeta = SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? SETTINGS_SECTIONS[0];
  const activeGroupLabel = SETTINGS_GROUPS.find((g) => g.id === activeMeta.group)?.label ?? 'App';

  function applyLiveShellEffects(next: AppSettings) {
    applyTheme(next.theme);
    applyReducedMotion(next.reducedMotion);
    onBotEnabledChange(next.showFloatingAgent);
    onSidebarHiddenChange(next.sidebarDefaultHidden);
  }

  async function handleSave() {
    if (saving || !isDirty || hasValidationError || Boolean(loadError)) return;
    setSaving(true);
    setSaveError('');
    setNotice('');
    try {
      let persisted: AppSettings;
      if (available) {
        const res = await invoke<unknown>('settings_update', { patch });
        persisted = normalizeAppSettings(res);
      } else {
        persisted = cloneSettings({
          ...draft,
          defaultRelaySender: draft.defaultRelaySender.trim(),
          defaultWorkspaceId: draft.defaultWorkspaceId?.trim() || null,
        });
      }
      persistBrowserPreferences(persisted);
      applyLiveShellEffects(persisted);
      setSaved(persisted);
      setDraft(cloneSettings(persisted));
      syncNumericInputs(persisted);
      setNotice(available ? 'Settings saved to config.json' : 'Settings saved to browser storage');
      refreshMeta();
    } catch (reason) {
      setSaveError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function handleDiscard() {
    setDraft(cloneSettings(saved));
    syncNumericInputs(saved);
    applyLiveShellEffects(saved);
    setSaveError('');
    setNotice('Unsaved changes discarded');
  }

  async function handleConfirmedReset(target: ResettableSectionId | 'all') {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    setNotice('');
    try {
      let next: AppSettings;
      if (available) {
        const args = target === 'all' ? {} : { section: target };
        const res = await invoke<unknown>('settings_reset', args);
        next = normalizeAppSettings(res);
      } else {
        next = resetSettingsSection(saved, target);
      }
      persistBrowserPreferences(next);
      applyLiveShellEffects(next);
      setSaved(next);
      setDraft(cloneSettings(next));
      syncNumericInputs(next);
      setConfirmReset(null);
      setNotice(target === 'all' ? 'All settings restored to defaults' : 'Section restored to defaults');
      refreshMeta();
    } catch (reason) {
      setSaveError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function renderConfirmStrip(target: ResettableSectionId | 'all', label: string) {
    if (confirmReset !== target) return null;
    return (
      <div className="sp-confirm" role="region" aria-label={`Confirm reset for ${label}`}>
        <span>Reset {label} back to default values? Unrelated keys in config.json stay untouched</span>
        <div className="sp-confirm-actions">
          <button
            ref={confirmCancelRef}
            type="button"
            className="sp-btn"
            disabled={saving}
            onClick={() => {
              setConfirmReset(null);
              resetTriggerRefs.current[target]?.focus();
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="sp-btn sp-btn--danger"
            disabled={saving}
            onClick={() => void handleConfirmedReset(target)}
          >
            {saving ? 'Resetting' : 'Confirm reset'}
          </button>
        </div>
      </div>
    );
  }

  function renderSectionHeader(resetTarget?: ResettableSectionId, resetLabel?: string) {
    if (!resetTarget || !resetLabel) return null;
    return (
      <div className="sp-sheet-head">
        <div>
          <h2 id={`sp-heading-${activeSection}`}>{resetLabel}</h2>
        </div>
        <button
          ref={(el) => {
            resetTriggerRefs.current[resetTarget] = el;
          }}
          type="button"
          className="sp-btn sp-btn--quiet"
          disabled={saving}
          onClick={() => setConfirmReset(resetTarget)}
        >
          Reset defaults
        </button>
      </div>
    );
  }

  function renderResetAction(target: ResettableSectionId) {
    return (
      <button
        ref={(el) => {
          resetTriggerRefs.current[target] = el;
        }}
        type="button"
        className="sp-btn sp-btn--quiet"
        disabled={saving}
        onClick={() => setConfirmReset(target)}
      >
        Reset defaults
      </button>
    );
  }

  const provenanceLabel = available ? 'config.json' : 'localStorage';
  const showSaveBar = visible && isDirty && !loading;
  const headerResetTarget: ResettableSectionId | null =
    activeSection === 'general' || activeSection === 'appearance' || activeSection === 'workspaces' || activeSection === 'harness'
      ? activeSection
      : null;

  return (
    <div className="sp-shell" data-bot-visible={botEnabled}>
      <nav className="sp-sidebar" aria-label="Settings sections">
        <div className="sp-sidebar-top">
          {onBack && (
            <button type="button" className="sp-back-btn" onClick={onBack}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18 9 12l6-6" />
              </svg>
              <span>Back to app</span>
            </button>
          )}
          <div className="sp-sidebar-title">
            <strong>Settings</strong>
          </div>
          <div className="sp-search-wrap">
            <span className="sp-search-icon" aria-hidden="true">
              <Icon name="search" size={14} strokeWidth={1.7} />
            </span>
            <input
              type="search"
              className="sp-search-input"
              value={searchQuery}
              placeholder="Search settings"
              aria-label="Search settings sections"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
        </div>

        <div className="sp-nav-groups">
          {(() => {
            const isSearching = searchQuery.trim().length > 0;
            const coreItems = filteredSections.filter((s) => CORE_SETTINGS_IDS.has(s.id));
            const advItems = filteredSections.filter((s) => !CORE_SETTINGS_IDS.has(s.id));
            const advOpen = isSearching || showAdvanced || !CORE_SETTINGS_IDS.has(activeSection);
            return (
              <>
                {coreItems.length > 0 && (
                  <div className="sp-nav-group" role="group" aria-label="Settings">
                    {coreItems.map((item) => (
                      <button
                        key={item.id}
                        ref={(el) => {
                          navBtnRefs.current[item.id] = el;
                        }}
                        type="button"
                        className="sp-nav-btn"
                        aria-current={activeSection === item.id ? 'page' : undefined}
                        onClick={() => selectSection(item.id)}
                      >
                        <Icon name={item.icon} size={14} strokeWidth={1.6} />
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                )}
                {advItems.length > 0 && (
                  <div className="sp-nav-group sp-adv-group" role="group" aria-label="Advanced settings">
                    {!isSearching && (
                      <button
                        type="button"
                        className="sp-adv-toggle"
                        aria-expanded={advOpen}
                        onClick={() => setShowAdvanced((v) => !v)}
                      >
                        <span>Advanced</span>
                        <span className="sp-adv-count">{advItems.length}</span>
                        <svg
                          className="sp-adv-chev"
                          data-open={advOpen ? 'true' : undefined}
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m6 9 6 6 6-6" />
                        </svg>
                      </button>
                    )}
                    {advOpen && advItems.map((item) => (
                      <button
                        key={item.id}
                        ref={(el) => {
                          navBtnRefs.current[item.id] = el;
                        }}
                        type="button"
                        className="sp-nav-btn"
                        aria-current={activeSection === item.id ? 'page' : undefined}
                        onClick={() => selectSection(item.id)}
                      >
                        <Icon name={item.icon} size={14} strokeWidth={1.6} />
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            );
          })()}
          {filteredSections.length === 0 && (
            <p className="sp-nav-empty" role="status">No matching sections</p>
          )}
        </div>
      </nav>

      <main className="sp-canvas" aria-labelledby="sp-page-title">
        <div className="sp-canvas-inner">
          <header className="sp-header">
            <div className="sp-header-copy">
              <nav className="sp-crumb" aria-label="Settings breadcrumb">
                <span>Settings</span>
                <span className="sp-crumb-sep" aria-hidden="true">/</span>
                <span>{activeGroupLabel}</span>
                <span className="sp-crumb-sep" aria-hidden="true">/</span>
                <span aria-current="location">{activeMeta.label}</span>
              </nav>
              <h1 id="sp-page-title">{activeMeta.label}</h1>
              <p>{activeMeta.description}</p>
            </div>
            <div className="sp-header-actions">
              {headerResetTarget && renderResetAction(headerResetTarget)}
              <span className="sp-runtime-tag">
                {available ? 'Desktop runtime' : 'Browser preview'}
              </span>
            </div>
          </header>

          {!available && (
            <div className="sp-banner" role="status">
              <span>Browser preview saves App and Safety limits in localStorage. Open the Tauri desktop app for config.json, model router, budgets, repos, CLIs, schedules, local servers, Vault, and cache controls.</span>
            </div>
          )}

          {loadError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{loadError}</span>
              <button type="button" className="sp-btn" onClick={() => void loadAll()}>
                Retry
              </button>
            </div>
          )}

          {saveError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{saveError}</span>
            </div>
          )}

          {notice && !saveError && (
            <div className="sp-banner sp-banner--success" role="status">
              <span>{notice}</span>
            </div>
          )}

          <div className="sp-main">
          {loading && ['general', 'appearance', 'workspaces', 'notifications', 'harness', 'about'].includes(activeSection) ? (
            <section className="sp-sheet sp-inline-pad" aria-label="Loading settings">
              <LoadingSkeleton label="Loading settings" count={4} variant="row" />
            </section>
          ) : (
            <>
              {(activeSection === 'general' || activeSection === 'appearance') && (
                <section className="sp-sheet" aria-label="General and appearance settings">
                  <div className="sp-theme-cards" role="radiogroup" aria-label="Theme preset">
                    {([
                      ['system', 'System', 'Matches OS theme'],
                      ['light', 'Light', 'Warm paper canvas'],
                      ['dark', 'Dark', 'Deep matte charcoal'],
                    ] as Array<[ThemeMode, string, string]>).map(([modeId, label, desc]) => (
                      <button
                        key={modeId}
                        type="button"
                        role="radio"
                        aria-checked={draft.theme === modeId}
                        className="sp-theme-card"
                        data-preview={modeId}
                        disabled={saving}
                        onClick={() => {
                          applyTheme(modeId);
                          updateDraft((prev) => ({ ...prev, theme: modeId }));
                        }}
                      >
                        <span className="sp-theme-swatch" aria-hidden="true">
                          <span className="sp-theme-swatch-side" />
                          <span className="sp-theme-swatch-main" />
                        </span>
                        <span className="sp-theme-card-label">{label}</span>
                        <span className="sp-theme-card-desc">{desc}</span>
                      </button>
                    ))}
                  </div>
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-reduced-motion">Reduce motion</label>
                        <p className="sp-row-desc">Disable interface transitions and micro-animations inside KOVA</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-reduced-motion"
                          checked={draft.reducedMotion}
                          label="Reduce motion"
                          disabled={saving}
                          onChange={(next) => {
                            applyReducedMotion(next);
                            updateDraft((prev) => ({ ...prev, reducedMotion: next }));
                          }}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-sidebar-default">Collapse sidebar by default</label>
                        <p className="sp-row-desc">Keep only the workspace icon rail visible when launching the app</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-sidebar-default"
                          checked={draft.sidebarDefaultHidden}
                          label="Collapse sidebar by default"
                          disabled={saving}
                          onChange={(next) => {
                            onSidebarHiddenChange(next);
                            updateDraft((prev) => ({ ...prev, sidebarDefaultHidden: next }));
                          }}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-relay-sender">Default relay sender name</label>
                        <p className="sp-row-desc">Pre-filled author name when composing messages in Shared Office Relay chat</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <input
                          id="sp-relay-sender"
                          className="sp-input"
                          type="text"
                          value={draft.defaultRelaySender}
                          maxLength={64}
                          placeholder="Your name"
                          disabled={saving}
                          aria-invalid={Boolean(errors.defaultRelaySender)}
                          aria-describedby={errors.defaultRelaySender ? 'sp-err-sender' : undefined}
                          onChange={(event) => updateDraft((prev) => ({ ...prev, defaultRelaySender: event.target.value }))}
                        />
                        {errors.defaultRelaySender && (
                          <p id="sp-err-sender" className="sp-field-error" role="alert">{errors.defaultRelaySender}</p>
                        )}
                      </div>
                    </li>

                    {onRunSetupWizard && (
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <span className="sp-row-title">Setup wizard</span>
                          <p className="sp-row-desc">Re-open first-run onboarding to review provider keys and defaults</p>
                        </div>
                        <div className="sp-row-control">
                          <button type="button" className="sp-btn" onClick={onRunSetupWizard}>
                            Run setup wizard
                          </button>
                        </div>
                      </li>
                    )}
                  </ul>
                  {renderConfirmStrip(activeSection === 'appearance' ? 'appearance' : 'general', activeSection === 'appearance' ? 'Appearance' : 'General')}
                </section>
              )}

              {activeSection === 'capabilities' && (
                <CapabilitiesSheet onBotEnabledChange={onBotEnabledChange} />
              )}

              {activeSection === 'workspaces' && (
                <section className="sp-sheet" aria-label="Workspace settings">
                  {workspaceError && (
                    <div className="sp-inline-pad">
                      <div className="sp-banner sp-banner--error" role="alert">
                        <span>{workspaceError}</span>
                        <button type="button" className="sp-btn" onClick={() => void loadAll()}>Retry</button>
                      </div>
                    </div>
                  )}
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Active workspace</span>
                        <p className="sp-row-desc">Use the workspace shortcuts on the left rail to switch or create workspaces</p>
                      </div>
                      <div className="sp-row-control">
                        <span className="sp-mono">
                          {workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? activeWorkspaceId ?? 'None selected'}
                        </span>
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-default-ws">Default workspace on startup</label>
                        <p className="sp-row-desc">Preferred workspace ID saved for desktop startup initialization</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-default-ws"
                          className="sp-select"
                          value={draft.defaultWorkspaceId ?? ''}
                          disabled={saving}
                          aria-invalid={Boolean(errors.defaultWorkspaceId)}
                          aria-describedby={errors.defaultWorkspaceId ? 'sp-err-ws' : undefined}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            defaultWorkspaceId: event.target.value || null,
                          }))}
                        >
                          <option value="">Last active workspace</option>
                          {workspaces.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.name} ({ws.kind})
                            </option>
                          ))}
                          {draft.defaultWorkspaceId && !workspaces.some((ws) => ws.id === draft.defaultWorkspaceId) && (
                            <option value={draft.defaultWorkspaceId}>
                              {draft.defaultWorkspaceId} (unavailable)
                            </option>
                          )}
                        </select>
                        {errors.defaultWorkspaceId && (
                          <p id="sp-err-ws" className="sp-field-error" role="alert">{errors.defaultWorkspaceId}</p>
                        )}
                      </div>
                    </li>
                  </ul>
                  {workspaces.length === 0 && !workspaceError && (
                    <div className="sp-inline-pad">
                      <EmptyState
                        title="No workspaces available"
                        description="Create a workspace from the plus button on the left navigation rail"
                      />
                    </div>
                  )}
                  {renderConfirmStrip('workspaces', 'Workspaces')}
                </section>
              )}

              {activeSection === 'notifications' && (
                <>
                  <section className="sp-sheet" aria-labelledby="sp-heading-notifications">
                    {renderSectionHeader('notifications', 'Notifications')}
                    <ul className="sp-rows">
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-notif-enabled">In-app notifications</label>
                          <p className="sp-row-desc">Surface task failures, approvals, and budget warnings in Activity center</p>
                          <span className="sp-provenance">{provenanceLabel}</span>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-notif-enabled"
                            checked={draft.notifications.enabled}
                            label="In-app notifications"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, enabled: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-notif-sound">Alert sound</label>
                          <p className="sp-row-desc">Play a brief tone for notifications that meet your minimum severity</p>
                          <span className="sp-provenance">{provenanceLabel}</span>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-notif-sound"
                            checked={draft.notifications.sound}
                            label="Alert sound"
                            disabled={saving || !draft.notifications.enabled}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, sound: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <span className="sp-row-title">Minimum severity</span>
                          <p className="sp-row-desc">Filter lower-priority events from interrupting your current task</p>
                          <span className="sp-provenance">{provenanceLabel}</span>
                        </div>
                        <div className="sp-row-control">
                          <SegmentedControl<NotificationSeverity>
                            groupLabel="Minimum notification severity"
                            value={draft.notifications.minSeverity}
                            disabled={saving || !draft.notifications.enabled}
                            options={[
                              { value: 'info', label: 'Info' },
                              { value: 'warn', label: 'Warn' },
                              { value: 'critical', label: 'Critical' },
                            ]}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, minSeverity: next },
                            }))}
                          />
                        </div>
                      </li>
                    </ul>
                    {renderConfirmStrip('notifications', 'Notifications')}
                  </section>

                  <section className="sp-sheet" aria-labelledby="sp-heading-privacy">
                    <div className="sp-sheet-head">
                      <div>
                        <h2 id="sp-heading-privacy">Privacy</h2>
                        <p>Control how diagnostics and usage logs handle local machine paths</p>
                      </div>
                      <button
                        ref={(el) => {
                          resetTriggerRefs.current.privacy = el;
                        }}
                        type="button"
                        className="sp-btn sp-btn--quiet"
                        disabled={saving}
                        onClick={() => setConfirmReset('privacy')}
                      >
                        Reset section
                      </button>
                    </div>
                    <ul className="sp-rows">
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-redact-paths">Redact host file paths</label>
                          <p className="sp-row-desc">Mask absolute home directories in copied diagnostics and context summaries</p>
                          <span className="sp-provenance">{provenanceLabel}</span>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-redact-paths"
                            checked={draft.privacy.redactHostPaths}
                            label="Redact host file paths"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              privacy: { ...prev.privacy, redactHostPaths: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-metadata-only">Store usage metadata only</label>
                          <p className="sp-row-desc">Record token counts and estimated costs without copying prompt bodies</p>
                          <span className="sp-provenance">{provenanceLabel}</span>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-metadata-only"
                            checked={draft.privacy.storeUsageMetadataOnly}
                            label="Store usage metadata only"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              privacy: { ...prev.privacy, storeUsageMetadataOnly: next },
                            }))}
                          />
                        </div>
                      </li>
                    </ul>
                    {renderConfirmStrip('privacy', 'Privacy')}
                  </section>
                </>
              )}

              {activeSection === 'models' && <ModelRouterPanel onNavigate={onNavigate} />}
              {activeSection === 'budgets' && <BudgetsPanel onNavigate={onNavigate} />}

              {activeSection === 'harness' && (
                <>
                <section className="sp-sheet" aria-label="Safety limits">
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-max-turns">Max turns per run</label>
                        <p className="sp-row-desc">Stops runaway agent loops after this many turns (1 to 200)</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-max-turns"
                            className="sp-input sp-input--num"
                            type="number"
                            min={1}
                            max={200}
                            step={1}
                            value={maxTurnsInput}
                            disabled={saving}
                            aria-invalid={Boolean(errors['harness.maxTurns'])}
                            aria-describedby={errors['harness.maxTurns'] ? 'sp-err-max-turns' : undefined}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setMaxTurnsInput(raw);
                              const parsed = raw.trim() === '' ? NaN : Number(raw);
                              updateDraft((prev) => ({
                                ...prev,
                                harness: { ...prev.harness, maxTurns: parsed },
                              }));
                            }}
                          />
                          <span className="sp-unit">turns</span>
                        </div>
                        {errors['harness.maxTurns'] && (
                          <p id="sp-err-max-turns" className="sp-field-error" role="alert">{errors['harness.maxTurns']}</p>
                        )}
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-max-minutes">Max duration per run</label>
                        <p className="sp-row-desc">Hard wall-clock ceiling for autonomous runs (1 to 480)</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-max-minutes"
                            className="sp-input sp-input--num"
                            type="number"
                            min={1}
                            max={480}
                            step={1}
                            value={maxMinutesInput}
                            disabled={saving}
                            aria-invalid={Boolean(errors['harness.maxMinutes'])}
                            aria-describedby={errors['harness.maxMinutes'] ? 'sp-err-max-minutes' : undefined}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setMaxMinutesInput(raw);
                              const parsed = raw.trim() === '' ? NaN : Number(raw);
                              updateDraft((prev) => ({
                                ...prev,
                                harness: { ...prev.harness, maxMinutes: parsed },
                              }));
                            }}
                          />
                          <span className="sp-unit">min</span>
                        </div>
                        {errors['harness.maxMinutes'] && (
                          <p id="sp-err-max-minutes" className="sp-field-error" role="alert">{errors['harness.maxMinutes']}</p>
                        )}
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-max-cost">Max cost per run</label>
                        <p className="sp-row-desc">Budget stop threshold in USD before asking to continue (0 to 1000)</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-max-cost"
                            className="sp-input sp-input--num"
                            type="number"
                            min={0}
                            max={1000}
                            step={0.5}
                            value={maxCostInput}
                            disabled={saving}
                            aria-invalid={Boolean(errors['harness.maxCostUsd'])}
                            aria-describedby={errors['harness.maxCostUsd'] ? 'sp-err-max-cost' : undefined}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setMaxCostInput(raw);
                              const parsed = raw.trim() === '' ? NaN : Number(raw);
                              updateDraft((prev) => ({
                                ...prev,
                                harness: { ...prev.harness, maxCostUsd: parsed },
                              }));
                            }}
                          />
                          <span className="sp-unit">USD</span>
                        </div>
                        {errors['harness.maxCostUsd'] && (
                          <p id="sp-err-max-cost" className="sp-field-error" role="alert">{errors['harness.maxCostUsd']}</p>
                        )}
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-auto-verify">Auto-verify after edits</label>
                        <p className="sp-row-desc">Run configured repository checks before accepting an agent step</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-auto-verify"
                          checked={draft.harness.autoVerify}
                          label="Auto-verify after edits"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({
                            ...prev,
                            harness: { ...prev.harness, autoVerify: next },
                          }))}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-wt-safe">Safe worktree removal default</label>
                        <p className="sp-row-desc">Refuse to delete dirty or ignored-file worktrees unless force is confirmed</p>
                        <span className="sp-provenance">{provenanceLabel}</span>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-wt-safe"
                          checked={draft.harness.worktreeNonForceDefault}
                          label="Safe worktree removal default"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({
                            ...prev,
                            harness: { ...prev.harness, worktreeNonForceDefault: next },
                          }))}
                        />
                      </div>
                    </li>
                  </ul>
                  {renderConfirmStrip('harness', 'Safety limits')}
                </section>
                <EngineSessionsMemoryPanel activeWorkspaceId={activeWorkspaceId} />
              </>
              )}

              {activeSection === 'repos' && <TrustedReposPanel onNavigate={onNavigate} />}
              {activeSection === 'cli' && <CliRuntimePanel onNavigate={onNavigate} />}
              {activeSection === 'schedules' && <SchedulesPanel onNavigate={onNavigate} />}
              {activeSection === 'services' && <LocalServersPanel onNavigate={onNavigate} />}
              {activeSection === 'integrations' && <IntegrationsPanel onNavigate={onNavigate} />}
              {activeSection === 'extensions' && <ExtensionsSettingsPanel onNavigate={onNavigate} />}
              {activeSection === 'vault' && <SecretVaultPanel onNavigate={onNavigate} />}
              {activeSection === 'cache' && <ContextCachePanel onNavigate={onNavigate} />}

              {activeSection === 'bundle' && (
                <div className="kova-ops ops-v1 sp-raw-slot" aria-label="Workspace bundle import and export">
                  <WorkspaceBundle />
                </div>
              )}

              {activeSection === 'about' && (
                <section className="sp-sheet" aria-label="About and runtime">
                  <div className="sp-table-wrap">
                    <table className="sp-kv-table">
                      <tbody>
                        <tr>
                          <th scope="row">Application</th>
                          <td>{meta?.appName ?? 'KOVA AGENT'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Version</th>
                          <td className="sp-mono">{meta?.appVersion ?? 'Browser preview'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Runtime</th>
                          <td className="sp-mono">{meta?.runtime ?? 'vite-dev-preview'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Platform</th>
                          <td className="sp-mono">{meta ? `${meta.os} (${meta.arch})` : 'Browser'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Config file</th>
                          <td className="sp-mono">{meta?.configPath ?? 'Browser localStorage (no desktop file)'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Storage status</th>
                          <td>{meta ? (meta.exists ? `Saved (${formatBytes(meta.sizeBytes)})` : 'Defaults active (file not written yet)') : 'Browser preview storage'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Last updated</th>
                          <td>{meta ? formatUpdatedTimestamp(meta.updatedAtMs) : 'Managed per save'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Content security policy</th>
                          <td className="sp-mono">self, 127.0.0.1:48125, localhost:48125</td>
                        </tr>
                        <tr>
                          <th scope="row">Audit log events</th>
                          <td>
                            {auditStats ? (
                              <span className="sp-mono">{auditStats.totalEvents} recorded</span>
                            ) : (
                              'Available in desktop app'
                            )}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Audit log</span>
                        <p className="sp-row-desc">Inspect and export recorded security, router, and harness events</p>
                      </div>
                      <div className="sp-row-control">
                        <button type="button" className="sp-btn" onClick={() => onNavigate('Audit log')}>
                          Open Audit log
                        </button>
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Reset all settings</span>
                        <p className="sp-row-desc">Restore every preference in config.json to defaults. Vault secrets and unrelated config keys are preserved</p>
                      </div>
                      <div className="sp-row-control">
                        <button
                          ref={(el) => {
                            resetTriggerRefs.current.all = el;
                          }}
                          type="button"
                          className="sp-btn sp-btn--danger"
                          disabled={saving}
                          onClick={() => setConfirmReset('all')}
                        >
                          Reset all settings
                        </button>
                      </div>
                    </li>
                  </ul>
                  {renderConfirmStrip('all', 'all settings')}
                </section>
              )}
            </>
          )}

          {showSaveBar && (
            <div className="sp-save-bar" role="region" aria-label="Unsaved settings changes">
              <div className="sp-save-meta">
                <strong>
                  {dirtyCount} unsaved {dirtyCount === 1 ? 'change' : 'changes'}
                </strong>
                <span>
                  {loadError
                    ? 'Retry loading settings before saving'
                    : hasValidationError
                      ? 'Fix highlighted validation errors before saving'
                      : available
                        ? 'Changes will be validated and written atomically to config.json'
                        : 'Changes will be saved in browser localStorage'}
                </span>
              </div>
              <div className="sp-save-actions">
                <button type="button" className="sp-btn" disabled={saving} onClick={handleDiscard}>
                  Discard
                </button>
                <button
                  type="button"
                  className="sp-btn sp-btn--primary"
                  disabled={saving || hasValidationError || Boolean(loadError)}
                  onClick={() => void handleSave()}
                >
                  {saving ? 'Saving' : 'Save changes'}
                </button>
              </div>
            </div>
          )}
          </div>
        </div>
      </main>
    </div>
  );
}
