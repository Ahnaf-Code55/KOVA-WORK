import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Icon } from './screens/work-icons';
import { TRUSTED_REPOS_CHANGED_EVENT, pickAndTrustFolder } from './pickFolder';
import KitsPane from './KitsPane';
import type { KitItem, KitKind } from './kits';
import type { CapabilitiesState } from './capabilities';
import {
  LOCAL_DEV_BOOKMARKS,
  WORKBENCH_LAUNCHER_ITEMS,
  WORKBENCH_TABS,
  defaultShellForOs,
  isSelfFrameUrl,
  normalizeBrowserUrl,
  parentDirWithinRoot,
  relativePathLabel,
  stripAnsi,
  type WorkbenchTab,
  type WorkbenchView,
  type WorkbenchWidthMode,
} from './workbenchLogic';
import './kova-workbench.css';

type AppInfo = { name: string; version: string; runtime: string; os: string; arch: string };
type DesktopToolStatus = {
  id: string;
  installed: boolean;
  path: string | null;
  doctorOk: boolean;
  doctorStatus: string | null;
  doctorIssues: string[];
  doctorSummary: string | null;
  failedChecks: string[];
  mcpDiscovered: boolean;
  usable: boolean;
  installHint: string;
};
type DirEntryInfo = { name: string; path: string; isDir: boolean; size: number };
type GitDiffSummary = { ok: boolean; cwd: string; status: string; diff: string; truncated: boolean };

const MAX_TERM_CHARS = 120_000;
const MAX_FILE_PREVIEW_CHARS = 64_000;
const PTY_ID = 'kova-workbench-term';

function TabGlyph({ id }: { id: WorkbenchTab }) {
  const p = { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (id === 'kits') {
    return <Icon name="layers" size={12} strokeWidth={1.8} />;
  }
  if (id === 'browser') {
    return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>;
  }
  if (id === 'terminal') {
    return <svg {...p}><path d="m5 8 5 4-5 4M12 16h7" /></svg>;
  }
  if (id === 'computer') {
    return <Icon name="laptop" size={12} strokeWidth={1.8} />;
  }
  if (id === 'files') {
    return <Icon name="folder" size={12} strokeWidth={1.8} />;
  }
  return <Icon name="branch" size={12} strokeWidth={1.8} />;
}

export function PanelRightIcon({ size = 15, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.6" />
      {filled && <rect x="14.6" y="4.2" width="6.2" height="15.6" rx="1.4" fill="currentColor" stroke="none" opacity={0.85} />}
      <path d="M14.6 4.2v15.6" />
    </svg>
  );
}

export function MiniPipIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 4.8H5.8A2.6 2.6 0 0 0 3.2 7.4v9.2a2.6 2.6 0 0 0 2.6 2.6h12.4a2.6 2.6 0 0 0 2.6-2.6V13" />
      <rect x="13.2" y="4.6" width="7.6" height="5.6" rx="1.4" />
    </svg>
  );
}

export default function KovaWorkbench({
  open,
  widthMode,
  activeView,
  onSelectView,
  onToggleWidth,
  onClose,
  onOpenTrustedRepos,
  kits = [],
  activeKitId = null,
  onSelectKit,
  onCreateKit,
  onUpdateKit,
  onDeleteKit,
  capabilities,
  onResizeWidth,
  suppressBrowser = false,
}: {
  open: boolean;
  widthMode: WorkbenchWidthMode;
  activeView: WorkbenchView;
  onSelectView: (view: WorkbenchView) => void;
  onToggleWidth: () => void;
  onClose: () => void;
  onOpenTrustedRepos: () => void;
  kits?: KitItem[];
  activeKitId?: string | null;
  onSelectKit?: (id: string | null) => void;
  onCreateKit?: (kind: KitKind) => void;
  onUpdateKit?: (id: string, patch: { title?: string; content?: string }) => void;
  onDeleteKit?: (id: string) => void;
  capabilities?: CapabilitiesState;
  onResizeWidth?: (px: number) => void;
  suppressBrowser?: boolean;
}) {
  const activeTab: WorkbenchTab | null = activeView === 'launcher' || activeView === 'diff' ? null : activeView;
  const available = isTauri();
  const [repos, setRepos] = useState<string[]>([]);
  const [repoCwd, setRepoCwd] = useState('');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);

  // Browser state
  const [urlInput, setUrlInput] = useState('http://localhost:3000');
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [frameKey, setFrameKey] = useState(0);
  const [urlError, setUrlError] = useState('');
  const [embedErr, setEmbedErr] = useState('');
  const [resizing, setResizing] = useState(false);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const lastEmbedUrlRef = useRef('');

  // Terminal state (real PTY on desktop, clean interactive shell preview in browser)
  const [termOut, setTermOut] = useState('');
  const [termState, setTermState] = useState<'idle' | 'live' | 'exited' | 'error'>('idle');
  const [termErr, setTermErr] = useState('');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [termFocused, setTermFocused] = useState(false);
  const [previewLine, setPreviewLine] = useState('');
  const [previewHist, setPreviewHist] = useState<string[]>([]);
  const [previewHistIdx, setPreviewHistIdx] = useState(-1);
  const termRef = useRef<HTMLDivElement>(null);
  const autoSpawnedRef = useRef(false);

  // Computer state
  const [tools, setTools] = useState<DesktopToolStatus[]>([]);
  const [compLoading, setCompLoading] = useState(false);
  const [compErr, setCompErr] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Files state
  const [browseDir, setBrowseDir] = useState('');
  const [entries, setEntries] = useState<DirEntryInfo[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [previewPath, setPreviewPath] = useState('');
  const [previewText, setPreviewText] = useState('');
  const [filesErr, setFilesErr] = useState('');

  // Changes state
  const [diffData, setDiffData] = useState<GitDiffSummary | null>(null);
  const [diffErr, setDiffErr] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    invoke<{ appName: string; appVersion: string; runtime: string; os: string; arch: string }>('settings_meta').then(
      meta => {
        if (alive) setAppInfo({ name: meta.appName, version: meta.appVersion, runtime: meta.runtime, os: meta.os, arch: meta.arch });
      },
      () => {},
    );
    const loadRepos = () => {
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive) return;
        if (Array.isArray(list)) {
          setRepos(list);
          setRepoCwd(prev => (prev && list.includes(prev) ? prev : list[0] ?? ''));
        }
      }, () => {});
    };
    loadRepos();
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, loadRepos);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, loadRepos);
    };
  }, [available, open]);

  async function chooseRepoFolder() {
    if (!available) return;
    try {
      const selected = await pickAndTrustFolder(repoCwd);
      if (selected) {
        setRepoCwd(selected);
        setRepos(prev => (prev.includes(selected) ? prev : [...prev, selected]));
      }
    } catch (err) {
      setFilesErr(String(err));
      setDiffErr(String(err));
    }
  }

  // Listen to PTY output & exit events when running on Tauri desktop
  useEffect(() => {
    if (!available) return;
    let alive = true;
    const unsubs: Array<() => void> = [];
    void Promise.all([
      listen<string>(`pty:data:${PTY_ID}`, ev => {
        if (!alive) return;
        const cleaned = stripAnsi(String(ev.payload ?? ''));
        setTermOut(prev => {
          const next = prev + cleaned;
          return next.length > MAX_TERM_CHARS ? next.slice(next.length - MAX_TERM_CHARS) : next;
        });
        queueMicrotask(() => {
          if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
        });
      }),
      listen<{ exitCode: number | null }>(`pty:exit:${PTY_ID}`, ev => {
        if (!alive) return;
        setTermState('exited');
        setExitCode(ev.payload?.exitCode ?? null);
      }),
    ]).then(list => {
      if (!alive) list.forEach(fn => fn());
      else unsubs.push(...list);
    });
    return () => {
      alive = false;
      unsubs.forEach(fn => fn());
    };
  }, [available]);

  const activeUrl = histIdx >= 0 ? history[histIdx] ?? '' : '';

  useEffect(() => {
    if (!available) return;
    const shouldShow = open && activeTab === 'browser' && Boolean(activeUrl) && !suppressBrowser;
    const sync = (forceOpen: boolean) => {
      if (!shouldShow || !frameWrapRef.current) {
        void invoke('browser_embed_sync', { visible: false, x: 0, y: 0, width: 0, height: 0 }).catch(() => {});
        return;
      }
      const r = frameWrapRef.current.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) return;
      const bounds = { x: r.left, y: r.top, width: r.width, height: r.height };
      const targetKey = `${activeUrl}#${frameKey}`;
      if (forceOpen || lastEmbedUrlRef.current !== targetKey) {
        lastEmbedUrlRef.current = targetKey;
        setEmbedErr('');
        void invoke('browser_embed_open', { url: activeUrl, ...bounds }).catch(err => {
          setEmbedErr(String(err));
        });
      } else {
        void invoke('browser_embed_sync', { visible: true, ...bounds }).catch(() => {});
      }
    };
    const raf = window.requestAnimationFrame(() => sync(false));
    const onWinResize = () => sync(false);
    window.addEventListener('resize', onWinResize);
    const ro = typeof ResizeObserver !== 'undefined' && frameWrapRef.current
      ? new ResizeObserver(() => sync(false))
      : null;
    if (ro && frameWrapRef.current) ro.observe(frameWrapRef.current);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onWinResize);
      ro?.disconnect();
      if (!shouldShow) {
        void invoke('browser_embed_sync', { visible: false, x: 0, y: 0, width: 0, height: 0 }).catch(() => {});
      }
    };
  }, [available, open, activeTab, activeUrl, frameKey, suppressBrowser, widthMode]);

  useEffect(() => {
    if (!available) return;
    return () => {
      void invoke('browser_embed_close').catch(() => {});
    };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    let unsub: (() => void) | null = null;
    void listen<{ url?: string }>('kova:browser-open', event => {
      const target = typeof event.payload?.url === 'string' ? event.payload.url : '';
      if (!target) return;
      const res = normalizeBrowserUrl(target);
      if (!res.ok || isSelfFrameUrl(res.url, window.location.origin)) return;
      setUrlError('');
      setUrlInput(res.url);
      setHistory(prev => {
        const next = [...prev, res.url];
        setHistIdx(next.length - 1);
        return next;
      });
      setFrameKey(k => k + 1);
      onSelectView('browser');
    }).then(fn => {
      if (!alive) fn();
      else unsub = fn;
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [available, onSelectView]);

  function startResizeDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !onResizeWidth) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    setResizing(true);
    const onMove = (ev: PointerEvent) => {
      const raw = window.innerWidth - ev.clientX;
      const max = Math.min(720, Math.round(window.innerWidth * 0.52));
      const clamped = Math.max(360, Math.min(max, Math.round(raw)));
      onResizeWidth(clamped);
    };
    const onUp = () => {
      setResizing(false);
      target.releasePointerCapture?.(e.pointerId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function navigateBrowser(raw: string) {
    const res = normalizeBrowserUrl(raw);
    if (!res.ok) {
      setUrlError(res.error);
      return;
    }
    if (isSelfFrameUrl(res.url, window.location.origin)) {
      setUrlError('Blocked embedding KOVA inside itself. Use Open externally.');
      return;
    }
    setUrlError('');
    setUrlInput(res.url);
    const nextHist = [...history.slice(0, histIdx + 1), res.url];
    setHistory(nextHist);
    setHistIdx(nextHist.length - 1);
    setFrameKey(k => k + 1);
  }

  function openExternalUrl() {
    const target = activeUrl || (() => {
      const r = normalizeBrowserUrl(urlInput);
      return r.ok ? r.url : '';
    })();
    if (!target) {
      setUrlError('Enter a valid http:// or https:// URL first.');
      return;
    }
    if (available) {
      void invoke('shell_open_url', { url: target }).catch(err => setUrlError(String(err)));
      return;
    }
    window.open(target, '_blank', 'noopener,noreferrer');
  }

  async function startShell() {
    if (!available) return;
    setTermErr('');
    setExitCode(null);
    const shell = defaultShellForOs(appInfo?.os ?? 'linux');
    try {
      await invoke('pty_spawn', {
        opts: {
          id: PTY_ID,
          command: shell.command,
          args: shell.args,
          cwd: repoCwd || null,
          env: {},
          cols: widthMode === 'wide' ? 92 : 56,
          rows: 26,
        },
      });
      setTermState('live');
      queueMicrotask(() => termRef.current?.focus());
    } catch (err) {
      setTermState('error');
      setTermErr(String(err));
    }
  }

  // Auto-start the real PTY the moment the Terminal tab opens on desktop.
  useEffect(() => {
    if (!open || activeTab !== 'terminal') return;
    queueMicrotask(() => termRef.current?.focus());
    if (!available) return;
    if (termState === 'idle' && !autoSpawnedRef.current) {
      autoSpawnedRef.current = true;
      void startShell();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTab, available, termState]);

  // Keep PTY column count aligned when docking/widening the right workbench.
  useEffect(() => {
    if (!available || termState !== 'live') return;
    void invoke('pty_resize', { id: PTY_ID, cols: widthMode === 'wide' ? 92 : 56, rows: 26 }).catch(() => {});
  }, [available, termState, widthMode]);

  useEffect(() => {
    if (termState !== 'live') autoSpawnedRef.current = false;
  }, [repoCwd, termState]);

  function writePty(data: string) {
    if (!available || termState !== 'live') return;
    void invoke('pty_write', { id: PTY_ID, data }).catch(err => setTermErr(String(err)));
  }

  function runPreviewCommand(raw: string) {
    const cmd = raw.trim();
    const prompt = '❯ ';
    const append = (text: string) => {
      setTermOut(prev => {
        const next = `${prev}${prompt}${raw}\n${text ? `${text}\n` : ''}`;
        return next.length > MAX_TERM_CHARS ? next.slice(next.length - MAX_TERM_CHARS) : next;
      });
      queueMicrotask(() => {
        if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
      });
    };
    if (!cmd) {
      append('');
      return;
    }
    setPreviewHist(prev => [cmd, ...prev.slice(0, 49)]);
    setPreviewHistIdx(-1);
    if (cmd === 'clear') {
      setTermOut('');
      return;
    }
    if (cmd === 'pwd') { append('~/OFFICE-X'); return; }
    if (cmd === 'whoami') { append('developer'); return; }
    if (cmd === 'date') { append(new Date().toString()); return; }
    if (cmd === 'ls' || cmd.startsWith('ls ')) { append('src-tauri/  frontend-upgrade/  package.json  README.md'); return; }
    if (cmd.startsWith('echo ')) { append(cmd.slice(5).replace(/^["']|["']$/g, '')); return; }
    if (cmd === 'help') { append('Preview shell · available: ls, pwd, whoami, date, echo, clear, help\nOpen the desktop app for your full live shell.'); return; }
    append(`${cmd.split(/\s+/)[0]}: preview mode — open the desktop app to run real commands.`);
  }

  function handleTermKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (available) {
      if (termState !== 'live') {
        if (e.key === 'Enter') { e.preventDefault(); void startShell(); }
        return;
      }
      if (e.metaKey) return;
      if (e.ctrlKey && e.key.length === 1) {
        const lower = e.key.toLowerCase();
        if (lower === 'l') { e.preventDefault(); setTermOut(''); writePty('\x0c'); return; }
        if (lower === 'v') return; // handled by onPaste
        const code = lower.charCodeAt(0) - 96;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          writePty(String.fromCharCode(code));
          return;
        }
      }
      const map: Record<string, string> = {
        Enter: '\r',
        Backspace: '\x7f',
        Tab: '\t',
        Escape: '\x1b',
        ArrowUp: '\x1b[A',
        ArrowDown: '\x1b[B',
        ArrowRight: '\x1b[C',
        ArrowLeft: '\x1b[D',
        Home: '\x1b[H',
        End: '\x1b[F',
        Delete: '\x1b[3~',
      };
      if (map[e.key]) {
        e.preventDefault();
        writePty(map[e.key]);
      } else if (e.key.length === 1 && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        writePty(e.key);
      }
      return;
    }

    // Browser preview shell
    if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); setTermOut(''); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      setTermOut(prev => `${prev}❯ ${previewLine}^C\n`);
      setPreviewLine('');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const line = previewLine;
      setPreviewLine('');
      runPreviewCommand(line);
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      setPreviewLine(prev => prev.slice(0, -1));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(previewHist.length - 1, previewHistIdx + 1);
      if (next >= 0 && previewHist[next] !== undefined) {
        setPreviewHistIdx(next);
        setPreviewLine(previewHist[next]);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (previewHistIdx <= 0) {
        setPreviewHistIdx(-1);
        setPreviewLine('');
      } else {
        const next = previewHistIdx - 1;
        setPreviewHistIdx(next);
        setPreviewLine(previewHist[next] ?? '');
      }
      return;
    }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      setPreviewLine(prev => prev + e.key);
    }
  }

  function handleTermPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    const text = e.clipboardData.getData('text');
    if (!text) return;
    e.preventDefault();
    if (available) writePty(text);
    else setPreviewLine(prev => prev + text.replace(/\r?\n/g, ' '));
  }

  const refreshComputer = useCallback(async () => {
    if (!available) return;
    setCompLoading(true);
    setCompErr('');
    try {
      const res = await Promise.all([
        invoke<DesktopToolStatus>('desktop_control_status', { id: 'deskdive' }),
        invoke<DesktopToolStatus>('desktop_control_status', { id: 'freefall' }),
      ]);
      setTools(res);
    } catch (err) {
      setCompErr(String(err));
    } finally {
      setCompLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (open && activeTab === 'computer' && available) {
      void refreshComputer();
    }
  }, [open, activeTab, available, refreshComputer]);

  const loadDir = useCallback(async (dir: string) => {
    if (!available || !dir) return;
    setFilesLoading(true);
    setFilesErr('');
    try {
      const list = await invoke<DirEntryInfo[]>('fs_list_dir', { dir });
      setBrowseDir(dir);
      setEntries(Array.isArray(list) ? list : []);
    } catch (err) {
      setFilesErr(String(err));
    } finally {
      setFilesLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (open && activeTab === 'files' && available && repoCwd) {
      setPreviewPath('');
      setPreviewText('');
      void loadDir(repoCwd);
    }
  }, [open, activeTab, available, repoCwd, loadDir]);

  async function openFile(entry: DirEntryInfo) {
    if (entry.isDir) {
      void loadDir(entry.path);
      return;
    }
    setFilesErr('');
    try {
      const text = await invoke<string>('fs_read_text', { path: entry.path });
      setPreviewPath(entry.path);
      setPreviewText(
        text.length > MAX_FILE_PREVIEW_CHARS
          ? `${text.slice(0, MAX_FILE_PREVIEW_CHARS)}\n\n… truncated at 64 KB`
          : text,
      );
    } catch (err) {
      setFilesErr(String(err));
    }
  }

  const refreshDiff = useCallback(async () => {
    if (!available || !repoCwd) return;
    setDiffLoading(true);
    setDiffErr('');
    try {
      const res = await invoke<GitDiffSummary>('git_diff_summary', { cwd: repoCwd });
      setDiffData(res);
    } catch (err) {
      setDiffErr(String(err));
    } finally {
      setDiffLoading(false);
    }
  }, [available, repoCwd]);

  useEffect(() => {
    if (open && (activeTab === 'changes' || activeView === 'diff') && available && repoCwd) {
      void refreshDiff();
    }
  }, [open, activeTab, activeView, available, repoCwd, refreshDiff]);

  const parsedDiffFiles = (() => {
    const raw = diffData?.diff ?? '';
    if (!raw.trim()) return [];
    const chunks = raw.split(/^diff --git /m).filter(Boolean);
    return chunks.map(chunk => {
      const lines = chunk.split('\n');
      const header = lines[0] ?? '';
      const match = header.match(/b\/(.+)$/);
      const file = match ? match[1] : header.slice(0, 80);
      let adds = 0;
      let dels = 0;
      const body = lines.slice(1).filter(l => !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ '));
      for (const l of body) {
        if (l.startsWith('+')) adds += 1;
        else if (l.startsWith('-')) dels += 1;
      }
      return { file, adds, dels, lines: body };
    });
  })();

  const tabAllowed = (id: WorkbenchTab | 'diff'): boolean => {
    if (!capabilities) return true;
    if (id === 'kits') return capabilities.kits;
    if (id === 'browser') return capabilities.browser;
    if (id === 'terminal') return capabilities.terminal;
    if (id === 'computer') return capabilities.computer;
    if (id === 'files') return capabilities.files;
    return capabilities.gitReview;
  };
  const visibleTabs = WORKBENCH_TABS.filter(t => tabAllowed(t.id));
  const visibleLauncherItems = WORKBENCH_LAUNCHER_ITEMS.filter(item => tabAllowed(item.id));

  if (!open) return null;

  const repoPicker = available && (
    repos.length > 0 ? (
      <div style={{ display: 'flex', gap: 6, flex: 1, minWidth: 0 }}>
        <select className="kwb-select" aria-label="Trusted repo" value={repoCwd} onChange={e => setRepoCwd(e.target.value)}>
          {repos.map(r => <option key={r} value={r}>{r}</option>)}
        </select>
        <button type="button" className="kwb-btn" title="Choose another folder" onClick={() => void chooseRepoFolder()}>
          Folder…
        </button>
      </div>
    ) : (
      <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
    )
  );

  const shellLabel = defaultShellForOs(appInfo?.os ?? 'linux').label;
  const parentDir = repoCwd && browseDir ? parentDirWithinRoot(browseDir, repoCwd) : null;

  return (
    <aside className="kwb" data-width={widthMode} aria-label="Workspace workbench">
      <div
        className="kwb-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize right panel"
        data-dragging={resizing ? 'true' : undefined}
        onPointerDown={startResizeDrag}
        onDoubleClick={onToggleWidth}
      />
      <div className="kwb-head">
        <div className="kwb-tabs" role="tablist" aria-label="Workbench tools">
          <button
            type="button"
            className="kwb-icon-btn kwb-plus-btn"
            aria-label="Open tool launcher"
            title="New panel"
            aria-pressed={activeView === 'launcher'}
            onClick={() => onSelectView('launcher')}
          >
            <Icon name="plus" size={14} strokeWidth={1.85} />
          </button>
          {activeView !== 'launcher' && (
            <>
              {visibleTabs.map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  className="kwb-tab"
                  aria-selected={activeTab === tab.id}
                  onClick={() => onSelectView(tab.id)}
                >
                  <TabGlyph id={tab.id} />
                  <span>{tab.label}</span>
                </button>
              ))}
              {activeView === 'diff' && (
                <button type="button" role="tab" className="kwb-tab" aria-selected="true" onClick={() => onSelectView('diff')}>
                  <span>Diff</span>
                </button>
              )}
            </>
          )}
        </div>
        <div className="kwb-head-actions">
          <button
            type="button"
            className="kwb-icon-btn"
            aria-label={widthMode === 'wide' ? 'Dock narrower workbench' : 'Widen workbench'}
            title={widthMode === 'wide' ? 'Dock narrower' : 'Widen right panel'}
            aria-pressed={widthMode === 'wide'}
            onClick={onToggleWidth}
          >
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {widthMode === 'wide' ? (
                <path d="M9 6l6 6-6 6M15 6l6 6-6 6" />
              ) : (
                <path d="M15 6l-6 6 6 6M9 6l-6 6 6 6" />
              )}
            </svg>
          </button>
          <button type="button" className="kwb-icon-btn" aria-label="Hide right panel" title="Hide right panel" onClick={onClose}>
            <PanelRightIcon size={14} filled />
          </button>
        </div>
      </div>

      <div className="kwb-body" role="tabpanel">
        {activeView === 'launcher' && (
          <div className="kwb-launcher" aria-label="Quick tools">
            {visibleLauncherItems.map(item => (
              <button
                key={item.id}
                type="button"
                className="kwb-launch-card"
                onClick={() => onSelectView(item.id)}
              >
                <span className="kwb-launch-left">
                  {item.id === 'diff' ? (
                    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 5v10M7 10h10M7 19h10" />
                    </svg>
                  ) : (
                    <TabGlyph id={item.id} />
                  )}
                  <span>{item.label}</span>
                </span>
                <span className="kwb-kbd-row" aria-hidden="true">
                  {item.keys.map(k => (
                    <kbd key={k} className="kwb-kbd">{k}</kbd>
                  ))}
                </span>
              </button>
            ))}
          </div>
        )}
        {activeTab === 'kits' && (
          <KitsPane
            kits={kits}
            activeKitId={activeKitId}
            onSelectKit={id => onSelectKit?.(id)}
            onCreateKit={kind => onCreateKit?.(kind)}
            onUpdateKit={(id, patch) => onUpdateKit?.(id, patch)}
            onDeleteKit={id => onDeleteKit?.(id)}
          />
        )}
        {activeTab === 'browser' && (
          <>
            <form
              className="kwb-toolbar"
              onSubmit={e => { e.preventDefault(); navigateBrowser(urlInput); }}
            >
              <button
                type="button"
                className="kwb-icon-btn"
                aria-label="Back"
                disabled={histIdx <= 0}
                onClick={() => {
                  const next = histIdx - 1;
                  setHistIdx(next);
                  setUrlInput(history[next] ?? '');
                }}
              >
                ‹
              </button>
              <button
                type="button"
                className="kwb-icon-btn"
                aria-label="Forward"
                disabled={histIdx < 0 || histIdx >= history.length - 1}
                onClick={() => {
                  const next = histIdx + 1;
                  setHistIdx(next);
                  setUrlInput(history[next] ?? '');
                }}
              >
                ›
              </button>
              <input
                className="kwb-input"
                type="text"
                aria-label="Browser URL"
                placeholder="localhost:3000 or https://..."
                value={urlInput}
                onChange={e => setUrlInput(e.target.value)}
              />
              <button type="submit" className="kwb-btn">Go</button>
              <button type="button" className="kwb-icon-btn" aria-label="Reload" disabled={!activeUrl} onClick={() => setFrameKey(k => k + 1)}>↻</button>
              <button type="button" className="kwb-icon-btn" aria-label="Open externally" title="Open externally" onClick={openExternalUrl}>
                <Icon name="external" size={12} strokeWidth={1.8} />
              </button>
            </form>
            <div className="kwb-chips">
              {LOCAL_DEV_BOOKMARKS.map(b => (
                <button key={b.url} type="button" className="kwb-chip" onClick={() => navigateBrowser(b.url)}>
                  :{b.label}
                </button>
              ))}
            </div>
            {urlError && <p className="kwb-err" role="alert">{urlError}</p>}
            <div ref={frameWrapRef} className="kwb-frame-wrap">
              {available && activeUrl ? (
                embedErr ? (
                  <div className="kwb-empty">
                    <strong>Embedded browser unavailable</strong>
                    <span>{embedErr}</span>
                    <button type="button" className="kwb-btn" onClick={openExternalUrl}>
                      Open in system browser
                    </button>
                  </div>
                ) : (
                  <div className="kwb-empty" style={{ opacity: 0.5 }}>
                    <span>Loading {activeUrl}…</span>
                  </div>
                )
              ) : !available && activeUrl ? (
                <iframe
                  key={`${activeUrl}-${frameKey}`}
                  className="kwb-frame"
                  src={activeUrl}
                  title="KOVA built-in browser"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="kwb-empty">
                  <strong>Built-in Browser</strong>
                  <span>Open any website or local dev server right inside KOVA WORK.</span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
                    <button type="button" className="kwb-btn" onClick={() => navigateBrowser('https://oqviangroup.com')}>
                      oqviangroup.com
                    </button>
                    <button type="button" className="kwb-btn" onClick={() => navigateBrowser('http://localhost:3000')}>
                      localhost:3000
                    </button>
                  </div>
                </div>
              )}
            </div>
            <div className="kwb-note">
              <span>{available ? 'isolated native webview · main CSP intact' : 'http/https only · sandboxed iframe'}</span>
              <span>Drag left edge to resize</span>
            </div>
          </>
        )}

        {activeTab === 'terminal' && (
          <div className="kwb-term-shell">
            <div className="kwb-term-top">
              <span className="kwb-term-title">
                <span className="kwb-term-dot" data-live={!available || termState === 'live' ? 'true' : undefined} aria-hidden="true" />
                <span>{available ? shellLabel : 'shell (preview)'}</span>
                {repoCwd && <span className="kwb-term-cwd">{repoCwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}</span>}
              </span>
              <span className="kwb-term-actions">
                {available && (
                  <button type="button" className="kwb-icon-btn" title="Restart shell" aria-label="Restart shell" onClick={() => { autoSpawnedRef.current = true; void startShell(); }}>
                    ↻
                  </button>
                )}
                <button type="button" className="kwb-btn kwb-btn-quiet" onClick={() => setTermOut('')}>Clear</button>
              </span>
            </div>
            {termErr && <p className="kwb-err" role="alert">{termErr}</p>}
            <div
              ref={termRef}
              className="kwb-term-screen"
              role="application"
              aria-label="Interactive terminal"
              tabIndex={0}
              data-focused={termFocused ? 'true' : undefined}
              onClick={() => termRef.current?.focus()}
              onFocus={() => setTermFocused(true)}
              onBlur={() => setTermFocused(false)}
              onKeyDown={handleTermKeyDown}
              onPaste={handleTermPaste}
            >
              {available ? (
                <pre className="kwb-term-pre">
                  {termOut}
                  {termState === 'live' && <span className="kwb-term-cursor" aria-hidden="true" />}
                  {termState === 'exited' && `\n[Process exited${exitCode !== null ? ` (${exitCode})` : ''}. Press Enter to restart.]`}
                </pre>
              ) : (
                <pre className="kwb-term-pre">
                  {termOut}
                  <span className="kwb-term-ps">❯ </span>
                  {previewLine}
                  <span className="kwb-term-cursor" aria-hidden="true" />
                </pre>
              )}
            </div>
          </div>
        )}

        {activeTab === 'computer' && (
          <div className="kwb-scroll">
            <div className="kwb-card">
              <div className="kwb-card-head">
                <span className="kwb-card-title">Host runtime</span>
                <span className="kwb-badge" data-state={available ? 'live' : 'warn'}>
                  {available ? 'Desktop' : 'Preview'}
                </span>
              </div>
              <div className="kwb-kv"><span>Platform</span><code>{appInfo ? `${appInfo.os} / ${appInfo.arch}` : 'Browser preview'}</code></div>
              <div className="kwb-kv"><span>Runtime</span><code>{appInfo ? appInfo.runtime : 'Web'}</code></div>
            </div>

            {compErr && <p className="kwb-err" role="alert">{compErr}</p>}

            {available ? (
              <>
                <div className="kwb-card-head">
                  <span className="kwb-card-title">Desktop control drivers</span>
                  <button type="button" className="kwb-btn" disabled={compLoading} onClick={() => void refreshComputer()}>
                    {compLoading ? 'Checking…' : 'Refresh'}
                  </button>
                </div>
                {tools.map(t => (
                  <div key={t.id} className="kwb-card">
                    <div className="kwb-card-head">
                      <span className="kwb-card-title">{t.id === 'deskdive' ? 'DeskDive' : 'Freefall'}</span>
                      <span className="kwb-badge" data-state={t.installed ? (t.id === 'deskdive' ? (t.usable ? 'live' : 'warn') : 'live') : undefined}>
                        {!t.installed ? 'Not installed' : t.id === 'deskdive' ? (t.usable ? 'Discovered' : t.doctorOk ? 'Not connected' : 'Issues') : 'Installed'}
                      </span>
                    </div>
                    {t.path && <div className="kwb-kv"><span>Path</span><code title={t.path}>{t.path}</code></div>}
                    {t.doctorSummary && <div className="kwb-kv"><span>Doctor</span><code title={t.doctorSummary}>{t.doctorSummary}</code></div>}
                    {t.id === 'deskdive' && t.doctorOk && !t.mcpDiscovered && (
                      <p className="kwb-note">Enable the DeskDive MCP server with its control and session tools in Extensions.</p>
                    )}
                    {t.id === 'deskdive' && t.failedChecks && t.failedChecks.length > 0 && (
                      <ul className="kwb-issues">
                        {t.failedChecks.map((check) => <li key={check}>{check}</li>)}
                      </ul>
                    )}
                    {!t.installed && (
                      <div className="kwb-hint-row">
                        <code className="kwb-hint-code" title={t.installHint}>{t.installHint}</code>
                        <button
                          type="button"
                          className="kwb-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(t.installHint);
                            setCopiedId(t.id);
                            window.setTimeout(() => setCopiedId(null), 1500);
                          }}
                        >
                          {copiedId === t.id ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </>
            ) : (
              <div className="kwb-empty">
                <strong>Computer Control</strong>
                <span>Host inspection and DeskDive / Freefall diagnostics run inside the KOVA desktop app.</span>
              </div>
            )}

            <p className="kwb-note" style={{ borderTop: 0, padding: '2px 0' }}>
              <span>Computer actions never run automatically in the background.</span>
            </p>
          </div>
        )}

        {activeTab === 'files' && (
          <>
            <div className="kwb-toolbar">
              {repoPicker}
              {available && repoCwd && (
                <button type="button" className="kwb-btn" disabled={!parentDir} onClick={() => { if (parentDir) void loadDir(parentDir); }}>Up</button>
              )}
              {available && previewPath && (
                <button type="button" className="kwb-btn" onClick={() => { setPreviewPath(''); setPreviewText(''); }}>List</button>
              )}
            </div>
            {filesErr && <p className="kwb-err" role="alert">{filesErr}</p>}
            {!available ? (
              <div className="kwb-empty">
                <strong>Workspace Files</strong>
                <span>Read-only repo browsing runs inside the KOVA desktop app.</span>
              </div>
            ) : !repoCwd ? (
              <div className="kwb-empty">
                <strong>No folder selected</strong>
                <span>Pick a local project folder to browse files safely.</span>
                <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
              </div>
            ) : filesLoading ? (
              <div className="kwb-empty"><span>Loading files…</span></div>
            ) : previewPath ? (
              <pre className="kwb-term-out">{previewText}</pre>
            ) : (
              <ul className="kwb-file-list">
                {entries.map(en => (
                  <li key={en.path}>
                    <button type="button" className="kwb-file-row" onClick={() => void openFile(en)}>
                      <Icon name={en.isDir ? 'folder' : 'file-text'} size={11.5} strokeWidth={1.7} />
                      <span className="kwb-file-name">{en.name}</span>
                      {!en.isDir && <span className="kwb-file-size">{en.size < 1024 ? `${en.size} B` : `${(en.size / 1024).toFixed(1)}K`}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {available && repoCwd && (
              <div className="kwb-note">
                <span>{previewPath ? relativePathLabel(previewPath, repoCwd) : relativePathLabel(browseDir || repoCwd, repoCwd)}</span>
                <span>Read-only</span>
              </div>
            )}
          </>
        )}

        {activeView === 'diff' && (
          <>
            <div className="kwb-toolbar">
              {repoPicker}
              {available && repoCwd && (
                <button type="button" className="kwb-btn" disabled={diffLoading} onClick={() => void refreshDiff()}>
                  {diffLoading ? 'Loading…' : 'Refresh'}
                </button>
              )}
            </div>
            {diffErr && <p className="kwb-err" role="alert">{diffErr}</p>}
            {!available ? (
              <div className="kwb-empty">
                <strong>Git Diff</strong>
                <span>Live per-file diffs run inside the KOVA desktop app.</span>
              </div>
            ) : !repoCwd ? (
              <div className="kwb-empty">
                <strong>No folder selected</strong>
                <span>Pick a local project folder to view git diffs.</span>
                <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
              </div>
            ) : diffLoading && !diffData ? (
              <div className="kwb-empty"><span>Loading diffs…</span></div>
            ) : parsedDiffFiles.length === 0 ? (
              <div className="kwb-empty">
                <strong>No diffs yet</strong>
                <span>Working tree has no modified tracked files.</span>
              </div>
            ) : (
              <div className="kwb-scroll kwb-diff-list">
                {parsedDiffFiles.map(item => (
                  <article key={item.file} className="kwb-diff-file">
                    <header className="kwb-diff-head">
                      <span className="kwb-diff-path" title={item.file}>{item.file}</span>
                      <span className="kwb-diff-stats">
                        <span className="kwb-diff-add">+{item.adds}</span>
                        <span className="kwb-diff-del">-{item.dels}</span>
                      </span>
                    </header>
                    <pre className="kwb-diff-code">
                      {item.lines.map((line, i) => (
                        <div
                          key={i}
                          className={line.startsWith('+') ? 'kwb-diff-line kwb-diff-add' : line.startsWith('-') ? 'kwb-diff-line kwb-diff-del' : line.startsWith('@@') ? 'kwb-diff-line kwb-diff-hunk' : 'kwb-diff-line'}
                        >
                          {line || ' '}
                        </div>
                      ))}
                    </pre>
                  </article>
                ))}
                {diffData?.truncated && <span className="kwb-note">Diff truncated at 512 KB.</span>}
              </div>
            )}
          </>
        )}

        {activeTab === 'changes' && (
          <>
            <div className="kwb-toolbar">
              {repoPicker}
              {available && repoCwd && (
                <>
                  <button type="button" className="kwb-btn" onClick={() => onSelectView('diff')}>Open diff</button>
                  <button type="button" className="kwb-btn" disabled={diffLoading} onClick={() => void refreshDiff()}>
                    {diffLoading ? 'Loading…' : 'Refresh'}
                  </button>
                </>
              )}
            </div>
            {diffErr && <p className="kwb-err" role="alert">{diffErr}</p>}
            {!available ? (
              <div className="kwb-empty">
                <strong>Git Review</strong>
                <span>Live git status runs inside the KOVA desktop app.</span>
              </div>
            ) : !repoCwd ? (
              <div className="kwb-empty">
                <strong>No folder selected</strong>
                <span>Pick a local project folder to review changes.</span>
                <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
              </div>
            ) : diffLoading && !diffData ? (
              <div className="kwb-empty"><span>Loading changes…</span></div>
            ) : diffData && !diffData.status ? (
              <div className="kwb-empty">
                <strong>Clean working tree</strong>
                <span>No uncommitted changes in this repo.</span>
              </div>
            ) : (
              <div className="kwb-scroll">
                {diffData?.status && (
                  <pre className="kwb-card kwb-diff">{diffData.status}</pre>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
