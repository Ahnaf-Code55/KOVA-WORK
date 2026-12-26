import { safeGetItem, safeSetItem } from './storage.ts';

export type CapabilityId =
  | 'kits'
  | 'browser'
  | 'terminal'
  | 'computer'
  | 'files'
  | 'gitReview'
  | 'mcpBinding'
  | 'pluginsSkills'
  | 'voiceInput'
  | 'autoMemory'
  | 'floatingAssistant';

export type CapabilityGroup = 'Workbench' | 'Agent & Tools' | 'Interface';

export type ToolAccessMode = 'auto' | 'on_demand' | 'always';

export const TOOL_ACCESS_OPTIONS: ReadonlyArray<{ id: ToolAccessMode; label: string; description: string }> = [
  { id: 'auto', label: 'Auto', description: 'Answer simple chat directly and load tools for coding, research or a follow-up task' },
  { id: 'on_demand', label: 'On demand', description: 'Load tools from the request, with explicit @ and / references opening the full tool set' },
  { id: 'always', label: 'Always available', description: 'Keep tools available for every task. Simple greetings still get a direct reply.' },
];

export type CapabilityMeta = {
  id: CapabilityId;
  group: CapabilityGroup;
  label: string;
  description: string;
  defaultEnabled: boolean;
};

export const CAPABILITIES_STORAGE_KEY = 'kova-capabilities';
export const CAPABILITIES_CHANGED_EVENT = 'kova:capabilities-changed';

export const CAPABILITY_CATALOG: ReadonlyArray<CapabilityMeta> = [
  {
    id: 'kits',
    group: 'Workbench',
    label: 'Kits (Artifacts)',
    description: 'Extract and preview generated docs, code, SVG, CSV, JSON, and HTML side by side',
    defaultEnabled: true,
  },
  {
    id: 'browser',
    group: 'Workbench',
    label: 'Built-in Browser',
    description: 'Show the Browser tab and local dev-server bookmarks in the right workbench',
    defaultEnabled: true,
  },
  {
    id: 'terminal',
    group: 'Workbench',
    label: 'Terminal pane',
    description: 'Enable the interactive right-side portable-pty terminal tab',
    defaultEnabled: true,
  },
  {
    id: 'computer',
    group: 'Workbench',
    label: 'Computer control',
    description: 'Inspect DeskDive and Freefall desktop automation drivers',
    defaultEnabled: true,
  },
  {
    id: 'files',
    group: 'Workbench',
    label: 'Workspace files',
    description: 'Browse files inside trusted local repositories from the right pane',
    defaultEnabled: true,
  },
  {
    id: 'gitReview',
    group: 'Workbench',
    label: 'Git Review & Diff',
    description: 'Show live git status and per-file unified diffs in the workbench',
    defaultEnabled: true,
  },
  {
    id: 'mcpBinding',
    group: 'Agent & Tools',
    label: 'MCP tool binding',
    description: 'Expose enabled MCP servers in the @ menu and Kova Work sessions',
    defaultEnabled: true,
  },
  {
    id: 'pluginsSkills',
    group: 'Agent & Tools',
    label: 'Plugins & Skills',
    description: 'Expose enabled plugin bundles and SKILL.md playbooks to prompts',
    defaultEnabled: true,
  },
  {
    id: 'autoMemory',
    group: 'Agent & Tools',
    label: 'Session memory',
    description: 'Recall workspace context and allow closed-loop FTS5 learning notes',
    defaultEnabled: true,
  },
  {
    id: 'voiceInput',
    group: 'Interface',
    label: 'Voice input',
    description: 'Allow microphone dictation inside the prompt composer',
    defaultEnabled: true,
  },
  {
    id: 'floatingAssistant',
    group: 'Interface',
    label: 'Floating assistant button',
    description: 'Dock the quick-prompt KOVA button in the bottom-right corner across screens',
    defaultEnabled: false,
  },
];

export type CapabilitiesState = Record<CapabilityId, boolean> & {
  toolAccess: ToolAccessMode;
};

export function defaultCapabilities(): CapabilitiesState {
  const out = { toolAccess: 'auto' as ToolAccessMode } as CapabilitiesState;
  for (const item of CAPABILITY_CATALOG) out[item.id] = item.defaultEnabled;
  return out;
}

const VALID_TOOL_ACCESS = new Set<ToolAccessMode>(['auto', 'on_demand', 'always']);

export function loadCapabilities(): CapabilitiesState {
  const base = defaultCapabilities();
  const raw = safeGetItem(CAPABILITIES_STORAGE_KEY);
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.toolAccess === 'string' && VALID_TOOL_ACCESS.has(obj.toolAccess as ToolAccessMode)) {
      base.toolAccess = obj.toolAccess as ToolAccessMode;
    }
    for (const item of CAPABILITY_CATALOG) {
      if (typeof obj[item.id] === 'boolean') base[item.id] = obj[item.id] as boolean;
    }
    return base;
  } catch {
    return base;
  }
}

export function saveCapabilities(state: CapabilitiesState): void {
  safeSetItem(CAPABILITIES_STORAGE_KEY, JSON.stringify(state));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<CapabilitiesState>(CAPABILITIES_CHANGED_EVENT, { detail: state }));
  }
}

export function isCapabilityEnabled(id: CapabilityId, state: CapabilitiesState): boolean {
  return state[id] !== false;
}
