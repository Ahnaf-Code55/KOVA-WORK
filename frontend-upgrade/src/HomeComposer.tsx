import { modelEfforts } from './lastModel';
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  Attachment01Icon,
  Calendar03Icon,
  ChartLineData01Icon,
  CodeIcon,
  CommandIcon,
  CpuIcon,
  File02Icon,
  GitBranchIcon,
  Globe02Icon,
  Layers01Icon,
  PlugSocketIcon,
  SparklesIcon,
  Task01Icon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons';
import PromptBar, { type PromptBarCommand, type PromptBarModel, type PromptBarSource } from './components/PromptBar';
import { expandAtMentions, splitSlashCommand } from './promptTokens';
import { PREVIEW_PROVIDERS } from './providersCatalog';
import { PROVIDERS_CHANGED_EVENT } from './connectProviderLogic';
import { DEFAULT_LAST_MODEL, selectionFromPromptModel, type LastModelSelection } from './lastModel';
import { TRUSTED_REPOS_CHANGED_EVENT, loadLastFolder, pickAndTrustFolder } from './pickFolder';
import type { CapabilitiesState } from './capabilities';
import type { WorkbenchTab } from './workbenchLogic';
import './kova-prompt.css';
import { RELAY_MAX_BODY } from './relayChat';

const MAX_AGENT_PROMPT_BYTES = 32 * 1024;
import {
  AGENT_RUN_POLL_MS,
  agentRunCancelPayload,
  agentRunPollPayload,
  agentRunStatusLabel,
  applyAgentRunSnapshot,
  createAgentRunState,
  formatAgentRunUsage,
  parseAgentRunCancelResult,
  parseAgentRunRoutes,
  parseAgentRunSnapshot,
  terminalAgentRunState,
  type AgentRunRoute,
  type AgentRunViewState,
} from './agentRun';
import {
  EXECUTION_MODE_LABEL,
  isCodingPrompt,
  resolveComposerDispatch,
  startDirectCompletion,
} from './composerDispatch';

type SpeechResult = { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> };
type SpeechInput = {
  onresult: ((event: SpeechResult) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechInput;
  webkitSpeechRecognition?: new () => SpeechInput;
};

type SlashAction =
  | { kind: 'nav'; page: string; description: string }
  | { kind: 'workbench'; tab: WorkbenchTab; description: string }
  | { kind: 'action'; id: 'hidebot' | 'new' | 'clear' | 'compact' | 'help' | 'search' | 'connect'; description: string };

const SLASH_COMMANDS: ReadonlyArray<{ cmd: string; target: SlashAction }> = [
  // Right workbench tools
  { cmd: '/connect', target: { kind: 'action', id: 'connect', description: 'Connect a provider API key to Vault' } },
  { cmd: '/kits', target: { kind: 'workbench', tab: 'kits', description: 'Open Kits panel (Artifacts)' } },
  { cmd: '/browser', target: { kind: 'workbench', tab: 'browser', description: 'Open built-in Browser pane' } },
  { cmd: '/term', target: { kind: 'workbench', tab: 'terminal', description: 'Open right-side Terminal pane' } },
  { cmd: '/computer', target: { kind: 'workbench', tab: 'computer', description: 'Open Computer control pane' } },
  { cmd: '/files', target: { kind: 'workbench', tab: 'files', description: 'Open workspace Files pane' } },
  { cmd: '/review', target: { kind: 'workbench', tab: 'changes', description: 'Open Git Changes / Review pane' } },
  // Instant session & UI actions
  { cmd: '/new', target: { kind: 'action', id: 'new', description: 'Start a new session' } },
  { cmd: '/clear', target: { kind: 'action', id: 'clear', description: 'Clear the current draft & turns' } },
  { cmd: '/compact', target: { kind: 'action', id: 'compact', description: 'Summarize older turns to keep thread snappy' } },
  { cmd: '/search', target: { kind: 'action', id: 'search', description: 'Open command palette (Ctrl K)' } },
  { cmd: '/help', target: { kind: 'action', id: 'help', description: 'Show keyboard shortcuts' } },
  { cmd: '/hidebot', target: { kind: 'action', id: 'hidebot', description: 'Hide the floating agent bot' } },
  // App screens
  { cmd: '/recent', target: { kind: 'nav', page: 'Recent', description: 'Open Recent DM & Relay chats' } },
  { cmd: '/connected', target: { kind: 'nav', page: 'Connected', description: 'Open Connected directory' } },
  { cmd: '/groups', target: { kind: 'nav', page: 'Groups', description: 'Open Groups conversations' } },
  { cmd: '/meetings', target: { kind: 'nav', page: 'Meetings', description: 'Open Meeting Room' } },
  { cmd: '/tasks', target: { kind: 'nav', page: 'Tasks', description: 'Open Tasks board' } },
  { cmd: '/aiteam', target: { kind: 'nav', page: 'AI Team', description: 'Open AI Team roster' } },
  { cmd: '/report', target: { kind: 'nav', page: 'Report', description: 'Open Workspace report' } },
  { cmd: '/operations', target: { kind: 'nav', page: 'Operations', description: 'Open Operations hub' } },
  { cmd: '/livedashboard', target: { kind: 'nav', page: 'Live dashboard', description: 'Open Live dashboard' } },
  { cmd: '/governor', target: { kind: 'nav', page: 'Governor', description: 'Breakers & budgets' } },
  { cmd: '/evals', target: { kind: 'nav', page: 'Evals', description: 'Evals & benchmarks' } },
  { cmd: '/checkpoints', target: { kind: 'nav', page: 'Checkpoints', description: 'Git checkpoints & diffs' } },
  { cmd: '/audit', target: { kind: 'nav', page: 'Audit log', description: 'Security & action audit log' } },
  { cmd: '/diagnostics', target: { kind: 'nav', page: 'Diagnostics', description: 'System & runtime diagnostics' } },
  { cmd: '/webhooks', target: { kind: 'nav', page: 'Webhook server', description: 'Local webhook server' } },
  { cmd: '/vault', target: { kind: 'nav', page: 'Vault', description: 'Write-only secret vault' } },
  { cmd: '/harness', target: { kind: 'nav', page: 'Harness tools', description: 'Trusted repos & worktrees' } },
  { cmd: '/context', target: { kind: 'nav', page: 'Context explorer', description: 'Repo context explorer' } },
  { cmd: '/terminal', target: { kind: 'nav', page: 'Terminal', description: 'Open full Terminal screen' } },
  { cmd: '/jobs', target: { kind: 'nav', page: 'Jobs', description: 'Background job queue' } },
  { cmd: '/settings', target: { kind: 'nav', page: 'Workspace settings', description: 'Open Workspace settings' } },
  { cmd: '/mcp', target: { kind: 'nav', page: 'MCP', description: 'Open MCP Servers page' } },
  { cmd: '/plugins', target: { kind: 'nav', page: 'Plugins', description: 'Open Plugins page' } },
  { cmd: '/skills', target: { kind: 'nav', page: 'Skills', description: 'Open Skills install page' } },
  { cmd: '/connectors', target: { kind: 'nav', page: 'Connectors', description: 'Open Connectors page' } },
];

const SLASH_MAP = new Map(SLASH_COMMANDS.map(item => [item.cmd, item.target]));

const BASE_SOURCES: PromptBarSource[] = [
  { key: 'files', name: 'files', description: 'Attach a text or code file (< 8 KB)', icon: Attachment01Icon, attach: true },
  { key: 'browser', name: 'browser', description: 'Reference the built-in Browser pane', icon: Globe02Icon },
  { key: 'terminal', name: 'terminal', description: 'Reference Terminal output / shell', icon: CommandIcon },
  { key: 'computer', name: 'computer', description: 'Reference desktop Computer status', icon: CpuIcon },
  { key: 'git', name: 'git', description: 'Reference current Git diff & changes', icon: GitBranchIcon },
  { key: 'docs', name: 'docs', description: 'Reference repo specs & docs', icon: File02Icon },
  { key: 'code', name: 'code', description: 'Reference source files in trusted repo', icon: CodeIcon },
  { key: 'web', name: 'web', description: 'Include a web search request', icon: Globe02Icon },
  { key: 'mcp', name: 'mcp', description: 'Reference enabled MCP server tools', icon: PlugSocketIcon },
  { key: 'kits', name: 'kits', description: 'Reference saved Kits (Artifacts)', icon: Layers01Icon },
  { key: 'skills', name: 'skills', description: 'Reference active skills & drafts', icon: SparklesIcon },
  { key: 'plugins', name: 'plugins', description: 'Reference enabled plugin bundles', icon: Layers01Icon },
  { key: 'tasks', name: 'tasks', description: 'Reference active workspace tasks', icon: Task01Icon },
  { key: 'aiteam', name: 'aiteam', description: 'Reference workspace AI agents', icon: UserGroupIcon },
  { key: 'meetings', name: 'meetings', description: 'Reference recent meeting notes', icon: Calendar03Icon },
  { key: 'metrics', name: 'metrics', description: 'Reference usage & eval metrics', icon: ChartLineData01Icon },
];

const ENGINE_CATALOG_MODELS: PromptBarModel[] = [
  { key: 'openrouter-api::anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', group: 'OpenRouter', tier: 'Medium' },
  { key: 'openrouter-api::openai/gpt-4.1', name: 'GPT-4.1', group: 'OpenRouter', tier: 'Medium' },
  { key: 'openrouter-api::deepseek/deepseek-chat', name: 'DeepSeek V3', group: 'OpenRouter', tier: 'Low' },
  { key: 'openrouter-api::google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', group: 'OpenRouter', tier: 'High' },
  { key: 'kilocode-api::kilo-auto/free', name: 'Kilo Auto Free', group: 'Kilo Code Gateway', free: true },
  { key: 'kilocode-api::anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', group: 'Kilo Code Gateway', tier: 'Medium' },
  { key: 'tokenharbor-api::gpt-4.1', name: 'GPT-4.1', group: 'Token Harbor', tier: 'Medium' },
  { key: 'gemini-api::gemini-2.5-flash', name: 'Gemini 2.5 Flash', group: 'Google Gemini', tier: 'Low' },
  { key: 'gemini-api::gemini-2.5-pro', name: 'Gemini 2.5 Pro', group: 'Google Gemini', tier: 'High' },
  { key: 'anthropic-api::claude-sonnet-4', name: 'Claude Sonnet 4', group: 'Anthropic', tier: 'Medium' },
  { key: 'openai-api::gpt-4.1', name: 'GPT-4.1', group: 'OpenAI', tier: 'Medium' },
  ...PREVIEW_PROVIDERS
    .filter(p => (p.authMethod === 'api_key' || p.authMethod === 'local')
      && !['opencode-zen', 'opencode-go', 'openrouter-api', 'kilocode-api', 'tokenharbor-api', 'anthropic-api', 'openai-api', 'gemini-api'].includes(p.id))
    .map(p => ({
      key: `${p.id}::${p.modelHint ?? ''}`,
      name: p.modelHint ?? p.label,
      group: p.label,
      tier: p.authMethod === 'local' ? 'Local' : undefined,
    })),
];

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || 'Direct API run failed';
}

const promptCommands: PromptBarCommand[] = SLASH_COMMANDS.map(item => ({
  key: item.cmd.slice(1),
  name: item.cmd,
  description: item.target.description,
}));

type PermissionOptionId = 'manual' | 'ask' | 'accept_edits' | 'bypass';

const PERMISSION_OPTIONS: ReadonlyArray<{ id: PermissionOptionId; short: string; label: string; desc: string }> = [
  { id: 'manual', short: 'Manual', label: 'Manual', desc: 'Confirm every edit, command & MCP call' },
  { id: 'ask', short: 'Ask', label: 'Ask for approval', desc: 'Read freely; confirm edits & commands' },
  { id: 'accept_edits', short: 'Accept edits', label: 'Accept edits', desc: 'Auto-apply edits; confirm deletes & commands' },
  { id: 'bypass', short: 'Bypass', label: 'Bypass permissions', desc: 'Run all allowlisted repo actions automatically' },
];

export default function HomeComposer({
  draft,
  setDraft,
  onNavigate,
  onHideBot,
  onModelChange,
  onProviderChange,
  onEngineSelect,
  defaultModelKey,
  savedModel,
  onPersistModel,
  onEffortChange,
  permissionMode = 'ask',
  onPermissionModeChange,
  onOpenRepos,
  workspaceId = null,
  externalBusy = false,
  onExternalStop,
  capabilities,
  onStartSession,
  onOpenWorkbench,
  onNewSession,
  onClearSession,
  onCompactSession,
  onOpenShortcuts,
  onOpenPalette,
  onOpenConnect,
}: {
  draft: string;
  setDraft: (value: string) => void;
  onNavigate: (page: string) => void;
  onHideBot?: () => void;
  onModelChange?: (name: string) => void;
  onProviderChange?: (id: string) => void;
  onEngineSelect?: (providerId: string, model: string, label: string) => void;
  defaultModelKey?: string;
  savedModel?: LastModelSelection;
  onPersistModel?: (selection: LastModelSelection) => void;
  onEffortChange?: (effort: string) => void;
  permissionMode?: PermissionOptionId;
  onPermissionModeChange?: (mode: PermissionOptionId) => void;
  onOpenRepos?: () => void;
  workspaceId?: string | null;
  externalBusy?: boolean;
  onExternalStop?: () => void;
  capabilities?: CapabilitiesState;
  onStartSession?: (message: string, effort?: string) => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
  onNewSession?: () => void;
  onClearSession?: () => void;
  onCompactSession?: () => void;
  onOpenShortcuts?: () => void;
  onOpenPalette?: () => void;
  onOpenConnect?: (initialQuery?: string) => void;
}) {
  const available = isTauri();
  const file = useRef<HTMLInputElement>(null);
  const fileResult = useRef<((name?: string) => void) | null>(null);
  const contents = useRef(new Map<string, string>());
  const speech = useRef<SpeechInput | null>(null);
  const startSeqRef = useRef(0);
  const runRef = useRef<AgentRunViewState | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [notice, setNotice] = useState('');
  const [routes, setRoutes] = useState<AgentRunRoute[]>([]);
  const [routesLoaded, setRoutesLoaded] = useState(!available);
  const [routeLoadError, setRouteLoadError] = useState('');
  const [run, setRun] = useState<AgentRunViewState | null>(null);
  const [runPrompt, setRunPrompt] = useState('');
  const [runRouteName, setRunRouteName] = useState('');
  const [runError, setRunError] = useState('');
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dynamicSources, setDynamicSources] = useState<PromptBarSource[]>([]);
  const [liveModels, setLiveModels] = useState<PromptBarModel[]>([]);
  const [modelsStatus, setModelsStatus] = useState('');
  const [permOpen, setPermOpen] = useState(false);
  const [activeFolder, setActiveFolder] = useState('');
  const [folderTrusted, setFolderTrusted] = useState(true);
  const [pickingFolder, setPickingFolder] = useState(false);
  const permRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!permOpen) return;
    const onDown = (e: MouseEvent) => {
      if (permRef.current && !permRef.current.contains(e.target as Node)) setPermOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPermOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [permOpen]);

  useEffect(() => {
    setPermOpen(false);
  }, [draft]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    const refreshFolder = (ev?: Event) => {
      const selected = (ev as CustomEvent<{ selected?: string }> | undefined)?.detail?.selected;
      if (selected) {
        setActiveFolder(selected);
        setFolderTrusted(true);
        return;
      }
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive) return;
        if (Array.isArray(list) && list.length > 0) {
          const saved = loadLastFolder();
          setActiveFolder(prev => {
            if (prev && list.includes(prev)) return prev;
            if (saved && list.includes(saved)) return saved;
            return list[0];
          });
          setFolderTrusted(true);
        } else {
          setActiveFolder('');
          setFolderTrusted(false);
        }
      }, () => {});
    };
    refreshFolder();
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFolder);
    window.addEventListener('focus', refreshFolder);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFolder);
      window.removeEventListener('focus', refreshFolder);
    };
  }, [available]);

  useEffect(() => {
    if (!savedModel || savedModel.engineProviderId !== 'opencode-zen') return;
    const cliModel = liveModels.find(m => m.key === `opencode-sub::opencode/${savedModel.engineModel}`);
    if (!cliModel) return;
    const next = selectionFromPromptModel(cliModel, savedModel, 'OpenCode CLI');
    if (next) {
      onPersistModel?.(next);
      onEngineSelect?.(next.engineProviderId, next.engineModel, next.label);
    }
  }, [liveModels, savedModel, onPersistModel, onEngineSelect]);

  async function chooseFolder() {
    if (!available) {
      setNotice('Open the KOVA desktop app to select a local folder with your OS file manager.');
      return;
    }
    if (pickingFolder) return;
    setPickingFolder(true);
    setNotice('');
    try {
      const selected = await pickAndTrustFolder(activeFolder);
      if (selected) {
        setActiveFolder(selected);
        setFolderTrusted(true);
      }
    } catch (reason) {
      setNotice(errorMessage(reason));
    } finally {
      setPickingFolder(false);
    }
  }

  const activeFolderLabel = activeFolder
    ? activeFolder.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ?? activeFolder
    : 'Select folder';
  const currentPerm = PERMISSION_OPTIONS.find(o => o.id === permissionMode) ?? PERMISSION_OPTIONS[1];

  const enabledRoutes = routes.filter(route => route.enabled);
  const directModels: PromptBarModel[] = enabledRoutes.map(route => ({
    key: route.id,
    name: route.model,
    group: 'Configured routes',
    tier: route.tier,
    tag: `${route.provider} · ${route.tier}`,
    execution: 'direct',
  }));
  const mergedCatalog = useMemo(() => {
    const out: PromptBarModel[] = [];
    const seen = new Set<string>();
    const savedFallback: PromptBarModel[] =
      savedModel && savedModel.modelKey.includes('::')
        ? [{ key: savedModel.modelKey, name: savedModel.name, group: savedModel.group }]
        : [];
    for (const m of [...liveModels, ...ENGINE_CATALOG_MODELS, ...savedFallback]) {
      if (seen.has(m.key)) continue;
      seen.add(m.key);
      out.push(m.key.startsWith('opencode-sub::opencode/')
        ? { ...m, execution: 'direct' }
        : { ...m, execution: 'tools' });
    }
    return out;
  }, [liveModels, savedModel]);
  const promptModels = [...mergedCatalog, ...directModels].map(m => ({ ...m, efforts: modelEfforts(m.key) }));
  const selectedModelKey = defaultModelKey ?? savedModel?.modelKey ?? DEFAULT_LAST_MODEL.modelKey;
  const selectedDirectRoute = available
    ? enabledRoutes.find(route => route.id === selectedModelKey)
    : undefined;
  const codingPrompt = isCodingPrompt(draft);
  const toolCapableTarget = useMemo(() => {
    const fallback = savedModel ?? DEFAULT_LAST_MODEL;
    const engineKey = `${fallback.engineProviderId}::${fallback.engineModel}`;
    return promptModels.find(m => m.execution === 'tools' && m.key === engineKey)
      ?? promptModels.find(m => m.execution === 'tools' && m.key === DEFAULT_LAST_MODEL.modelKey)
      ?? promptModels.find(m => m.execution === 'tools');
  }, [promptModels, savedModel]);

  const activeRunId = run && !run.done ? run.runId : null;
  const running = Boolean(run && !run.done);

  useEffect(() => {
    runRef.current = run;
  }, [run]);

  // In desktop mode, include enabled MCP servers and plugins/skills in the @ menu.
  useEffect(() => {
    if (!available) return;
    let active = true;
    void Promise.allSettled([
      invoke<Array<{ id?: string; name?: string; enabled?: boolean }>>('mcp_server_list'),
      invoke<Array<{ id?: string; name?: string; kind?: string; enabled?: boolean }>>('plugin_bundle_list'),
    ]).then(([mcpRes, bundleRes]) => {
      if (!active) return;
      const extra: PromptBarSource[] = [];
      if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value) && (!capabilities || capabilities.mcpBinding)) {
        for (const s of mcpRes.value) {
          if (s.enabled !== false && s.id) {
            extra.push({ key: `mcp-${s.id}`, name: `mcp:${s.id}`, description: s.name || 'MCP server', icon: PlugSocketIcon });
          }
        }
      }
      if (bundleRes.status === 'fulfilled' && Array.isArray(bundleRes.value) && (!capabilities || capabilities.pluginsSkills)) {
        for (const b of bundleRes.value) {
          if (b.enabled !== false && b.id) {
            extra.push({
              key: `bundle-${b.id}`,
              name: `${b.kind === 'skill' ? 'skill' : 'plugin'}:${b.id}`,
              description: b.name || (b.kind === 'skill' ? 'Skill' : 'Plugin'),
              icon: b.kind === 'skill' ? SparklesIcon : Layers01Icon,
            });
          }
        }
      }
      setDynamicSources(extra);
    });
    return () => { active = false; };
  }, [available, capabilities]);

  const sources = useMemo(() => {
    const filteredBase = BASE_SOURCES.filter(s => {
      if (!capabilities) return true;
      if (s.key === 'kits') return capabilities.kits;
      if (s.key === 'mcp') return capabilities.mcpBinding;
      if (s.key === 'skills' || s.key === 'plugins') return capabilities.pluginsSkills;
      if (s.key === 'browser') return capabilities.browser;
      if (s.key === 'terminal') return capabilities.terminal;
      if (s.key === 'computer') return capabilities.computer;
      return true;
    });
    return [...filteredBase, ...dynamicSources];
  }, [dynamicSources, capabilities]);

  const visibleCommands = useMemo(
    () => promptCommands.filter(c => !(capabilities && !capabilities.kits && c.name === '/kits')),
    [capabilities],
  );

  useEffect(() => {
    const input = file.current;
    const cancel = () => { fileResult.current?.(); fileResult.current = null; };
    input?.addEventListener('cancel', cancel);
    return () => {
      input?.removeEventListener('cancel', cancel);
      cancel();
      speech.current?.stop();
    };
  }, []);

  // Fetch live model catalogs from every ready provider (OS Keychain / env / local).
  useEffect(() => {
    if (!available) return;
    let active = true;
    const fetchModels = () => {
      setModelsStatus('Loading models…');
      invoke<Array<{ providerId: string; providerLabel: string; id: string; name: string; free: boolean }>>('providers_fetch_models')
        .then(items => {
          if (!active) return;
          if (Array.isArray(items) && items.length > 0) {
            setLiveModels(items.map(m => ({
              key: `${m.providerId}::${m.id}`,
              name: m.name,
              group: m.providerLabel,
              free: m.free,
            })));
            setModelsStatus('');
          } else {
            setModelsStatus('No live models returned — check API keys in Settings → Providers.');
          }
        })
        .catch(() => {
          if (active) setModelsStatus('');
        });
    };
    fetchModels();
    window.addEventListener(PROVIDERS_CHANGED_EVENT, fetchModels);
    return () => {
      active = false;
      window.removeEventListener(PROVIDERS_CHANGED_EVENT, fetchModels);
    };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let active = true;
    setRouteLoadError('');
    invoke<unknown>('router_config_read')
      .then(raw => {
        if (!active) return;
        try {
          setRoutes(parseAgentRunRoutes(raw));
        } catch (reason) {
          setRoutes([]);
          setRouteLoadError(errorMessage(reason));
        } finally {
          setRoutesLoaded(true);
        }
      })
      .catch(reason => {
        if (!active) return;
        setRoutes([]);
        setRouteLoadError(errorMessage(reason));
        setRoutesLoaded(true);
      });
    return () => { active = false; };
  }, [available]);

  useEffect(() => {
    if (!activeRunId || !available) return;
    let stopped = false;
    let timer: number | undefined;
    let pollErrors = 0;
    const MAX_POLL_RETRIES = 3;
    const runId = activeRunId;

    const isNonTransientPollError = (message: string) =>
      /run not found|unknown run|malformed|invalid/i.test(message);

    const poll = async () => {
      try {
        const raw = await invoke<unknown>('agent_run_poll', agentRunPollPayload(runId));
        if (stopped) return;
        const snapshot = parseAgentRunSnapshot(raw);
        if (snapshot.runId !== runId) return;
        pollErrors = 0;
        setRun(previous => (previous && previous.runId === runId ? applyAgentRunSnapshot(previous, snapshot) : previous));
        if (!snapshot.done) {
          timer = window.setTimeout(() => { void poll(); }, AGENT_RUN_POLL_MS);
        }
      } catch (reason) {
        if (stopped) return;
        const message = errorMessage(reason);
        pollErrors += 1;
        if (!isNonTransientPollError(message) && pollErrors <= MAX_POLL_RETRIES) {
          timer = window.setTimeout(() => { void poll(); }, AGENT_RUN_POLL_MS * pollErrors);
          return;
        }
        setRunError(message);
        setRun(previous => (previous && previous.runId === runId ? terminalAgentRunState(previous, 'failed', message) : previous));
      }
    };

    timer = window.setTimeout(() => { void poll(); }, 0);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRunId, available]);

  useEffect(() => () => {
    startSeqRef.current += 1;
    const active = runRef.current;
    if (active && !active.done) {
      void invoke('agent_run_cancel', agentRunCancelPayload(active.runId)).catch(() => {});
    }
  }, []);

  async function beginRun(
    route: AgentRunRoute,
    prompt: string,
    effort: string | undefined,
    submittedDraft: string,
  ) {
    const seq = ++startSeqRef.current;
    setStarting(true);
    setNotice('');
    setRunError('');
    try {
      const { payload, runId } = await startDirectCompletion({
        invoke: (command, args) => invoke(command, args),
        workspaceId,
        route,
        prompt,
        effort,
      });
      if (seq !== startSeqRef.current) return;
      setRun(createAgentRunState(runId));
      setRunPrompt(payload.prompt);
      setRunRouteName(`${route.provider} · ${route.model}`);
      if (draftRef.current === submittedDraft) setDraft('');
    } catch (reason) {
      if (seq !== startSeqRef.current) return;
      setNotice(errorMessage(reason));
    } finally {
      if (seq === startSeqRef.current) setStarting(false);
    }
  }

  useEffect(() => {
    if (!externalBusy && !running && !cancelling) return;
    const interrupt = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (!externalBusy) void cancelRun();
    };
    window.addEventListener('keydown', interrupt);
    return () => window.removeEventListener('keydown', interrupt);
  });

  async function cancelRun() {
    const current = runRef.current;
    if (!available || !current || current.done || cancelling) return;
    setCancelling(true);
    setRunError('');
    try {
      const raw = await invoke<unknown>('agent_run_cancel', agentRunCancelPayload(current.runId));
      setRun(previous => {
        if (!previous || previous.runId !== current.runId) return previous;
        const snapshot = parseAgentRunCancelResult(raw);
        return snapshot && snapshot.runId === previous.runId
          ? applyAgentRunSnapshot(previous, snapshot)
          : terminalAgentRunState(previous, 'cancelled');
      });
    } catch (reason) {
      setRunError(errorMessage(reason));
    } finally {
      setCancelling(false);
    }
  }

  function attach(): Promise<string | undefined> {
    return new Promise(resolve => {
      if (!file.current) { resolve(undefined); return; }
      fileResult.current?.();
      fileResult.current = resolve;
      file.current.click();
    });
  }

  async function readFile(selected?: File) {
    const finish = fileResult.current;
    fileResult.current = null;
    if (!selected || !finish) { finish?.(); return; }
    try {
      if (selected.size > RELAY_MAX_BODY) throw new Error('Choose a text file smaller than 8 KB.');
      const text = await selected.text();
      if (text.includes('\0')) throw new Error('Only text files can be added.');
      contents.current.set(selected.name, text);
      setNotice('');
      finish(selected.name);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not read the file.');
      finish();
    }
  }

  function dictate(): Promise<string | undefined> {
    const Recognition = (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
    if (!Recognition) { setNotice('Voice input is unavailable in this browser.'); return Promise.resolve(undefined); }
    return new Promise(resolve => {
      const session = new Recognition();
      let words = '';
      speech.current = session;
      session.onresult = event => {
        words = Array.from(event.results).filter(result => result.isFinal).map(result => result[0].transcript).join(' ');
      };
      session.onerror = () => setNotice('Microphone access failed. Check browser permissions.');
      session.onend = () => { speech.current = null; resolve(words || undefined); };
      try { session.start(); setNotice(''); }
      catch { speech.current = null; setNotice('Could not start voice input.'); resolve(undefined); }
    });
  }

  function executeSlashCommand(cmdName: string, arg?: string): boolean {
    const target = SLASH_MAP.get(cmdName.trim().toLowerCase());
    if (!target) return false;
    setNotice('');
    if (target.kind === 'nav') {
      onNavigate(target.page);
    } else if (target.kind === 'workbench') {
      onOpenWorkbench?.(target.tab);
    } else if (target.id === 'connect') {
      onOpenConnect?.(arg || undefined);
    } else if (target.id === 'hidebot') {
      onHideBot?.();
    } else if (target.id === 'new') {
      onNewSession?.();
    } else if (target.id === 'clear') {
      onClearSession?.();
    } else if (target.id === 'compact') {
      onCompactSession?.();
    } else if (target.id === 'help') {
      onOpenShortcuts?.();
    } else if (target.id === 'search') {
      onOpenPalette?.();
    }
    return true;
  }

  function applyModelSelection(model: PromptBarModel) {
    const fallback = savedModel ?? DEFAULT_LAST_MODEL;
    const sep = model.key.indexOf('::');
    const prov = sep > 0 ? PREVIEW_PROVIDERS.find(p => p.id === model.key.slice(0, sep)) : undefined;
    const next = selectionFromPromptModel(model, fallback, prov?.label);
    if (next) onPersistModel?.(next);
    if (sep > 0) {
      const provId = model.key.slice(0, sep);
      const modelId = model.key.slice(sep + 2);
      const label = next?.label ?? (prov ? `${prov.label} · ${model.name}` : model.name);
      onEngineSelect?.(provId, modelId, label);
      onModelChange?.(label);
      return;
    }
    onModelChange?.(model.name);
    if (['claude-sub', 'codex-sub', 'gemini-sub', 'opencode-sub'].includes(model.key)) {
      onProviderChange?.(model.key);
    }
  }

  function send(text: string, attachments: string[], model?: PromptBarModel, effort?: string) {
    const modelKey = model?.key;
    const parsedSlash = splitSlashCommand(text);
    if (parsedSlash && !attachments.length && SLASH_MAP.has(parsedSlash.cmd)) {
      executeSlashCommand(parsedSlash.cmd, parsedSlash.rest);
      if (parsedSlash.cmd === '/connect' || !parsedSlash.rest) {
        setDraft('');
        return true;
      }
      // If user supplied follow-up text (e.g. `/browser check this site`), open the target
      // and continue sending the remaining prompt cleanly.
      text = parsedSlash.rest;
    }
    const expanded = expandAtMentions(text);
    const message = [expanded, ...attachments.map(name => contents.current.get(name) ?? '')].filter(Boolean).join('\n');
    const maxBytes = onStartSession ? MAX_AGENT_PROMPT_BYTES : RELAY_MAX_BODY;
    if (new TextEncoder().encode(message).byteLength > maxBytes) {
      setNotice(`The message and attachments exceed the ${Math.round(maxBytes / 1024)} KB limit. Remove a file or shorten the draft.`);
      return false;
    }
    const savedKey = savedModel?.modelKey;
    const routePending = Boolean(!routesLoaded && savedKey && !savedKey.includes('::'));
    if (model && !(routePending && model.key !== savedKey)) {
      const fallback = savedModel ?? DEFAULT_LAST_MODEL;
      const sep = model.key.indexOf('::');
      const prov = sep > 0 ? PREVIEW_PROVIDERS.find(p => p.id === model.key.slice(0, sep)) : undefined;
      const next = selectionFromPromptModel(model, fallback, prov?.label);
      if (next) onPersistModel?.(next);
    }
    const dispatch = resolveComposerDispatch({ modelKey, routes: enabledRoutes, available });
    if (dispatch.kind === 'direct') {
      if (starting || running) return false;
      for (const name of attachments) contents.current.delete(name);
      setNotice('');
      void beginRun(dispatch.route, message, effort, draft);
      return true;
    }
    for (const name of attachments) contents.current.delete(name);
    setNotice('');
    if (onStartSession) {
      onStartSession(message, effort);
      setDraft('');
      return true;
    }
    setDraft(message);
    onNavigate('Recent');
    return true;
  }

  return <div className="kova-prompt">
    <input ref={file} type="file" accept="text/*,.md,.json,.csv,.ts,.tsx,.js,.py,.yaml,.yml" hidden
      onChange={event => { void readFile(event.target.files?.[0]); event.target.value = ''; }} />
    <PromptBar value={draft} onChange={setDraft} placeholder="How can I help you today?"
      sources={sources} commands={visibleCommands} models={promptModels} defaultModel={defaultModelKey ?? savedModel?.modelKey ?? DEFAULT_LAST_MODEL.modelKey}
      busy={running || cancelling || externalBusy}
      onSend={(text, detail) => send(text, detail.attachments, detail.model, detail.effort)}
      onQueue={externalBusy ? (text, detail) => send(text, detail.attachments, detail.model, detail.effort) : undefined}
      onSteer={externalBusy ? (text, detail) => {
        const accepted = send(text, detail.attachments, detail.model, detail.effort);
        if (accepted) onExternalStop?.();
        return accepted;
      } : undefined}
      onCommandSelect={cmd => executeSlashCommand(cmd.name)}
      onStop={() => {
        if (running || cancelling) void cancelRun();
        else onExternalStop?.();
      }}
      onAttach={attach}
      onDetach={name => { contents.current.delete(name); }}
      onDictate={!capabilities || capabilities.voiceInput ? dictate : undefined} onStopDictate={() => speech.current?.stop()}
      onModelChange={applyModelSelection}
      onEffortChange={effort => onEffortChange?.(effort)}
      permissionControl={
        <div className="prompt-bar__perm-wrap" ref={permRef}>
          <button
            type="button"
            className="prompt-bar__perm-btn"
            aria-label="Permission mode"
            aria-haspopup="listbox"
            aria-expanded={permOpen}
            data-mode={permissionMode}
            data-bypass={permissionMode === 'bypass' ? 'true' : undefined}
            onMouseDown={e => e.preventDefault()}
            onClick={() => setPermOpen(v => !v)}
          >
            <span className="prompt-bar__perm-dot" aria-hidden="true" />
            <span>{currentPerm.short}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {permOpen && (
            <div className="prompt-bar__perm-menu" role="listbox" aria-label="Permission modes">
              {PERMISSION_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={opt.id === permissionMode}
                  className="prompt-bar__perm-item"
                  onClick={() => {
                    onPermissionModeChange?.(opt.id);
                    setPermOpen(false);
                  }}
                >
                  <span className="prompt-bar__perm-item-head">
                    <span>{opt.label}</span>
                    {opt.id === permissionMode && <span aria-hidden="true">✓</span>}
                  </span>
                  <span className="prompt-bar__perm-item-desc">{opt.desc}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      }
      background="var(--surface)" color="var(--text)" menuBackground="var(--surface)"
      sparkColor="var(--accent)" sparkBoost={0} width={640} radius={18} maxRows={8}
      morphDuration={180} squash={0.04} tilt={0} pressScale={0.96} />
    <div className="kova-composer-meta">
      <div className="kova-composer-meta-left">
        <span className="kova-meta-chip" style={{ cursor: 'default' }}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M2 20h20" />
          </svg>
          <span>{available ? 'Local' : 'Preview'}</span>
        </span>
        <button
          type="button"
          className="kova-meta-chip"
          disabled={pickingFolder}
          title={activeFolder ? `${activeFolder}${folderTrusted ? '' : ' (not trusted yet)'} — click to change folder` : 'Select project folder'}
          onClick={() => void chooseFolder()}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
          <span>{pickingFolder ? 'Opening…' : activeFolderLabel}</span>
        </button>
      </div>
      <span className="kova-meta-hint">↵ send · ⇧↵ newline</span>
    </div>
    {selectedDirectRoute && (
      <div className="composer-mode-notice" role="status">
        <span>
          <strong>{EXECUTION_MODE_LABEL.direct}</strong> — sends one prompt to the API. Repository tools (read/edit files, run commands) are unavailable.
          {codingPrompt ? ' This looks like a coding request.' : ''}
        </span>
        {toolCapableTarget && (
          <button
            type="button"
            className="composer-run-btn"
            onClick={() => applyModelSelection(toolCapableTarget)}
          >
            Switch to coding tools
          </button>
        )}
      </div>
    )}
    {notice && <p className="composer-notice" role="status">{notice}</p>}
    {modelsStatus && !running && <p className="composer-notice" role="status">{modelsStatus}</p>}
    {starting && <p className="composer-notice" role="status">Starting direct completion…</p>}
    {available && routeLoadError && !running && (
      <p className="composer-notice" role="status">Direct completion routes unavailable ({routeLoadError}).</p>
    )}
    {run && (
      <section className="composer-run" aria-label="Direct completion response" aria-live="polite">
        <div className="composer-run-head">
          <div>
            <span className="composer-run-eyebrow">{EXECUTION_MODE_LABEL.direct}{runRouteName ? ` · ${runRouteName}` : ''}</span>
            <strong>{agentRunStatusLabel(run.status)}</strong>
          </div>
          {!run.done && (
            <button type="button" className="composer-run-btn" disabled={cancelling} onClick={() => void cancelRun()}>
              {cancelling ? 'Cancelling…' : 'Cancel'}
            </button>
          )}
        </div>
        {run.text
          ? <pre className="composer-run-text">{run.text}</pre>
          : !run.done
            ? <p className="composer-run-placeholder">Waiting for streamed tokens…</p>
            : null}
        {(run.error || runError) && <p className="composer-run-error" role="alert">{run.error ?? runError}</p>}
        <div className="composer-run-foot">
          {run.usage ? <span>{formatAgentRunUsage(run.usage)}</span> : <span>Token usage will appear when reported.</span>}
          {run.done && (
            <div className="composer-run-actions">
              {runPrompt && (
                <button type="button" className="composer-run-btn" onClick={() => {
                  setDraft(runPrompt);
                  setRun(null);
                  setRunError('');
                }}>
                  Reuse prompt
                </button>
              )}
              <button type="button" className="composer-run-btn" onClick={() => {
                setRun(null);
                setRunError('');
              }}>
                Dismiss
              </button>
            </div>
          )}
        </div>
      </section>
    )}
  </div>;
}
