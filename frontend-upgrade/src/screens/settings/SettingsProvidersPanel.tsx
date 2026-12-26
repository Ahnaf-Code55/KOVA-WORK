import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { LoadingSkeleton } from '../../UiStates';
import ConnectProviderModal from '../../components/ConnectProviderModal';
import { PROVIDERS_CHANGED_EVENT } from '../../connectProviderLogic';
import {
  PREVIEW_PROVIDERS,
  groupProviders,
  methodBadgeLabel,
  type ProviderAuthMethod,
  type ProviderStatus,
} from '../../providersCatalog';

interface ProviderProbeResult {
  id: string;
  ok: boolean;
  kind: string;
  summary: string;
}

export default function SettingsProvidersPanel() {
  const available = isTauri();
  const [providers, setProviders] = useState<ProviderStatus[]>(available ? [] : PREVIEW_PROVIDERS);
  const [loading, setLoading] = useState(available);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [probeNotes, setProbeNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [showAdd, setShowAdd] = useState(false);
  const [showQuickConnect, setShowQuickConnect] = useState(false);

  const [newId, setNewId] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newMethod, setNewMethod] = useState<ProviderAuthMethod>('api_key');
  const [newBaseUrl, setNewBaseUrl] = useState('');
  const [newCliBin, setNewCliBin] = useState('');
  const [newModelHint, setNewModelHint] = useState('');

  const loadProviders = useCallback(async () => {
    if (!available) return;
    setLoading(true);
    setError('');
    try {
      const result = await invoke<ProviderStatus[]>('providers_list');
      setProviders(Array.isArray(result) ? result : []);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (available) void loadProviders();
  }, [available, loadProviders]);

  function replaceProvider(updated: ProviderStatus) {
    setProviders((prev) => {
      const exists = prev.some((p) => p.id === updated.id);
      return exists ? prev.map((p) => (p.id === updated.id ? updated : p)) : [...prev, updated];
    });
  }

  async function saveApiKey(id: string) {
    const value = (keyDrafts[id] ?? '').trim();
    if (!available || !value || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      const updated = await invoke<ProviderStatus>('providers_set_api_key', { id, apiKey: value });
      replaceProvider(updated);
      setKeyDrafts((prev) => ({ ...prev, [id]: '' }));
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT, { detail: { id: updated.id } }));
      setNotice(`Saved API key for ${updated.label} to OS Keychain / Vault`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleEnabled(item: ProviderStatus) {
    if (!available || busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const updated = await invoke<ProviderStatus>('providers_toggle', { id: item.id, enabled: !item.enabled });
      replaceProvider(updated);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function probeProvider(item: ProviderStatus) {
    if (!available || busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const res = await invoke<ProviderProbeResult>('providers_test', { id: item.id });
      setProbeNotes((prev) => ({ ...prev, [item.id]: { ok: res.ok, text: res.summary } }));
    } catch (reason) {
      setProbeNotes((prev) => ({ ...prev, [item.id]: { ok: false, text: String(reason) } }));
    } finally {
      setBusyId(null);
    }
  }

  async function removeCustom(item: ProviderStatus) {
    if (!available || busyId || !item.custom) return;
    setBusyId(item.id);
    setError('');
    setNotice('');
    try {
      await invoke<boolean>('providers_remove_custom', { id: item.id });
      setProviders((prev) => prev.filter((p) => p.id !== item.id));
      setNotice(`Removed custom provider ${item.label}`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setNotice(`Copied login command: ${command}`);
    } catch {
      setNotice(`Run in terminal: ${command}`);
    }
  }

  async function submitCustom(event: FormEvent) {
    event.preventDefault();
    if (!available || busyId) return;
    setBusyId('custom-add');
    setError('');
    setNotice('');
    try {
      const updated = await invoke<ProviderStatus>('providers_upsert_custom', {
        input: {
          id: newId.trim(),
          label: newLabel.trim(),
          authMethod: newMethod,
          baseUrl: newBaseUrl.trim() || null,
          cliBin: newCliBin.trim() || null,
          modelHint: newModelHint.trim() || null,
        },
      });
      replaceProvider(updated);
      setNewId('');
      setNewLabel('');
      setNewBaseUrl('');
      setNewCliBin('');
      setNewModelHint('');
      setShowAdd(false);
      setNotice(`Added provider ${updated.label}`);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusyId(null);
    }
  }

  const grouped = groupProviders(providers);

  function renderGroup(title: string, desc: string, items: ProviderStatus[]) {
    return (
      <div key={title} className="sp-group-block">
        <div className="sp-inline-pad">
          <strong className="sp-row-title">{title}</strong>
          <p className="sp-row-desc">{desc}</p>
        </div>
        <ul className="sp-rows">
          {items.map((item) => {
            const probe = probeNotes[item.id];
            const tagClass = !available
              ? 'sp-status-tag sp-status-tag--off'
              : item.ready
                ? 'sp-status-tag sp-status-tag--ok'
                : 'sp-status-tag sp-status-tag--warn';
            const tagLabel = !available
              ? 'Preview'
              : item.ready
                ? 'Ready'
                : 'Setup needed';

            return (
              <li key={item.id} className="sp-row">
                <div className="sp-row-label">
                  <div className="sp-control-inline">
                    <span className="sp-row-title">{item.label}</span>
                    <span className={tagClass}>{tagLabel}</span>
                    <span className="sp-status-tag sp-status-tag--off">{methodBadgeLabel(item.authMethod)}</span>
                  </div>
                  <p className="sp-row-desc">
                    {probe ? probe.text : item.statusSummary}
                    {item.baseUrl ? ` · ${item.baseUrl}` : ''}
                    {item.secretName ? ` · Vault: ${item.secretName}` : ''}
                  </p>
                </div>

                <div className="sp-row-control sp-control-inline">
                  {item.loginCommand && (
                    <button
                      type="button"
                      className="sp-btn sp-btn--quiet"
                      onClick={() => void copyCommand(item.loginCommand!)}
                    >
                      Copy login
                    </button>
                  )}

                  {available && item.authMethod === 'api_key' && (
                    <>
                      <input
                        className="sp-input"
                        type="password"
                        autoComplete="off"
                        placeholder={item.vaultKeyPresent ? 'Replace Vault key' : 'Paste API key'}
                        aria-label={`API key for ${item.label}`}
                        value={keyDrafts[item.id] ?? ''}
                        disabled={busyId !== null}
                        onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="sp-btn sp-btn--primary"
                        disabled={busyId !== null || !(keyDrafts[item.id] ?? '').trim()}
                        onClick={() => void saveApiKey(item.id)}
                      >
                        {busyId === item.id ? 'Saving' : 'Save key'}
                      </button>
                    </>
                  )}

                  {available && (
                    <>
                      <button
                        type="button"
                        className="sp-btn"
                        disabled={busyId !== null}
                        onClick={() => void probeProvider(item)}
                      >
                        Test
                      </button>
                      <button
                        type="button"
                        className="sp-btn sp-btn--quiet"
                        disabled={busyId !== null}
                        onClick={() => void toggleEnabled(item)}
                      >
                        {item.enabled ? 'Disable' : 'Enable'}
                      </button>
                    </>
                  )}

                  {available && item.custom && (
                    <button
                      type="button"
                      className="sp-btn sp-btn--danger"
                      disabled={busyId !== null}
                      onClick={() => void removeCustom(item)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <section className="sp-sheet" aria-labelledby="sp-heading-providers">
      <div className="sp-sheet-head">
        <div>
          <h2 id="sp-heading-providers">Providers &amp; auth</h2>
          <p>Use existing CLI subscriptions, Vault-backed API keys, OAuth CLIs, or zero-key local servers</p>
        </div>
        <div className="sp-control-inline">
          <button type="button" className="sp-btn" onClick={() => setShowQuickConnect(true)}>
            Quick connect
          </button>
          {available && (
            <>
              <button type="button" className="sp-btn" onClick={() => setShowAdd((v) => !v)}>
                {showAdd ? 'Close' : 'Add provider'}
              </button>
              <button
                type="button"
                className="sp-btn sp-btn--quiet"
                disabled={loading || busyId !== null}
                onClick={() => void loadProviders()}
              >
                Refresh
              </button>
            </>
          )}
        </div>
      </div>

      {!available && (
        <div className="sp-inline-pad">
          <div className="sp-empty-inline" role="status">
            <strong>Browser preview</strong>
            <p>Open the Tauri desktop app to detect signed-in CLIs, save API keys to the OS Keychain / Vault, and probe local servers</p>
          </div>
        </div>
      )}

      {error && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--error" role="alert">{error}</div>
        </div>
      )}

      {notice && (
        <div className="sp-inline-pad">
          <div className="sp-banner sp-banner--success" role="status">{notice}</div>
        </div>
      )}

      {available && showAdd && (
        <form className="sp-form-grid" onSubmit={(e) => void submitCustom(e)}>
          <div className="sp-field">
            <label htmlFor="sp-prov-id">Provider ID</label>
            <input id="sp-prov-id" className="sp-input" placeholder="deepseek-api" value={newId} onChange={(e) => setNewId(e.target.value)} required />
          </div>
          <div className="sp-field">
            <label htmlFor="sp-prov-label">Display name</label>
            <input id="sp-prov-label" className="sp-input" placeholder="DeepSeek API" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} required />
          </div>
          <div className="sp-field">
            <label htmlFor="sp-prov-method">Auth method</label>
            <select id="sp-prov-method" className="sp-input" value={newMethod} onChange={(e) => setNewMethod(e.target.value as ProviderAuthMethod)}>
              <option value="api_key">API key (Vault)</option>
              <option value="subscription">Subscription CLI</option>
              <option value="oauth">OAuth CLI</option>
              <option value="local">Local (No key)</option>
            </select>
          </div>
          {(newMethod === 'api_key' || newMethod === 'local') && (
            <div className="sp-field">
              <label htmlFor="sp-prov-url">Base URL</label>
              <input id="sp-prov-url" className="sp-input" placeholder={newMethod === 'local' ? 'http://127.0.0.1:11434/v1' : 'https://api.deepseek.com/v1'} value={newBaseUrl} onChange={(e) => setNewBaseUrl(e.target.value)} required />
            </div>
          )}
          {(newMethod === 'subscription' || newMethod === 'oauth') && (
            <div className="sp-field">
              <label htmlFor="sp-prov-cli">CLI binary</label>
              <input id="sp-prov-cli" className="sp-input" placeholder="my-cli" value={newCliBin} onChange={(e) => setNewCliBin(e.target.value)} required />
            </div>
          )}
          <div className="sp-field">
            <label htmlFor="sp-prov-model">Model hint (optional)</label>
            <input id="sp-prov-model" className="sp-input" placeholder="deepseek-chat" value={newModelHint} onChange={(e) => setNewModelHint(e.target.value)} />
          </div>
          <div className="sp-control-inline">
            <button type="submit" className="sp-btn sp-btn--primary" disabled={busyId !== null}>
              Save provider
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="sp-inline-pad">
          <LoadingSkeleton label="Loading providers" count={4} variant="row" />
        </div>
      ) : (
        <>
          {renderGroup(
            'Subscriptions & OAuth CLIs',
            'Reuse existing Claude, Codex/ChatGPT, Gemini, or OpenCode sign-ins without duplicating tokens',
            grouped.subscriptions,
          )}
          {renderGroup(
            'API key providers (Vault)',
            'Keys are stored write-only in the OS Keychain or 0600 file vault and never echoed back',
            grouped.apiKeys,
          )}
          {renderGroup(
            'Local endpoints (No key)',
            'Loopback OpenAI-compatible servers probed over TCP with zero cloud credentials',
            grouped.local,
          )}
        </>
      )}
      <ConnectProviderModal
        open={showQuickConnect}
        onClose={() => setShowQuickConnect(false)}
        onConnected={replaceProvider}
      />
    </section>
  );
}
