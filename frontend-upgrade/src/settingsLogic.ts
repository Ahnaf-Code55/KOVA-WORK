import { safeGetItem, safeSetItem } from './storage.ts';
import type { WorkIconName } from './screens/work-icons.tsx';

export type ThemeMode = 'system' | 'light' | 'dark';
export type NotificationSeverity = 'info' | 'warn' | 'critical';

export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'capabilities'
  | 'workspaces'
  | 'notifications'
  | 'models'
  | 'harness'
  | 'repos'
  | 'cli'
  | 'schedules'
  | 'services'
  | 'integrations'
  | 'extensions'
  | 'vault'
  | 'cache'
  | 'bundle'
  | 'about';

export type SettingsGroupId = 'app' | 'models' | 'harness' | 'services' | 'storage';

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  label: string;
}

export const SETTINGS_GROUPS: SettingsGroupMeta[] = [
  { id: 'app', label: 'App' },
  { id: 'models', label: 'Models' },
  { id: 'harness', label: 'Harness' },
  { id: 'services', label: 'Services' },
  { id: 'storage', label: 'Storage' },
];

export type ResettableSectionId =
  | 'general'
  | 'appearance'
  | 'workspaces'
  | 'harness'
  | 'notifications'
  | 'privacy';

export interface HarnessSettings {
  maxTurns: number;
  maxMinutes: number;
  maxCostUsd: number;
  autoVerify: boolean;
  worktreeNonForceDefault: boolean;
}

export interface NotificationSettings {
  enabled: boolean;
  sound: boolean;
  minSeverity: NotificationSeverity;
}

export interface PrivacySettings {
  redactHostPaths: boolean;
  storeUsageMetadataOnly: boolean;
}

export interface AppSettings {
  theme: ThemeMode;
  reducedMotion: boolean;
  sidebarDefaultHidden: boolean;
  showFloatingAgent: boolean;
  defaultRelaySender: string;
  defaultWorkspaceId: string | null;
  harness: HarnessSettings;
  notifications: NotificationSettings;
  privacy: PrivacySettings;
}

export interface SettingsMeta {
  configPath: string;
  appName: string;
  appVersion: string;
  runtime: string;
  os: string;
  arch: string;
  exists: boolean;
  sizeBytes: number;
  updatedAtMs: number | null;
}

export interface SecretBackendSummary {
  backend: string;
  permissions: string;
  returnsValuesToRenderer: boolean;
  osKeychainAvailable: boolean;
  osKeychainBackend: string | null;
}

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  group: SettingsGroupId;
  label: string;
  description: string;
  icon: WorkIconName;
  resettable: boolean;
  keywords: string[];
}

export const SETTINGS_STORAGE_KEYS = {
  theme: 'kova-theme',
  reducedMotion: 'kova-reduced-motion',
  sidebarHidden: 'kova-sidebar-hidden',
  botEnabled: 'kova-bot-enabled',
  relaySender: 'kova-relay-sender',
  previewSettings: 'kova-preview-settings',
} as const;

export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  {
    id: 'general',
    group: 'app',
    label: 'General',
    description: 'Assistant visibility, relay identity, and onboarding setup',
    icon: 'gear',
    resettable: true,
    keywords: ['assistant', 'bot', 'floating', 'relay', 'sender', 'wizard', 'onboarding', 'setup'],
  },
  {
    id: 'appearance',
    group: 'app',
    label: 'Appearance',
    description: 'Color theme, motion preference, and sidebar default state',
    icon: 'laptop',
    resettable: true,
    keywords: ['theme', 'dark', 'light', 'system', 'motion', 'reduced', 'sidebar', 'collapse'],
  },
  {
    id: 'capabilities',
    group: 'app',
    label: 'Capabilities',
    description: 'Turn KOVA-WORK features on or off and control tool access mode',
    icon: 'sparkle',
    resettable: false,
    keywords: ['capabilities', 'tools', 'kits', 'artifacts', 'browser', 'terminal', 'computer', 'mcp', 'plugins', 'skills', 'voice', 'memory', 'auto', 'demand', 'always'],
  },
  {
    id: 'workspaces',
    group: 'app',
    label: 'Workspaces',
    description: 'Default workspace selection on startup',
    icon: 'layers',
    resettable: true,
    keywords: ['workspace', 'startup', 'company', 'personal', 'default', 'switch'],
  },
  {
    id: 'notifications',
    group: 'app',
    label: 'Alerts & privacy',
    description: 'Alert thresholds, sound cues, path redaction, and usage storage',
    icon: 'bell',
    resettable: true,
    keywords: ['alerts', 'sound', 'severity', 'privacy', 'redact', 'paths', 'usage', 'telemetry', 'metadata'],
  },
  {
    id: 'models',
    group: 'models',
    label: 'Model router',
    description: 'Provider routes, tiers, priority order, escalation, and health stats',
    icon: 'branch',
    resettable: false,
    keywords: ['router', 'llm', 'provider', 'model', 'fast', 'balanced', 'frontier', 'escalate', 'cost', 'latency'],
  },
  {
    id: 'harness',
    group: 'harness',
    label: 'Safety limits',
    description: 'Config guardrails, auto-verification, and non-force worktree defaults',
    icon: 'shield',
    resettable: true,
    keywords: ['safety', 'guardrail', 'verify', 'worktree', 'force', 'config'],
  },
  {
    id: 'repos',
    group: 'harness',
    label: 'Trusted repos',
    description: 'Allowlist required for verification, worktrees, and LSP diagnostics',
    icon: 'code',
    resettable: false,
    keywords: ['repo', 'repository', 'trusted', 'allowlist', 'git', 'worktree', 'lsp', 'path'],
  },
  {
    id: 'cli',
    group: 'harness',
    label: 'CLI & runtime',
    description: 'Local coding CLI probes, hive health, and harness home setup',
    icon: 'play',
    resettable: false,
    keywords: ['cli', 'claude', 'codex', 'gemini', 'opencode', 'cargo', 'node', 'python', 'git', 'hive', 'home'],
  },
  {
    id: 'schedules',
    group: 'harness',
    label: 'Schedules',
    description: 'Natural-language recurring missions, pause toggles, and targets',
    icon: 'calendar',
    resettable: false,
    keywords: ['schedule', 'cron', 'routine', 'mission', 'timer', 'daily', 'interval', 'pause'],
  },
  {
    id: 'services',
    group: 'services',
    label: 'Local servers',
    description: 'Start, stop, and inspect Relay, SSE event stream, and Webhook servers',
    icon: 'activity',
    resettable: false,
    keywords: ['relay', 'server', 'sse', 'event', 'stream', 'webhook', 'port', 'bind', 'loopback', '48125'],
  },
  {
    id: 'integrations',
    group: 'services',
    label: 'Email & desktop',
    description: 'SMTP credential readiness and desktop control tool checks',
    icon: 'message',
    resettable: false,
    keywords: ['smtp', 'email', 'mail', 'desktop', 'deskdive', 'freefall', 'doctor'],
  },
  {
    id: 'extensions',
    group: 'services',
    label: 'Extensions',
    description: 'External MCP servers and local plugin/skill bundles',
    icon: 'cube',
    resettable: false,
    keywords: ['extensions', 'mcp', 'server', 'plugin', 'skill', 'bundle', 'manifest', 'tools', 'stdio', 'https'],
  },
  {
    id: 'vault',
    group: 'storage',
    label: 'Secret vault',
    description: 'OS keychain backend and write-only credentials store',
    icon: 'database',
    resettable: false,
    keywords: ['vault', 'secret', 'keychain', 'api', 'key', 'token', 'password', 'smtp', 'security'],
  },
  {
    id: 'cache',
    group: 'storage',
    label: 'Context cache',
    description: 'ox-ctx repository map and symbol index disk usage',
    icon: 'cube',
    resettable: false,
    keywords: ['cache', 'ox-ctx', 'context', 'disk', 'clear', 'bytes', 'index'],
  },
  {
    id: 'bundle',
    group: 'storage',
    label: 'Backup & bundle',
    description: 'Export and dry-run import for non-secret workspace data',
    icon: 'folder',
    resettable: false,
    keywords: ['backup', 'export', 'import', 'bundle', 'json', 'restore'],
  },
  {
    id: 'about',
    group: 'storage',
    label: 'About & reset',
    description: 'Version metadata, audit summary, config file status, and full reset',
    icon: 'list',
    resettable: false,
    keywords: ['about', 'version', 'runtime', 'os', 'arch', 'audit', 'config', 'reset', 'factory'],
  },
];

export function filterSettingsSections(query: string): SettingsSectionMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return SETTINGS_SECTIONS;
  return SETTINGS_SECTIONS.filter((item) => {
    const haystack = [item.label, item.description, item.id, item.group, ...item.keywords]
      .join(' ')
      .toLowerCase();
    return q.split(/\s+/).every((part) => haystack.includes(part));
  });
}

const SECRET_MARKERS = [
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'glpat-',
  'nvapi-',
  'xox',
  'aiza',
  'akia',
  'eyj',
  'npm_',
  'pypi-',
  'kova_canary_',
  '-----begin',
  'beginprivatekey',
  'beginrsaprivatekey',
  'beginopensshprivatekey',
];

const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/;
const FORMAT_OR_BIDI_GLOBAL_RE = /[\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g;

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const THEME_MODES = new Set<ThemeMode>(['system', 'light', 'dark']);
const SEVERITIES = new Set<NotificationSeverity>(['info', 'warn', 'critical']);
const SECTION_IDS = new Set<SettingsSectionId>(SETTINGS_SECTIONS.map((s) => s.id));

export function defaultAppSettings(): AppSettings {
  return {
    theme: 'system',
    reducedMotion: false,
    sidebarDefaultHidden: false,
    showFloatingAgent: true,
    defaultRelaySender: '',
    defaultWorkspaceId: null,
    harness: {
      maxTurns: 40,
      maxMinutes: 30,
      maxCostUsd: 5,
      autoVerify: true,
      worktreeNonForceDefault: true,
    },
    notifications: {
      enabled: true,
      sound: false,
      minSeverity: 'warn',
    },
    privacy: {
      redactHostPaths: true,
      storeUsageMetadataOnly: true,
    },
  };
}

export function cloneSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    harness: { ...settings.harness },
    notifications: { ...settings.notifications },
    privacy: { ...settings.privacy },
  };
}

export function isSettingsSectionId(value: string): value is SettingsSectionId {
  return SECTION_IDS.has(value as SettingsSectionId);
}

export function parseSettingsSectionFromHash(hash: string): SettingsSectionId | null {
  const match = /^#settings=([a-z]+)$/i.exec(hash.trim());
  if (!match) return null;
  const candidate = match[1].toLowerCase();
  if (candidate === 'security') return 'vault';
  return isSettingsSectionId(candidate) ? candidate : 'general';
}

export function formatSettingsHash(section: SettingsSectionId): string {
  return `#settings=${section}`;
}

export function containsSecretMarker(value: string): boolean {
  const withoutFormat = value.replace(FORMAT_OR_BIDI_GLOBAL_RE, '').toLowerCase();
  const compact = withoutFormat.replace(/\s+/g, '');
  if (/(^|[^a-z0-9])sk\s*[-_]/.test(withoutFormat)) return true;
  const words = withoutFormat.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && words.includes('bearer')) return true;
  return SECRET_MARKERS.some((marker) => compact.includes(marker));
}

function sanitizeFallbackSender(raw: string): string {
  const trimmed = raw.trim().slice(0, 64);
  if (CONTROL_OR_BIDI_RE.test(trimmed) || containsSecretMarker(trimmed)) return '';
  return trimmed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function normalizeAppSettings(raw: unknown): AppSettings {
  const base = defaultAppSettings();
  const obj = asRecord(raw);
  if (!obj) return base;

  if (typeof obj.theme === 'string' && THEME_MODES.has(obj.theme as ThemeMode)) {
    base.theme = obj.theme as ThemeMode;
  }
  base.reducedMotion = readBool(obj.reducedMotion, base.reducedMotion);
  base.sidebarDefaultHidden = readBool(obj.sidebarDefaultHidden, base.sidebarDefaultHidden);
  base.showFloatingAgent = readBool(obj.showFloatingAgent, base.showFloatingAgent);
  if (typeof obj.defaultRelaySender === 'string') {
    base.defaultRelaySender = sanitizeFallbackSender(obj.defaultRelaySender);
  }
  if (obj.defaultWorkspaceId === null) {
    base.defaultWorkspaceId = null;
  } else if (typeof obj.defaultWorkspaceId === 'string') {
    const trimmed = obj.defaultWorkspaceId.trim();
    base.defaultWorkspaceId = trimmed && WORKSPACE_ID_PATTERN.test(trimmed) ? trimmed : null;
  }

  const harness = asRecord(obj.harness);
  if (harness) {
    base.harness.maxTurns = Math.round(readFiniteNumber(harness.maxTurns, base.harness.maxTurns, 1, 200));
    base.harness.maxMinutes = Math.round(readFiniteNumber(harness.maxMinutes, base.harness.maxMinutes, 1, 480));
    base.harness.maxCostUsd = Math.round(readFiniteNumber(harness.maxCostUsd, base.harness.maxCostUsd, 0, 1000) * 100) / 100;
    base.harness.autoVerify = readBool(harness.autoVerify, base.harness.autoVerify);
    base.harness.worktreeNonForceDefault = readBool(harness.worktreeNonForceDefault, base.harness.worktreeNonForceDefault);
  }

  const notifications = asRecord(obj.notifications);
  if (notifications) {
    base.notifications.enabled = readBool(notifications.enabled, base.notifications.enabled);
    base.notifications.sound = readBool(notifications.sound, base.notifications.sound);
    if (typeof notifications.minSeverity === 'string' && SEVERITIES.has(notifications.minSeverity as NotificationSeverity)) {
      base.notifications.minSeverity = notifications.minSeverity as NotificationSeverity;
    }
  }

  const privacy = asRecord(obj.privacy);
  if (privacy) {
    base.privacy.redactHostPaths = readBool(privacy.redactHostPaths, base.privacy.redactHostPaths);
    base.privacy.storeUsageMetadataOnly = readBool(privacy.storeUsageMetadataOnly, base.privacy.storeUsageMetadataOnly);
  }

  return base;
}

export type SettingsValidationErrors = Partial<Record<
  'defaultRelaySender' | 'defaultWorkspaceId' | 'harness.maxTurns' | 'harness.maxMinutes' | 'harness.maxCostUsd',
  string
>>;

export function validateAppSettings(settings: AppSettings): SettingsValidationErrors {
  const errors: SettingsValidationErrors = {};
  const sender = settings.defaultRelaySender.trim();

  if (sender.length > 64) {
    errors.defaultRelaySender = 'Display name must be 64 characters or fewer';
  } else if (CONTROL_OR_BIDI_RE.test(sender)) {
    errors.defaultRelaySender = 'Display name cannot include control or invisible format characters';
  } else if (containsSecretMarker(sender)) {
    errors.defaultRelaySender = 'Looks like an API key or token. Store credentials in the Vault instead';
  }

  if (settings.defaultWorkspaceId !== null && settings.defaultWorkspaceId.trim() !== '') {
    const ws = settings.defaultWorkspaceId.trim();
    if (!WORKSPACE_ID_PATTERN.test(ws)) {
      errors.defaultWorkspaceId = 'Use 1 to 64 letters, numbers, hyphens, or underscores';
    } else if (containsSecretMarker(ws)) {
      errors.defaultWorkspaceId = 'Workspace ID cannot contain a secret marker';
    }
  }

  if (!Number.isInteger(settings.harness.maxTurns) || settings.harness.maxTurns < 1 || settings.harness.maxTurns > 200) {
    errors['harness.maxTurns'] = 'Enter a whole number from 1 to 200';
  }
  if (!Number.isInteger(settings.harness.maxMinutes) || settings.harness.maxMinutes < 1 || settings.harness.maxMinutes > 480) {
    errors['harness.maxMinutes'] = 'Enter a whole number from 1 to 480';
  }
  if (!Number.isFinite(settings.harness.maxCostUsd) || settings.harness.maxCostUsd < 0 || settings.harness.maxCostUsd > 1000) {
    errors['harness.maxCostUsd'] = 'Enter an amount from 0 to 1000';
  }

  return errors;
}

export function diffSettingsPatch(saved: AppSettings, draft: AppSettings): { patch: Record<string, unknown>; count: number } {
  const patch: Record<string, unknown> = {};
  let count = 0;

  if (draft.theme !== saved.theme) {
    patch.theme = draft.theme;
    count += 1;
  }
  if (draft.reducedMotion !== saved.reducedMotion) {
    patch.reducedMotion = draft.reducedMotion;
    count += 1;
  }
  if (draft.sidebarDefaultHidden !== saved.sidebarDefaultHidden) {
    patch.sidebarDefaultHidden = draft.sidebarDefaultHidden;
    count += 1;
  }
  if (draft.showFloatingAgent !== saved.showFloatingAgent) {
    patch.showFloatingAgent = draft.showFloatingAgent;
    count += 1;
  }

  const savedSender = saved.defaultRelaySender.trim();
  const draftSender = draft.defaultRelaySender.trim();
  if (draftSender !== savedSender) {
    patch.defaultRelaySender = draftSender;
    count += 1;
  }

  const savedWs = saved.defaultWorkspaceId?.trim() || null;
  const draftWs = draft.defaultWorkspaceId?.trim() || null;
  if (draftWs !== savedWs) {
    patch.defaultWorkspaceId = draftWs;
    count += 1;
  }

  const harnessPatch: Record<string, unknown> = {};
  if (draft.harness.maxTurns !== saved.harness.maxTurns) {
    harnessPatch.maxTurns = draft.harness.maxTurns;
    count += 1;
  }
  if (draft.harness.maxMinutes !== saved.harness.maxMinutes) {
    harnessPatch.maxMinutes = draft.harness.maxMinutes;
    count += 1;
  }
  if (Math.round(draft.harness.maxCostUsd * 100) !== Math.round(saved.harness.maxCostUsd * 100)) {
    harnessPatch.maxCostUsd = Math.round(draft.harness.maxCostUsd * 100) / 100;
    count += 1;
  }
  if (draft.harness.autoVerify !== saved.harness.autoVerify) {
    harnessPatch.autoVerify = draft.harness.autoVerify;
    count += 1;
  }
  if (draft.harness.worktreeNonForceDefault !== saved.harness.worktreeNonForceDefault) {
    harnessPatch.worktreeNonForceDefault = draft.harness.worktreeNonForceDefault;
    count += 1;
  }
  if (Object.keys(harnessPatch).length > 0) patch.harness = harnessPatch;

  const notifPatch: Record<string, unknown> = {};
  if (draft.notifications.enabled !== saved.notifications.enabled) {
    notifPatch.enabled = draft.notifications.enabled;
    count += 1;
  }
  if (draft.notifications.sound !== saved.notifications.sound) {
    notifPatch.sound = draft.notifications.sound;
    count += 1;
  }
  if (draft.notifications.minSeverity !== saved.notifications.minSeverity) {
    notifPatch.minSeverity = draft.notifications.minSeverity;
    count += 1;
  }
  if (Object.keys(notifPatch).length > 0) patch.notifications = notifPatch;

  const privacyPatch: Record<string, unknown> = {};
  if (draft.privacy.redactHostPaths !== saved.privacy.redactHostPaths) {
    privacyPatch.redactHostPaths = draft.privacy.redactHostPaths;
    count += 1;
  }
  if (draft.privacy.storeUsageMetadataOnly !== saved.privacy.storeUsageMetadataOnly) {
    privacyPatch.storeUsageMetadataOnly = draft.privacy.storeUsageMetadataOnly;
    count += 1;
  }
  if (Object.keys(privacyPatch).length > 0) patch.privacy = privacyPatch;

  return { patch, count };
}

export function resetSettingsSection(current: AppSettings, section: ResettableSectionId | 'all'): AppSettings {
  const defaults = defaultAppSettings();
  if (section === 'all') return defaults;
  const next = cloneSettings(current);
  switch (section) {
    case 'general':
      next.showFloatingAgent = defaults.showFloatingAgent;
      next.defaultRelaySender = defaults.defaultRelaySender;
      break;
    case 'appearance':
      next.theme = defaults.theme;
      next.reducedMotion = defaults.reducedMotion;
      next.sidebarDefaultHidden = defaults.sidebarDefaultHidden;
      break;
    case 'workspaces':
      next.defaultWorkspaceId = defaults.defaultWorkspaceId;
      break;
    case 'harness':
      next.harness = defaults.harness;
      break;
    case 'notifications':
      next.notifications = defaults.notifications;
      break;
    case 'privacy':
      next.privacy = defaults.privacy;
      break;
  }
  return next;
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  return prefersDark ? 'dark' : 'light';
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const prefersDark = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false;
  document.documentElement.setAttribute('data-theme', resolveTheme(mode, prefersDark));
}

export function applyReducedMotion(enabled: boolean): void {
  if (typeof document === 'undefined') return;
  if (enabled) {
    document.documentElement.setAttribute('data-reduced-motion', 'true');
  } else {
    document.documentElement.removeAttribute('data-reduced-motion');
  }
}

export function readBrowserSettings(): AppSettings {
  let stored: unknown = null;
  try {
    const raw = safeGetItem(SETTINGS_STORAGE_KEYS.previewSettings);
    stored = raw ? JSON.parse(raw) : null;
  } catch {
    stored = null;
  }
  const normalized = normalizeAppSettings(stored);
  const storedTheme = safeGetItem(SETTINGS_STORAGE_KEYS.theme);
  if (storedTheme && THEME_MODES.has(storedTheme as ThemeMode)) {
    normalized.theme = storedTheme as ThemeMode;
  }
  const storedReduced = safeGetItem(SETTINGS_STORAGE_KEYS.reducedMotion);
  if (storedReduced === 'true' || storedReduced === 'false') {
    normalized.reducedMotion = storedReduced === 'true';
  }
  const storedSidebar = safeGetItem(SETTINGS_STORAGE_KEYS.sidebarHidden);
  if (storedSidebar === 'true' || storedSidebar === 'false') {
    normalized.sidebarDefaultHidden = storedSidebar === 'true';
  }
  const storedBot = safeGetItem(SETTINGS_STORAGE_KEYS.botEnabled);
  if (storedBot === 'true' || storedBot === 'false') {
    normalized.showFloatingAgent = storedBot === 'true';
  }
  const storedSender = safeGetItem(SETTINGS_STORAGE_KEYS.relaySender);
  if (storedSender && !normalized.defaultRelaySender) {
    normalized.defaultRelaySender = sanitizeFallbackSender(storedSender);
  }
  return normalized;
}

export function persistBrowserPreferences(settings: AppSettings): void {
  safeSetItem(SETTINGS_STORAGE_KEYS.theme, settings.theme);
  safeSetItem(SETTINGS_STORAGE_KEYS.reducedMotion, String(settings.reducedMotion));
  safeSetItem(SETTINGS_STORAGE_KEYS.sidebarHidden, String(settings.sidebarDefaultHidden));
  safeSetItem(SETTINGS_STORAGE_KEYS.botEnabled, String(settings.showFloatingAgent));
  safeSetItem(SETTINGS_STORAGE_KEYS.relaySender, settings.defaultRelaySender.trim());
  safeSetItem(SETTINGS_STORAGE_KEYS.previewSettings, JSON.stringify(settings));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUpdatedTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'Not yet created';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return 'Unknown';
  }
}

export function parseSettingsMeta(raw: unknown): SettingsMeta | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (typeof obj.configPath !== 'string' || typeof obj.appVersion !== 'string') return null;
  return {
    configPath: obj.configPath,
    appName: typeof obj.appName === 'string' ? obj.appName : 'KOVA AGENT',
    appVersion: obj.appVersion,
    runtime: typeof obj.runtime === 'string' ? obj.runtime : 'rust-tauri-v2',
    os: typeof obj.os === 'string' ? obj.os : 'unknown',
    arch: typeof obj.arch === 'string' ? obj.arch : 'unknown',
    exists: Boolean(obj.exists),
    sizeBytes: typeof obj.sizeBytes === 'number' && Number.isFinite(obj.sizeBytes) ? obj.sizeBytes : 0,
    updatedAtMs: typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs) ? obj.updatedAtMs : null,
  };
}

export function parseSecretBackendSummary(raw: unknown): SecretBackendSummary | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj.backend !== 'string') return null;
  return {
    backend: obj.backend,
    permissions: typeof obj.permissions === 'string' ? obj.permissions : '0600 (unix)',
    returnsValuesToRenderer: Boolean(obj.returnsValuesToRenderer),
    osKeychainAvailable: Boolean(obj.osKeychainAvailable),
    osKeychainBackend: typeof obj.osKeychainBackend === 'string' ? obj.osKeychainBackend : null,
  };
}
