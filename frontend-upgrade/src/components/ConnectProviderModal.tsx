import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { PREVIEW_PROVIDERS, type ProviderStatus } from '../providersCatalog';
import {
  PROVIDERS_CHANGED_EVENT,
  filterConnectProviders,
  isProviderConnected,
  validateApiKey,
} from '../connectProviderLogic';
import { emitToast } from '../toastLogic';
import './connect-provider.css';

export interface ConnectProviderModalProps {
  open: boolean;
  initialQuery?: string;
  onClose: () => void;
  onConnected?: (updated: ProviderStatus) => void;
}

export default function ConnectProviderModal({
  open,
  initialQuery = '',
  onClose,
  onConnected,
}: ConnectProviderModalProps) {
  const available = isTauri();
  const [providers, setProviders] = useState<ProviderStatus[]>(PREVIEW_PROVIDERS);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [activeIndex, setActiveIndex] = useState(0);
  const [selected, setSelected] = useState<ProviderStatus | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const searchRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const filtered = useMemo(
    () => filterConnectProviders(providers, query),
    [providers, query],
  );

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    setQuery(initialQuery);
    setSelected(null);
    setActiveIndex(0);
    setApiKeyDraft('');
    setError('');
    setSaving(false);

    if (!available) {
      setProviders(PREVIEW_PROVIDERS);
      return () => {
        previousFocusRef.current?.focus();
      };
    }

    let alive = true;
    setLoading(true);
    invoke<ProviderStatus[]>('providers_list')
      .then((list) => {
        if (!alive) return;
        if (Array.isArray(list) && list.length > 0) {
          setProviders(list);
        }
      })
      .catch(() => {
        // Keep preview catalog visible if live status cannot be read.
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      previousFocusRef.current?.focus();
    };
  }, [open, initialQuery, available]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (selected) keyRef.current?.focus();
      else searchRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, selected]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(filtered.length > 0 ? filtered.length - 1 : 0);
    }
  }, [filtered.length, activeIndex]);

  function openProvider(provider: ProviderStatus) {
    setSelected(provider);
    setApiKeyDraft('');
    setError('');
  }

  function backToList() {
    if (saving) return;
    setSelected(null);
    setApiKeyDraft('');
    setError('');
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0));
      return;
    }
    if (event.key === 'Enter' && filtered[activeIndex]) {
      event.preventDefault();
      openProvider(filtered[activeIndex]);
    }
  }

  function handleKeyInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      backToList();
    }
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (!selected || saving) return;

    const checked = validateApiKey(apiKeyDraft);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    if (!available) {
      setError('Open the KOVA desktop app to save API keys to the OS Keychain / Vault.');
      return;
    }

    setSaving(true);
    setError('');
    try {
      const updated = await invoke<ProviderStatus>('providers_set_api_key', {
        id: selected.id,
        apiKey: checked.value,
      });
      setApiKeyDraft('');
      setProviders((prev) => {
        const exists = prev.some((p) => p.id === updated.id);
        return exists ? prev.map((p) => (p.id === updated.id ? updated : p)) : [...prev, updated];
      });
      onConnected?.(updated);
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: updated.id } }));
      emitToast({
        category: 'product_updates',
        title: `Connected ${updated.label}`,
        body: 'API key saved write-only to Vault.',
      });
      setSelected(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="cp-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="cp-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-provider-title"
      >
        <header className="cp-head">
          <div className="cp-head-title">
            {selected && (
              <button
                type="button"
                className="cp-back"
                disabled={saving}
                onClick={backToList}
              >
                ← Back
              </button>
            )}
            <h2 id="connect-provider-title">
              {selected ? `Connect ${selected.label}` : 'Connect provider'}
            </h2>
            {selected && isProviderConnected(selected) && (
              <span className="cp-badge cp-badge--connected">Connected</span>
            )}
          </div>
          <button
            type="button"
            className="cp-close"
            aria-label="Close connect provider dialog"
            disabled={saving}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {!selected ? (
          <>
            <div className="cp-search-wrap">
              <input
                ref={searchRef}
                type="text"
                className="cp-input"
                placeholder="Search API-key providers (e.g. openrouter, gemini, groq)…"
                aria-label="Search providers"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
              />
            </div>
            {filtered.length === 0 ? (
              <div className="cp-empty">
                {loading ? 'Loading providers…' : 'No matching API-key providers found.'}
              </div>
            ) : (
              <ul className="cp-list" role="listbox" aria-label="API-key providers">
                {filtered.map((item, idx) => {
                  const connected = isProviderConnected(item);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === activeIndex}
                        className="cp-row"
                        data-active={idx === activeIndex ? 'true' : undefined}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => openProvider(item)}
                      >
                        <span className="cp-row-main">
                          <span className="cp-row-label">{item.label}</span>
                          <span className="cp-row-meta">
                            {item.envVar ?? item.secretName ?? item.id}
                          </span>
                        </span>
                        <span className={connected ? 'cp-badge cp-badge--connected' : 'cp-badge'}>
                          {connected ? 'Connected' : available ? 'API key' : 'Preview'}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <footer className="cp-foot">
              <span>{loading ? 'Checking Vault status…' : `${filtered.length} providers`}</span>
              <span><kbd>↑↓</kbd> move · <kbd>↵</kbd> select · <kbd>Esc</kbd> close</span>
            </footer>
          </>
        ) : (
          <>
            <form className="cp-form" onSubmit={(e) => void handleSave(e)}>
              <label className="cp-field-label" htmlFor="cp-api-key-input">
                <span>API key</span>
                {selected.envVar && <span className="cp-row-meta">{selected.envVar}</span>}
              </label>
              <input
                id="cp-api-key-input"
                ref={keyRef}
                type="password"
                className="cp-input cp-input--mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  isProviderConnected(selected)
                    ? 'Paste a new key to replace the stored Vault key'
                    : `Paste ${selected.envVar ?? 'API key'}`
                }
                value={apiKeyDraft}
                disabled={saving}
                onChange={(e) => {
                  setApiKeyDraft(e.target.value);
                  if (error) setError('');
                }}
                onKeyDown={handleKeyInputKeyDown}
              />
              <p className="cp-hint">
                Stored write-only in the OS Keychain / Vault
                {selected.secretName ? <> as <code>{selected.secretName}</code></> : null}.
                Keys are never echoed back or stored in browser storage.
              </p>
              {error && (
                <p className="cp-error" role="alert">{error}</p>
              )}
              <div className="cp-actions">
                <span className="cp-row-meta">
                  {available ? 'Vault ready' : 'Desktop app required'}
                </span>
                <div className="cp-btn-row">
                  <button
                    type="button"
                    className="cp-btn"
                    disabled={saving}
                    onClick={backToList}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="cp-btn cp-btn--primary"
                    disabled={saving || !apiKeyDraft.trim()}
                  >
                    {saving ? 'Saving…' : 'Save key'}
                  </button>
                </div>
              </div>
            </form>
            <footer className="cp-foot">
              <span>{selected.baseUrl ?? selected.id}</span>
              <span><kbd>↵</kbd> save · <kbd>Esc</kbd> back</span>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
