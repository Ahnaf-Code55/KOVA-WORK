'use client';

import React, {
  isValidElement,
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction
} from 'react';
import { animate, useMotionValue, useMotionValueEvent, useReducedMotion } from 'motion/react';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  Attachment01Icon,
  Calendar03Icon,
  Cancel01Icon,
  ChartLineData01Icon,
  File02Icon,
  Globe02Icon,
  Mail01Icon,
  Mic01Icon,
  PlusSignIcon,
  Tick02Icon
} from '@hugeicons/core-free-icons';
import { parsePromptToken, type PromptToken } from '../promptTokens';
import { safeGetItem, safeSetItem } from '../storage';
import './PromptBar.css';

export interface PromptBarSource {
  key: string;
  name: string;
  description?: string;
  icon?: ReactNode | IconSvgElement;
  attach?: boolean;
}

export interface PromptBarCommand {
  key: string;
  name: string;
  description?: string;
}

export interface PromptBarModel {
  key: string;
  name: string;
  tag?: string;
  group?: string;
  tier?: string;
  free?: boolean;
  efforts?: string[];
  /** Whether this choice can use repository tools or is direct completion only. */
  execution?: 'direct' | 'tools';
  icon?: ReactNode | IconSvgElement;
}

export interface PromptBarSendDetail {
  attachments: string[];
  model?: PromptBarModel;
  effort?: string;
}

export interface PromptBarProps {
  value?: string;
  onChange?: (value: string) => void;
  onStopDictate?: () => void;
  placeholder?: string;
  sources?: PromptBarSource[];
  commands?: PromptBarCommand[];
  models?: PromptBarModel[];
  defaultModel?: string;
  efforts?: string[];
  defaultEffort?: string;
  permissionControl?: ReactNode;
  onModelChange?: (model: PromptBarModel) => void;
  onEffortChange?: (effort: string) => void;
  busy?: boolean;
  onSend?: (text: string, detail: PromptBarSendDetail) => void | boolean;
  onCommandSelect?: (command: PromptBarCommand) => boolean | void;
  onStop?: () => void;
  onQueue?: (text: string, detail: PromptBarSendDetail) => boolean;
  onSteer?: (text: string, detail: PromptBarSendDetail) => boolean;
  onAttach?: () => string | string[] | void | Promise<string | string[] | void>;
  onDetach?: (file: string) => void;
  onDictate?: () => string | void | Promise<string | void>;
  background?: string;
  color?: string;
  menuBackground?: string;
  sparkColor?: string;
  sparkBoost?: number;
  width?: number;
  radius?: number;
  maxRows?: number;
  morphDuration?: number;
  squash?: number;
  tilt?: number;
  pressScale?: number;
  className?: string;
}

type Row = {
  key: string;
  name: string;
  description?: string;
  tag?: string;
  group?: string;
  tier?: string;
  free?: boolean;
  execution?: 'direct' | 'tools';
  icon?: ReactNode | IconSvgElement;
  attach?: boolean;
};
type Token = PromptToken;
type Latest = Pick<PromptBarProps, 'onSend' | 'onCommandSelect' | 'onStop' | 'onAttach' | 'onDetach' | 'onDictate' | 'onModelChange' | 'onEffortChange'>;

interface SendGlyphProps {
  busy: boolean;
  morphDuration: number;
  squash: number;
  tilt: number;
}

const ARROW_UP = [12, 4, 19, 11, 12.35, 4.35, 12.35, 20, 11.65, 20, 11.65, 4.35, 5, 11];
const SQUARE = [12, 6, 18, 6, 18, 12, 18, 18, 6, 18, 6, 12, 6, 6];
const EASE_IN_OUT: [number, number, number, number] = [0.77, 0, 0.175, 1];
const LINE = 22;
const LIGHT_DURATION = 340;

const DEFAULT_SOURCES: PromptBarSource[] = [
  {
    key: 'files',
    name: 'Photos & files',
    description: 'Upload from this device',
    icon: Attachment01Icon,
    attach: true
  },
  { key: 'web', name: 'Web search', description: 'Live results', icon: Globe02Icon },
  { key: 'sales', name: 'Sales data', description: 'Revenue and churn', icon: ChartLineData01Icon },
  { key: 'docs', name: 'Documents', description: 'Specs, notes, briefs', icon: File02Icon },
  { key: 'mail', name: 'Mail', description: 'Read and draft mail', icon: Mail01Icon },
  { key: 'calendar', name: 'Calendar', description: 'Events and availability', icon: Calendar03Icon }
];
const DEFAULT_COMMANDS: PromptBarCommand[] = [
  { key: 'summarize', name: '/summarize', description: 'Digest the thread so far' },
  { key: 'compare', name: '/compare', description: 'Two options side by side' },
  { key: 'draft', name: '/draft', description: 'Write a first version' },
  { key: 'explain', name: '/explain', description: 'A plain-language walkthrough' },
  { key: 'tasks', name: '/tasks', description: 'Turn this into a to-do list' }
];
const DEFAULT_MODELS: PromptBarModel[] = [
  { key: 'nova-3', name: 'Nova 3', tag: 'Flagship' },
  { key: 'nova-mini', name: 'Nova Mini', tag: 'Fast' },
  { key: 'nova-2', name: 'Nova 2', tag: 'Legacy' }
];
const DEFAULT_EFFORTS: string[] = [];

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const pathAt = (a: number[], b: number[], t: number) => {
  let d = '';
  for (let i = 0; i < a.length; i += 2) {
    d += `${i ? 'L' : 'M'}${mix(a[i], b[i], t).toFixed(2)} ${mix(a[i + 1], b[i + 1], t).toFixed(2)}`;
  }
  return `${d}Z`;
};

const renderIcon = (icon: ReactNode | IconSvgElement, size: number) =>
  isValidElement(icon) ? icon : <HugeiconsIcon icon={icon as IconSvgElement} size={size} strokeWidth={1.8} />;

const VERTEX = `#version 300 es
out vec2 uv;
void main(){
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 uv;
uniform float time;
uniform float power;
uniform vec3 accent;
out vec4 fragColor;

float grain(vec2 p) {
  return fract(52.982 * fract(dot(p, vec2(0.06711,0.00584))));
}

void main(){
  float t = time * 0.75;
  float x = uv.x;
  float y = uv.y;
  float edge = pow(abs(x * 2.0 - 1.0), 3.0);
  float z = y / (0.27 + edge * 0.5 + power * 0.10);
  float flute = fract(uv.x * 64.0 + y * (2.9 * x - 1.45)) - 0.5;
  float lens = flute / sqrt(0.35 - flute * flute);
  float a = x * 7.0 + 1.25 * sin(x * 3.2 + t) + 0.15 * lens;
  float v = z * 2.3 - a - 0.95 * sin(1.7 * a - t - z) + sin(t) * 2.2;
  float f = 0.5 + 0.5 * cos(v * 2.0);
  float shine = pow(f, 7.0) * (0.4 + 0.3 * cos(a + 1.6 * t));
  float light = 0.23 + f * 0.72 + shine + 0.085 * lens;
  light *= exp(-z * 1.72) * (1.4 + power * 0.84);
  float bloom = smoothstep(0.64, 2.1, light);
  vec3 c = mix(accent * vec3(0.58,0.32,0.9), accent, smoothstep(0.0,0.6,light));
  c = mix(c, vec3(0.88,0.82,1.0), bloom);
  float alpha = (1.0 - exp(-light * 1.35)) * (1.0 - smoothstep(0.18, 0.79, y));
  alpha *= 1.0 - 0.56 * smoothstep(0.055, 0.25, y);
  alpha += (grain(gl_FragCoord.xy)-0.5) * 0.12 * smoothstep(0.0,0.18,alpha);
  fragColor = vec4(c, clamp(alpha,0.0,1.0));
}`;

function SendGlyph({ busy, morphDuration, squash, tilt }: SendGlyphProps) {
  const reduce = useReducedMotion();
  const svgRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);
  const dir = useRef(busy ? 1 : -1);
  const t = useMotionValue(busy ? 1 : 0);

  useEffect(() => {
    const target = busy ? 1 : 0;
    dir.current = busy ? 1 : -1;
    if (t.get() === target) return undefined;
    const controls = animate(
      t,
      target,
      reduce ? { duration: 0 } : { duration: morphDuration / 1000, ease: EASE_IN_OUT }
    );
    return () => controls.stop();
  }, [busy, morphDuration, reduce, t]);

  useMotionValueEvent(t, 'change', v => {
    pathRef.current?.setAttribute('d', pathAt(ARROW_UP, SQUARE, v));
    const goo = reduce ? 0 : Math.sin(v * Math.PI);
    const sx = 1 - squash * goo;
    if (svgRef.current) {
      svgRef.current.style.transform = goo ? `rotate(${dir.current * tilt * goo}deg) scale(${sx}, ${1 / sx})` : '';
    }
  });

  return (
    <svg
      ref={svgRef}
      className="prompt-bar__glyph"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    >
      <path ref={pathRef} d={pathAt(ARROW_UP, SQUARE, t.get())} />
    </svg>
  );
}

const PromptBar: React.FC<PromptBarProps> = ({
  value,
  onChange,
  onStopDictate,
  placeholder = 'Ask anything',
  sources = DEFAULT_SOURCES,
  commands = DEFAULT_COMMANDS,
  models = DEFAULT_MODELS,
  defaultModel = '',
  efforts: fallbackEfforts = DEFAULT_EFFORTS,
  defaultEffort = '',
  permissionControl,
  onModelChange,
  onEffortChange,
  busy = false,
  onSend,
  onCommandSelect,
  onStop,
  onQueue,
  onSteer,
  onAttach,
  onDetach,
  onDictate,
  background = '#19191b',
  color = '#fafafa',
  menuBackground = '#19191b',
  sparkColor = '#905bff',
  sparkBoost = 1,
  width = 448,
  radius = 22,
  maxRows = 5,
  morphDuration = 240,
  squash = 0.12,
  tilt = 8,
  pressScale = 0.96,
  className = ''
}) => {
  const reduce = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const glowRef = useRef<HTMLSpanElement>(null);
  const lightRef = useRef<HTMLCanvasElement>(null);
  const charge = useRef(0);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const lastOpen = useRef<string | null>(null);
  const dictation = useRef(0);
  const latest = useRef<Latest>({});
  latest.current = { onSend, onCommandSelect, onStop, onAttach, onDetach, onDictate, onModelChange, onEffortChange };

  const [localDraft, setLocalDraft] = useState('');
  const draft = value ?? localDraft;
  const setDraft = (next: SetStateAction<string>) => {
    const text = typeof next === 'function' ? next(draft) : next;
    if (onChange) onChange(text);
    else setLocalDraft(text);
  };
  const [attachments, setAttachments] = useState<string[]>([]);
  const [modelKey, setModelKey] = useState(defaultModel);
  useEffect(() => {
    if (defaultModel) setModelKey(defaultModel);
  }, [defaultModel]);
  const [plusOpen, setPlusOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [recentModelKeys, setRecentModelKeys] = useState<string[]>(() => {
    try {
      const raw = safeGetItem('kova-recent-models');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 4) : [];
    } catch {
      return [];
    }
  });
  const [effortOpen, setEffortOpen] = useState(false);
  const model = models.find(m => m.key === modelKey) ?? models[0];
  const efforts = model?.efforts ?? fallbackEfforts;
  const [selection, setEffortIndex] = useState<{ key: string; index: number } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [listening, setListening] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const [effortDir, setEffortDir] = useState<'up' | 'down'>('up');
  const fieldRef = useRef<HTMLDivElement>(null);
  const sendTimer = useRef<number | null>(null);
  const pulseTimer = useRef<number | null>(null);

  const triggerPulse = useCallback(() => {
    const el = fieldRef.current;
    if (!el || reduce) return;
    el.removeAttribute('data-pulse');
    void el.offsetWidth;
    el.setAttribute('data-pulse', '');
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => {
      el.removeAttribute('data-pulse');
    }, 520);
  }, [reduce]);

  useEffect(() => () => {
    if (sendTimer.current) window.clearTimeout(sendTimer.current);
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
  }, []);

  const menuId = useId();
  const token = dismissed || modelOpen || effortOpen ? null : parsePromptToken(draft, caret);
  const open = plusOpen
    ? 'at'
    : (token?.kind ?? (modelOpen ? 'model' : effortOpen && efforts.length ? 'effort' : null));
  const query = plusOpen ? '' : (token?.query ?? '');
  const list = useMemo<Row[]>(() => {
    if (open === 'at') return sources.filter(s => s.name.toLowerCase().includes(query));
    if (open === 'slash') return commands.filter(c => c.name.replace(/^\//, '').toLowerCase().startsWith(query));
    if (open === 'model') {
      const q = modelSearch.trim().toLowerCase();
      if (!q) return models;
      return models.filter(m =>
        m.name.toLowerCase().includes(q)
        || (m.group ?? '').toLowerCase().includes(q)
        || (m.tag ?? '').toLowerCase().includes(q)
        || (m.tier ?? '').toLowerCase().includes(q)
        || (m.execution === 'direct' ? 'direct completion no tools' : 'coding tools').includes(q)
        || m.key.toLowerCase().includes(q)
      );
    }
    return [];
  }, [open, query, modelSearch, sources, commands, models]);

  const modelGroups = useMemo(() => {
    if (open !== 'model') return [];
    const groups: Array<{ label: string; rows: Array<{ row: Row; flatIndex: number }> }> = [];
    const q = modelSearch.trim();
    if (!q && recentModelKeys.length > 0) {
      const recentRows = recentModelKeys
        .map(k => models.find(m => m.key === k))
        .filter((m): m is PromptBarModel => Boolean(m));
      if (recentRows.length > 0) {
        groups.push({
          label: 'Recent',
          rows: recentRows.map((row, idx) => ({ row, flatIndex: idx })),
        });
      }
    }
    const byGroup = new Map<string, Row[]>();
    for (const m of list) {
      const label = m.group?.trim() || 'Models';
      const bucket = byGroup.get(label);
      if (bucket) bucket.push(m);
      else byGroup.set(label, [m]);
    }
    let idx = 0;
    for (const [label, rows] of byGroup) {
      groups.push({
        label,
        rows: rows.map(row => ({ row, flatIndex: idx++ })),
      });
    }
    return groups;
  }, [open, modelSearch, recentModelKeys, models, list]);
  const cursor = Math.min(active, Math.max(0, list.length - 1));
  const canSend = draft.trim().length > 0 || attachments.length > 0;
  const armed = busy || canSend;
  const effortIndex = Math.min(selection?.key === model?.key ? selection.index : Math.max(0, efforts.indexOf(defaultEffort)), Math.max(0, efforts.length - 1));
  const level = efforts[effortIndex] ?? '';
  const fraction = effortIndex / Math.max(1, efforts.length - 1);
  const maxed = efforts.length > 1 && effortIndex === efforts.length - 1;

  const [illuminated, setIlluminated] = useState(maxed);
  useEffect(() => {
    if (illuminated === maxed) return;
    if (maxed || reduce) {
      setIlluminated(maxed);
      return;
    }
    const timer = setTimeout(() => setIlluminated(false), LIGHT_DURATION);
    return () => clearTimeout(timer);
  }, [illuminated, maxed, reduce]);

  const focusInput = () => inputRef.current?.focus({ preventScroll: true });
  const closeMenus = useCallback(() => {
    setPlusOpen(false);
    setModelOpen(false);
    setEffortOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (open === 'effort') {
      rootRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
      return;
    }
    const glow = glowRef.current;
    if (!glow || !open) return;
    rowRefs.current.length = list.length;
    const row = rowRefs.current[cursor];
    if (!row) {
      glow.style.opacity = '0';
      return;
    }
    const fresh = lastOpen.current !== open;
    lastOpen.current = open;
    if (fresh) glow.style.transition = 'none';
    const menu = row.parentElement;
    if (menu) {
      if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
      if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
        menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
    }
    glow.style.top = `${row.offsetTop}px`;
    glow.style.height = `${row.offsetHeight}px`;
    glow.style.opacity = '1';
    if (fresh) {
      void glow.offsetHeight;
      glow.style.transition = '';
    }
  }, [open, cursor, list]);
  useLayoutEffect(() => {
    if (open !== 'model') return;
    rowRefs.current.length = list.length;
    rowRefs.current[cursor]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, cursor, list]);
  useEffect(() => {
    if (!open) lastOpen.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: globalThis.PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        closeMenus();
        setDismissed(true);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, closeMenus]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '0px';
    const max = LINE * maxRows;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [draft, maxRows]);

  useEffect(
    () => () => {
      dictation.current += 1;
    },
    []
  );

  useEffect(() => {
    const canvas = lightRef.current;
    if (!canvas || !illuminated || sparkBoost <= 0) return;
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, depth: false });
    if (!gl) return;
    const still = reduce || sparkBoost <= 0;
    let frame = 0;
    let last = 0;
    let t = 0;
    let energy = 0;
    let visible = false;
    let program: WebGLProgram | null = null;
    let time: WebGLUniformLocation | null = null;
    let power: WebGLUniformLocation | null = null;
    charge.current = still ? 0 : 1;

    const draw = (now: number) => {
      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0;
      last = now;
      charge.current *= Math.exp(-3.2 * dt);
      energy += (charge.current - energy) * (1 - Math.exp(-12 * dt));
      t += dt * (0.52 + energy * 0.82);
      gl.uniform1f(time, t);
      gl.uniform1f(power, energy);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!still && (charge.current > 0.005 || energy > 0.005)) {
        frame = requestAnimationFrame(draw);
      }
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (visible && program) draw(performance.now());
    };
    const init = () => {
      const next = gl.createProgram();
      if (!next) return;
      const attach = (type: number, source: string) => {
        const shader = gl.createShader(type);
        if (!shader) return;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(next, shader);
        gl.deleteShader(shader);
      };
      attach(gl.VERTEX_SHADER, VERTEX);
      attach(gl.FRAGMENT_SHADER, FRAGMENT);
      gl.linkProgram(next);
      if (!gl.getProgramParameter(next, gl.LINK_STATUS)) {
        gl.deleteProgram(next);
        return;
      }
      program = next;
      gl.useProgram(program);
      time = gl.getUniformLocation(program, 'time');
      power = gl.getUniformLocation(program, 'power');
      const rgb = getComputedStyle(canvas).color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      const [r, g, b] = rgb ? rgb.slice(1).map(Number) : [144, 91, 255];
      gl.uniform3f(gl.getUniformLocation(program, 'accent'), r / 255, g / 255, b / 255);
      sync();
    };
    const lost = (event: Event) => {
      event.preventDefault();
      cancelAnimationFrame(frame);
      program = null;
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', init);
    init();
    return () => {
      observer.disconnect();
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', init);
      cancelAnimationFrame(frame);
      gl.useProgram(null);
      gl.deleteProgram(program);
    };
  }, [illuminated, reduce, sparkBoost, sparkColor]);

  const setEffort = (i: number) => {
    const next = Math.max(0, Math.min(efforts.length - 1, i));
    if (next === effortIndex) return;
    setEffortDir(next > effortIndex ? 'up' : 'down');
    setEffortIndex({ key: model?.key ?? '', index: next });
    triggerPulse();
    latest.current.onEffortChange?.(efforts[next]);
  };
  const effortFromPointer = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const k = (e.clientX - rect.left - 14) / Math.max(1, rect.width - 28);
    const position = efforts.length > 1 ? Math.min(1, Math.max(0, k)) : 0;
    e.currentTarget.style.setProperty('--pb-drag', String(position));
    setEffort(Math.round(position * (efforts.length - 1)));
  };
  const onEffortKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (step) {
      e.preventDefault();
      setEffort(effortIndex + step);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setEffort(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setEffort(efforts.length - 1);
    } else if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setDismissed(true);
      setEffortOpen(false);
      focusInput();
    }
  };

  const pick = (row: Row, autocompleteOnly = false) => {
    if (open === 'model') {
      setModelKey(row.key);
      setModelOpen(false);
      setModelSearch('');
      setRecentModelKeys(prev => {
        const next = [row.key, ...prev.filter(k => k !== row.key)].slice(0, 4);
        safeSetItem('kova-recent-models', JSON.stringify(next));
        return next;
      });
      triggerPulse();
      const chosen = models.find(m => m.key === row.key);
      if (chosen) latest.current.onModelChange?.(chosen);
      focusInput();
      return;
    }
    const head = token ? draft.slice(0, token.start) : draft;
    const tail = token ? draft.slice(token.end) : '';
    if (open === 'slash' && !autocompleteOnly && latest.current.onCommandSelect?.(row)) {
      const cleaned = `${head}${tail}`.replace(/\s{2,}/g, ' ').trim();
      setDraft(cleaned);
      setCaret(null);
      setPlusOpen(false);
      setDismissed(true);
      triggerPulse();
      focusInput();
      return;
    }
    if (row.attach) {
      setDraft(`${head}${tail}`);
      setCaret(head.length);
      Promise.resolve(latest.current.onAttach?.()).then(files => {
        if (!files) return;
        setAttachments(a => [...a, ...(Array.isArray(files) ? files : [files])]);
        triggerPulse();
      });
    } else if (open === 'at') {
      const inserted = `@${row.name} `;
      setDraft(`${head}${inserted}${tail}`);
      setCaret(head.length + inserted.length);
      triggerPulse();
    } else {
      const inserted = `${row.name} `;
      setDraft(`${head}${inserted}${tail}`);
      setCaret(head.length + inserted.length);
      triggerPulse();
    }
    setPlusOpen(false);
    setDismissed(false);
    focusInput();
  };

  const send = () => {
    if (!canSend) return;
    const submit = busy ? onQueue : latest.current.onSend;
    if (!submit || submit(draft.trim(), { attachments, model, effort: level }) === false) return;
    if (!reduce) {
      setSending(true);
      if (sendTimer.current) window.clearTimeout(sendTimer.current);
      sendTimer.current = window.setTimeout(() => setSending(false), 420);
      triggerPulse();
    }
    if (value === undefined) setDraft('');
    setAttachments([]);
    setDismissed(false);
    closeMenus();
    focusInput();
  };

  const toggleListen = () => {
    closeMenus();
    setDismissed(true);
    if (listening) {
      if (onStopDictate) onStopDictate();
      else dictation.current += 1;
      setListening(false);
      return;
    }
    const seq = ++dictation.current;
    setListening(true);
    Promise.resolve(latest.current.onDictate?.()).then(
      text => {
        if (seq !== dictation.current) return;
        setListening(false);
        if (text) setDraft(d => (d.trim() ? `${d.trimEnd()} ${text}` : text));
        focusInput();
      },
      () => {
        if (seq === dictation.current) setListening(false);
      }
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (open && list.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((cursor + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        pick(list[cursor], e.key === 'Tab');
        return;
      }
    }
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setDismissed(true);
        closeMenus();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !armed) return;
    setPressed(true);
  };
  const up = () => setPressed(false);

  return (
    <div
      ref={rootRef}
      onFocus={() => setFocused(true)}
      onBlur={e => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
          closeMenus();
          setDismissed(true);
        }
        if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget)) {
          setFocused(false);
        }
      }}
      className={`prompt-bar${className ? ` ${className}` : ''}`}
      data-busy={busy ? '' : undefined}
      data-focused={focused || open ? '' : undefined}
      data-sending={sending ? '' : undefined}
      data-listening={listening ? '' : undefined}
      data-armed={armed ? '' : undefined}
      style={
        {
          '--pb-bg': background,
          '--pb-ink': color,
          '--pb-menu': menuBackground,
          '--pb-w': `${width}px`,
          '--pb-radius': `${radius}px`,
          '--pb-spark': sparkColor,
          '--pb-accent': maxed ? 'color-mix(in srgb, var(--pb-spark) 62%, var(--pb-ink))' : color,
          '--pb-fade': `${LIGHT_DURATION}ms cubic-bezier(0.32, 0, 0.18, 1)`,
          '--pb-fill':
            'linear-gradient(110deg, color-mix(in srgb, var(--pb-spark) 72%, #221153), var(--pb-spark) 40%, color-mix(in srgb, var(--pb-spark) 75%, white) 60%, var(--pb-spark) 75%, color-mix(in srgb, var(--pb-spark) 68%, #221153))',
          '--pb-press': pressScale
        } as CSSProperties
      }
    >
      {open ? (
        <div
          className="prompt-bar__menu"
          key={open}
          id={menuId}
          role={open === 'effort' ? 'dialog' : list.length ? 'listbox' : 'status'}
          aria-label={
            open === 'at' ? 'Sources' : open === 'slash' ? 'Commands' : open === 'model' ? 'Models' : 'Effort'
          }
          data-kind={open}
        >
          {open === 'effort' ? (
            <>
              <div className="prompt-bar__level" data-dir={effortDir}>
                <span key={level}>{level}</span>
              </div>
              <div
                className="prompt-bar__effort-track"
                role="slider"
                tabIndex={0}
                aria-label="Reasoning effort"
                aria-valuemin={0}
                aria-valuemax={efforts.length - 1}
                aria-valuenow={effortIndex}
                aria-valuetext={level}
                style={{ '--pb-position': `var(--pb-drag, ${fraction})` } as CSSProperties}
                onPointerDown={e => {
                  if (e.button !== 0 || !e.isPrimary) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  e.currentTarget.focus({ preventScroll: true });
                  effortFromPointer(e);
                }}
                onPointerMove={e => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) effortFromPointer(e);
                }}
                onLostPointerCapture={e => e.currentTarget.style.removeProperty('--pb-drag')}
                onKeyDown={onEffortKey}
              >
                <span className="prompt-bar__rail">
                  <span className="prompt-bar__fill">
                    <span className="prompt-bar__tint" data-max={maxed ? '' : undefined} />
                  </span>
                  {efforts.map((label, i) => (
                    <span
                      key={label}
                      className="prompt-bar__tick"
                      data-on={i <= effortIndex ? '' : undefined}
                      style={{ left: (100 * i) / Math.max(1, efforts.length - 1) + '%' }}
                    />
                  ))}
                  <span className="prompt-bar__thumb" />
                </span>
              </div>
            </>
          ) : open === 'model' ? (
            <div className="prompt-bar__model-panel">
              <div className="prompt-bar__search-wrap">
                <input
                  type="text"
                  className="prompt-bar__search"
                  placeholder="Search models"
                  aria-label="Search models"
                  aria-activedescendant={list.length > 0 ? `${menuId}-${cursor}` : undefined}
                  autoFocus
                  value={modelSearch}
                  onChange={e => { setModelSearch(e.target.value); setActive(0); }}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setModelOpen(false);
                      setModelSearch('');
                      focusInput();
                    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.length > 0) {
                      e.preventDefault();
                      e.stopPropagation();
                      setActive((cursor + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length);
                    } else if (e.key === 'Enter' && list.length > 0) {
                      e.preventDefault();
                      e.stopPropagation();
                      pick(list[cursor]);
                    } else {
                      e.stopPropagation();
                    }
                  }}
                />
              </div>
              <div className="prompt-bar__model-scroll">
                {modelGroups.map(group => (
                  <div key={group.label} className="prompt-bar__group">
                    <div className="prompt-bar__group-label">{group.label}</div>
                    {group.rows.map(({ row, flatIndex }) => {
                      const activeRow = row.key === model?.key;
                      const isMainGroup = group.label !== 'Recent';
                      const isCursorRow = isMainGroup && flatIndex === cursor;
                      const glyph = (row.group ?? row.name).trim().charAt(0).toUpperCase() || 'K';
                      return (
                        <button
                          key={`${group.label}-${row.key}`}
                          ref={isMainGroup ? el => { rowRefs.current[flatIndex] = el; } : undefined}
                          id={isMainGroup ? `${menuId}-${flatIndex}` : undefined}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isMainGroup ? isCursorRow : activeRow}
                          className="prompt-bar__row prompt-bar__model-row"
                          data-current={isCursorRow ? '' : undefined}
                          onMouseDown={e => e.preventDefault()}
                          onPointerMove={e => {
                            if (isMainGroup && e.pointerType === 'mouse') setActive(flatIndex);
                          }}
                          onClick={() => pick(row)}
                        >
                          <span className="prompt-bar__model-glyph" aria-hidden="true">
                            {row.icon ? renderIcon(row.icon, 13) : glyph}
                          </span>
                          <span className="prompt-bar__row-name">{row.name}</span>
                          {row.execution ? (
                            <span className="prompt-bar__row-mode" data-mode={row.execution}>
                              {row.execution === 'direct' ? 'Direct completion · no tools' : 'Coding tools'}
                            </span>
                          ) : null}
                          {row.tier ? <span className="prompt-bar__row-tier">{row.tier}</span> : null}
                          {row.free ? <span className="prompt-bar__row-free">Free</span> : null}
                          {!row.tier && !row.free && row.tag ? <span className="prompt-bar__row-tier">{row.tag}</span> : null}
                          <span className="prompt-bar__row-check" data-on={activeRow ? '' : undefined}>
                            <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.5} />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
                {list.length === 0 ? <div className="prompt-bar__empty">No models match “{modelSearch}”</div> : null}
              </div>
            </div>
          ) : (
            <>
              <span ref={glowRef} className="prompt-bar__glow" aria-hidden="true" />
              {list.map((row, i) => (
                <button
                  key={row.key}
                  ref={el => {
                    rowRefs.current[i] = el;
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={`${menuId}-${i}`}
                  aria-selected={i === cursor}
                  className="prompt-bar__row"
                  style={{ '--pb-i': Math.min(i, 8) } as CSSProperties}
                  onMouseDown={e => e.preventDefault()}
                  onPointerMove={e => {
                    if (e.pointerType === 'mouse') setActive(i);
                  }}
                  onClick={() => pick(row)}
                >
                  {open === 'at' ? <span className="prompt-bar__row-icon">{renderIcon(row.icon, 15)}</span> : null}
                  <span className="prompt-bar__row-name">{row.name}</span>
                  {row.description ? <span className="prompt-bar__row-desc">{row.description}</span> : null}
                </button>
              ))}
              {list.length === 0 ? <div className="prompt-bar__empty">No matches for “{query}”</div> : null}
            </>
          )}
        </div>
      ) : null}

      <div
        ref={fieldRef}
        className="prompt-bar__field"
        role="presentation"
        onPointerDown={e => {
          if (e.target === e.currentTarget || e.target === inputRef.current) closeMenus();
        }}
        onClick={e => {
          if (!(e.target as Element).closest('button')) focusInput();
        }}
      >
        <canvas
          ref={lightRef}
          width={896}
          height={200}
          className="prompt-bar__light"
          data-on={maxed ? '' : undefined}
          aria-hidden="true"
        />
        {attachments.length > 0 ? (
          <div className="prompt-bar__chips">
            {attachments.map((file, i) => (
              <span key={`${file}-${i}`} className="prompt-bar__chip">
                <HugeiconsIcon icon={File02Icon} size={12} strokeWidth={2} />
                <span className="prompt-bar__chip-name">{file}</span>
                <button
                  type="button"
                  className="prompt-bar__chip-x"
                  aria-label={`Remove ${file}`}
                  onClick={() => {
                    setAttachments(a => {
                      const next = a.filter((_, j) => j !== i);
                      if (!next.includes(file)) latest.current.onDetach?.(file);
                      return next;
                    });
                    focusInput();
                  }}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2.5} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          ref={inputRef}
          className="prompt-bar__input"
          rows={1}
          value={draft}
          placeholder={listening ? 'Listening…' : placeholder}
          aria-label="Prompt"
          aria-autocomplete="list"
          aria-controls={open ? menuId : undefined}
          aria-activedescendant={open && list.length ? `${menuId}-${cursor}` : undefined}
          onChange={e => {
            setDraft(e.target.value);
            setCaret(e.target.selectionStart);
            if (maxed && !reduce && sparkBoost > 0) charge.current = Math.min(1, charge.current + 0.38 * sparkBoost);
            triggerPulse();
            setDismissed(false);
            closeMenus();
            setActive(0);
          }}
          onClick={e => setCaret(e.currentTarget.selectionStart)}
          onKeyUp={e => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />

        <div className="prompt-bar__bar">
          <button
            type="button"
            className="prompt-bar__tool prompt-bar__plus"
            aria-label="Add files and sources"
            aria-haspopup="listbox"
            aria-expanded={plusOpen}
            data-on={plusOpen ? '' : undefined}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              setDismissed(true);
              setModelOpen(false);
              setEffortOpen(false);
              setActive(0);
              setPlusOpen(v => !v);
              focusInput();
            }}
          >
            <HugeiconsIcon icon={PlusSignIcon} size={19} strokeWidth={1.65} />
          </button>
          {permissionControl ? (
            <span className="prompt-bar__perm-slot" onPointerDown={() => closeMenus()}>
              {permissionControl}
            </span>
          ) : null}
          <span className="prompt-bar__spacer" />
          <div className="prompt-bar__meta-picks">
            {models.length > 0 ? (
              <button
                type="button"
                className="prompt-bar__pick prompt-bar__pick--model"
                aria-label="Choose model"
                aria-description={model.execution
                  ? `${model.name} — ${model.execution === 'direct' ? 'direct completion, no tools' : 'coding tools'}`
                  : model.name}
                title={model.execution
                  ? `${model.name} — ${model.execution === 'direct' ? 'Direct completion · no tools' : 'Coding tools'}`
                  : model.name}
                aria-haspopup="listbox"
                aria-expanded={modelOpen}
                data-on={modelOpen ? '' : undefined}
                onMouseDown={e => e.preventDefault()}
                onClick={() => {
                  setDismissed(true);
                  setPlusOpen(false);
                  setEffortOpen(false);
                  setModelSearch('');
                  setActive(Math.max(0, models.indexOf(model)));
                  setModelOpen(v => !v);
                }}
              >
                <span key={model.key} className="prompt-bar__swap" data-dir="up">{model.name}</span>
                {model.execution ? (
                  <span className="prompt-bar__pick-mode" data-mode={model.execution}>
                    {model.execution === 'direct' ? 'Direct · no tools' : 'Coding tools'}
                  </span>
                ) : null}
              </button>
            ) : null}
            {efforts.length > 0 ? (
              <button
                type="button"
                className="prompt-bar__pick prompt-bar__pick--effort"
                aria-label="Choose effort"
                aria-description={level}
                data-max={maxed ? '' : undefined}
                aria-haspopup="dialog"
                aria-expanded={effortOpen}
                aria-controls={effortOpen ? menuId : undefined}
                data-on={effortOpen ? '' : undefined}
                onClick={() => {
                  setDismissed(true);
                  setPlusOpen(false);
                  setModelOpen(false);
                  setEffortOpen(v => !v);
                  if (effortOpen) focusInput();
                }}
              >
                <span key={level} className="prompt-bar__swap" data-dir={effortDir}>{level}</span>
              </button>
            ) : null}
          </div>
          {onDictate ? (
            <button
              type="button"
              className="prompt-bar__tool prompt-bar__mic"
              aria-label={listening ? 'Stop dictation' : 'Dictate'}
              aria-pressed={listening}
              data-on={listening ? '' : undefined}
              onMouseDown={e => e.preventDefault()}
              onClick={toggleListen}
            >
              {listening ? (
                <span className="prompt-bar__eq" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              ) : (
                <HugeiconsIcon icon={Mic01Icon} size={17.5} strokeWidth={1.65} />
              )}
            </button>
          ) : null}
          {!armed && onDictate ? (
            <button
              type="button"
              className="prompt-bar__send prompt-bar__voice"
              aria-label={listening ? 'Stop voice mode' : 'Voice mode'}
              onMouseDown={e => e.preventDefault()}
              onClick={toggleListen}
            >
              <svg className="prompt-bar__wave" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                <path d="M5 10.5v3M8.5 7.5v9M12 5v14M15.5 8v8M19 10.5v3" />
              </svg>
            </button>
          ) : (
            <>
            {busy && canSend && onSteer && (
              <button type="button" className="composer-run-btn" onClick={() => {
                if (onSteer(draft.trim(), { attachments, model, effort: level })) {
                  if (value !== undefined) onChange?.('');
                  else setDraft('');
                  setAttachments([]);
                }
              }}>Steer</button>
            )}
            <button
              type="button"
              className="prompt-bar__send"
              disabled={!armed}
              aria-label={busy && canSend && onQueue ? 'Queue message' : busy ? 'Stop' : 'Send'}
              data-armed={armed ? '' : undefined}
              data-pressed={pressed ? '' : undefined}
              onMouseDown={e => e.preventDefault()}
              onPointerDown={down}
              onPointerUp={up}
              onPointerCancel={up}
              onPointerLeave={up}
              onClick={() => {
                if (busy && !(canSend && onQueue)) latest.current.onStop?.();
                else send();
              }}
            >
              <SendGlyph busy={busy && !(canSend && onQueue)} morphDuration={morphDuration} squash={squash} tilt={tilt} />
            </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default PromptBar;
