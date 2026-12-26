export type MdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'hr' }
  | { kind: 'p'; text: string };

export type KovaUiSpec =
  | {
      type: 'choices';
      title?: string;
      items: { label: string; description?: string; prompt: string }[];
    }
  | {
      type: 'checklist';
      title?: string;
      items: { label: string; done?: boolean }[];
    }
  | {
      type: 'table';
      title?: string;
      columns: string[];
      rows: (string | number)[][];
    }
  | {
      type: 'chart';
      title?: string;
      unit?: string;
      bars: { label: string; value: number }[];
    }
  | {
      type: 'form';
      title?: string;
      submitLabel?: string;
      fields: {
        name: string;
        label: string;
        placeholder?: string;
        type?: 'text' | 'select';
        options?: string[];
      }[];
    }
  | {
      type: 'canvas';
      title: string;
      language?: string;
      content: string;
    };

export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

export function searchActivity(summary = ''): string | null {
  if (!/^(rg|grep)(\s|$)/.test(summary)) return null;
  const args = summary.replace(/^(rg|grep)\s*/, '');
  const words = args.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const query = words.find(word => !word.startsWith('-'));
  if (!query) return 'files';
  return query.replace(/^['"]|['"]$/g, '').replace(/\|/g, ' and ').slice(0, 100);
}

/**
 * Distinct KOVA craft/precision thinking verbs (avoids cliché novelty words).
 */
export const KOVA_THINKING_VERBS = [
  'Charting',
  'Scoping',
  'Mapping',
  'Threading',
  'Drafting',
  'Calibrating',
  'Weighing',
  'Assembling',
  'Aligning',
  'Refining',
  'Resolving',
  'Checking',
] as const;

export function pickThinkingVerb(tick: number): string {
  return KOVA_THINKING_VERBS[Math.abs(tick) % KOVA_THINKING_VERBS.length];
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

export function parseMarkdownBlocks(input: string): MdBlock[] {
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  const isTableStart = (idx: number): boolean =>
    idx + 1 < lines.length && lines[idx].includes('|') && isTableSeparator(lines[idx + 1]);

  const isBlockStart = (idx: number): boolean => {
    const t = lines[idx].trimStart();
    return (
      /^```/.test(t) ||
      /^#{1,4}\s+/.test(t) ||
      /^[-*+]\s+/.test(t) ||
      /^\d+[.)]\s+/.test(t) ||
      /^>\s?/.test(t) ||
      /^(-{3,}|\*{3,}|_{3,})\s*$/.test(t) ||
      isTableStart(idx)
    );
  };

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = raw.trimStart().match(/^```([A-Za-z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trimStart())) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', lang, code: buf.join('\n') });
      continue;
    }

    if (isTableStart(i)) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    const headingMatch = raw.trimStart().match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: headingMatch[1].length as 1 | 2 | 3 | 4,
        text: headingMatch[2],
      });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    if (/^>\s?/.test(raw.trimStart())) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trimStart())) {
        buf.push(lines[i].trimStart().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'quote', text: buf.join('\n') });
      continue;
    }

    if (/^[-*+]\s+/.test(raw.trimStart())) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trimStart())) {
        items.push(lines[i].trimStart().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    if (/^\d+[.)]\s+/.test(raw.trimStart())) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trimStart())) {
        items.push(lines[i].trimStart().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    const pBuf: string[] = [raw];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
      pBuf.push(lines[i]);
      i += 1;
    }
    blocks.push({ kind: 'p', text: pBuf.join('\n') });
  }

  return blocks;
}

/**
 * Separates optional `<think>...</think>` reasoning text from the visible answer.
 */
export function extractThinkingAndText(raw: string): { thinking: string; body: string } {
  const parts: string[] = [];
  let body = raw.replace(/<(think|plan)>([\s\S]*?)<\/\1>/gi, (_match, _tag: string, inner: string) => {
    if (inner.trim()) parts.push(inner.trim());
    return '';
  });
  const open = /<(think|plan)>/i.exec(body);
  if (open) {
    const partial = body.slice(open.index + open[0].length).trim();
    if (partial) parts.push(partial);
    body = body.slice(0, open.index);
  }
  return { thinking: parts.join('\n\n'), body: body.trimStart() };
}

function asStr(v: unknown, max = 300): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

/**
 * Strictly validates a fenced `kova-ui` JSON spec before rendering native React components.
 */
export function parseKovaUiSpec(raw: string): KovaUiSpec | null {
  if (!raw || raw.length > 32_000) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const type = rec.type;
  const title = asStr(rec.title, 120) ?? undefined;

  if (type === 'choices' && Array.isArray(rec.items)) {
    const items = rec.items
      .slice(0, 8)
      .map(it => {
        if (!it || typeof it !== 'object') return null;
        const r = it as Record<string, unknown>;
        const label = asStr(r.label, 80);
        const prompt = asStr(r.prompt, 400) ?? label;
        const description = asStr(r.description, 160) ?? undefined;
        return label && prompt ? { label, description, prompt } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    return items.length > 0 ? { type: 'choices', title, items } : null;
  }

  if (type === 'checklist' && Array.isArray(rec.items)) {
    const items = rec.items
      .slice(0, 20)
      .map(it => {
        if (typeof it === 'string') {
          const label = asStr(it, 180);
          return label ? { label, done: false } : null;
        }
        if (!it || typeof it !== 'object') return null;
        const r = it as Record<string, unknown>;
        const label = asStr(r.label, 180);
        return label ? { label, done: Boolean(r.done) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    return items.length > 0 ? { type: 'checklist', title, items } : null;
  }

  if (type === 'table' && Array.isArray(rec.columns) && Array.isArray(rec.rows)) {
    const columns = rec.columns.slice(0, 12).map(c => asStr(c, 80)).filter((c): c is string => Boolean(c));
    if (!columns.length) return null;
    const rows = rec.rows.slice(0, 60).map(row => {
      if (!Array.isArray(row)) return null;
      return columns.map((_, idx) => {
        const cell = row[idx];
        if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
        return typeof cell === 'string' ? cell.slice(0, 160) : '';
      });
    }).filter((r): r is (string | number)[] => r !== null);
    return { type: 'table', title, columns, rows };
  }

  if (type === 'chart' && Array.isArray(rec.bars)) {
    const bars = rec.bars
      .slice(0, 16)
      .map(b => {
        if (!b || typeof b !== 'object') return null;
        const r = b as Record<string, unknown>;
        const label = asStr(r.label, 60);
        const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null;
        return label && value !== null && value >= 0 ? { label, value } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const unit = asStr(rec.unit, 16) ?? undefined;
    return bars.length > 0 ? { type: 'chart', title, unit, bars } : null;
  }

  if (type === 'form' && Array.isArray(rec.fields)) {
    const fields = rec.fields
      .slice(0, 8)
      .map(f => {
        if (!f || typeof f !== 'object') return null;
        const r = f as Record<string, unknown>;
        const name = asStr(r.name, 48);
        const label = asStr(r.label, 80);
        if (!name || !label) return null;
        const placeholder = asStr(r.placeholder, 100) ?? undefined;
        const fType = r.type === 'select' ? 'select' : 'text';
        const options = Array.isArray(r.options)
          ? r.options.slice(0, 12).map(o => asStr(o, 60)).filter((o): o is string => Boolean(o))
          : undefined;
        return { name, label, placeholder, type: fType as 'text' | 'select', options };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const submitLabel = asStr(rec.submitLabel, 40) ?? undefined;
    return fields.length > 0 ? { type: 'form', title, submitLabel, fields } : null;
  }

  if (type === 'canvas' && typeof rec.content === 'string') {
    const content = rec.content.slice(0, 100_000);
    const canvasTitle = title ?? 'Interactive Kit';
    const language = asStr(rec.language, 24) ?? 'markdown';
    return content.trim() ? { type: 'canvas', title: canvasTitle, language, content } : null;
  }

  return null;
}

/**
 * Generates up to 3 concise follow-up suggestion chips tailored to the finished turn.
 */
export function suggestFollowUps(prompt: string, output: string): string[] {
  const text = `${prompt}\n${output}`.toLowerCase();
  const hasCode = output.includes('```');
  const suggestions: string[] = [];

  if (hasCode) {
    suggestions.push('Write unit tests for this');
    suggestions.push('Explain how this works step by step');
  } else if (/diff|bug|error|fix|fail/.test(text)) {
    suggestions.push('Show the exact patch to fix it');
    suggestions.push('List edge cases to verify');
  } else if (/compare|vs|option|choose|plan/.test(text)) {
    suggestions.push('Compare these in a clean table');
    suggestions.push('Recommend the simplest path');
  } else {
    suggestions.push('Give me a concrete example');
    suggestions.push('Summarize this as a checklist');
  }

  suggestions.push('Turn this into a Canvas doc');
  return suggestions.slice(0, 3);
}

/**
 * Lightweight line-level LCS diff for the Kits Canvas Diff view.
 */
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n?/g, '\n').split('\n');
  const b = after.replace(/\r\n?/g, '\n').split('\n');
  if (a.length * b.length > 40_000) {
    const out: DiffLine[] = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) {
      if (a[i] === b[i]) out.push({ kind: 'same', text: a[i] ?? '' });
      else {
        if (i < a.length) out.push({ kind: 'del', text: a[i] });
        if (i < b.length) out.push({ kind: 'add', text: b[i] });
      }
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'del', text: a[i] });
      i += 1;
    } else {
      out.push({ kind: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < m) out.push({ kind: 'del', text: a[i++] });
  while (j < n) out.push({ kind: 'add', text: b[j++] });
  return out;
}
