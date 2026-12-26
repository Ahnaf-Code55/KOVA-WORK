import { safeGetItem, safeSetItem } from './storage.ts';

export const SYSTEM_PROMPT_KEY = 'kova.systemPrompt.v1';
export const MAX_PROMPT_PART_CHARS = 16_000;

export const DEFAULT_SYSTEM_PROMPT =
  'You are KOVA, a conversational assistant and coding agent inside Kova Work. Reply naturally to greetings and ordinary questions. Use the available tools when the request needs them.\n' +
  '- Live info: for weather, temperature, news, prices, sports, docs, changelogs, or URLs, use web_search or web_fetch when available and useful. Explain any limits honestly.\n' +
  '- Code changes: read files before editing, keep edits minimal and idiomatic, avoid unrelated refactors or unrequested dependencies, and run relevant tests/checks before claiming done.\n' +
  '- Honesty & stops: never invent file contents, URLs, search results, or tool outputs. If a tool is blocked or fails repeatedly, stop retrying and explain the exact error or what is needed (e.g., a Search API key in Connectors).\n' +
  '- Style: concise, direct, grounded in tool output. Be honest about the underlying model you are running.';

export interface SystemPromptConfig {
  customEnabled: boolean;
  customPrompt: string;
  mdEnabled: boolean;
  mdFilename: string;
  mdPrompt: string;
}

export function defaultSystemPromptConfig(): SystemPromptConfig {
  return {
    customEnabled: false,
    customPrompt: DEFAULT_SYSTEM_PROMPT,
    mdEnabled: true,
    mdFilename: '',
    mdPrompt: '',
  };
}

function clampText(raw: unknown, max = MAX_PROMPT_PART_CHARS): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\0/g, '').slice(0, max);
}

export function normalizeSystemPromptConfig(raw: unknown): SystemPromptConfig {
  const base = defaultSystemPromptConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const r = raw as Record<string, unknown>;
  const customPrompt = clampText(r.customPrompt);
  return {
    customEnabled: Boolean(r.customEnabled),
    customPrompt: customPrompt || DEFAULT_SYSTEM_PROMPT,
    mdEnabled: r.mdEnabled === undefined ? true : Boolean(r.mdEnabled),
    mdFilename: (clampText(r.mdFilename, 120).split(/[/\\]/).pop() ?? '').trim(),
    mdPrompt: clampText(r.mdPrompt),
  };
}

export function loadSystemPromptConfig(): SystemPromptConfig {
  try {
    const raw = safeGetItem(SYSTEM_PROMPT_KEY);
    if (!raw) return defaultSystemPromptConfig();
    return normalizeSystemPromptConfig(JSON.parse(raw));
  } catch {
    return defaultSystemPromptConfig();
  }
}

export function saveSystemPromptConfig(cfg: SystemPromptConfig): void {
  const clean = normalizeSystemPromptConfig(cfg);
  safeSetItem(SYSTEM_PROMPT_KEY, JSON.stringify(clean));
}

export function isAllowedPromptFile(name: string): boolean {
  return /\.(md|markdown|txt)$/i.test(name.trim());
}

/**
 * Combines custom system prompt and optional loaded `.md` instructions for `engine_run_start`.
 * Returns `null` when both overrides are disabled/empty so Rust uses its built-in default.
 */
export function composeSystemPrompt(cfg: SystemPromptConfig): string | null {
  const parts: string[] = [];
  if (cfg.customEnabled && cfg.customPrompt.trim()) {
    parts.push(cfg.customPrompt.replace(/\0/g, '').trim().slice(0, MAX_PROMPT_PART_CHARS));
  } else if (cfg.mdEnabled && cfg.mdPrompt.trim()) {
    parts.push(DEFAULT_SYSTEM_PROMPT);
  }
  if (cfg.mdEnabled && cfg.mdPrompt.trim()) {
    const header = cfg.mdFilename ? `# Project instructions (${cfg.mdFilename})` : '# Project instructions';
    parts.push(`${header}\n\n${cfg.mdPrompt.replace(/\0/g, '').trim().slice(0, MAX_PROMPT_PART_CHARS)}`);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}
