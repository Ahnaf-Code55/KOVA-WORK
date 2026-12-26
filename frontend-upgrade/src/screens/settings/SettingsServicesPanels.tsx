import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { LoadingSkeleton } from '../../UiStates';

export type SettingsPanelProps = {
  onNavigate: (page: string) => void;
};

type RelayStatus = {
  running: boolean;
  host: string;
  port: number;
  url: string;
  authEnabled: boolean;
  rooms: number;
  totalMessages: number;
};

type EventStreamStatus = {
  running: boolean;
  port: number;
  url: string;
  subscribers: number;
  buffered: number;
  droppedEvents: number;
};

type WebhookServerStatus = {
  running: boolean;
  port: number;
  url: string;
  eventCount: number;
};

type DaemonStatus = {
  running: boolean;
  port: number;
  url: string;
  extensionConnected?: boolean;
};

type DaemonStartResult = DaemonStatus & {
  token: string;
};

type SmtpStatus = {
  configured: boolean;
  hostPresent: boolean;
  userPresent: boolean;
  passPresent: boolean;
  fromAddrPresent: boolean;
};

type DesktopToolId = 'deskdive' | 'freefall';

type DesktopToolStatus = {
  id: string;
  installed: boolean;
  path?: string | null;
  doctorOk: boolean;
  doctorSummary?: string | null;
  doctorStatus: string | null;
  failedChecks: string[];
  installHint: string;
};

type ServiceKey = 'relay' | 'events' | 'webhook' | 'daemon';

type PortParseResult =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

const DEFAULT_RELAY_PORT = 48120;
const DEFAULT_EVENT_PORT = 48125;
const DEFAULT_WEBHOOK_PORT = 47821;
const DEFAULT_DAEMON_PORT = 48129;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001F\u007F-\u009F]/;

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || 'Request failed';
}

function parseOptionalPort(raw: string): PortParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Enter a port between 1024 and 65535' };
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    return { ok: false, error: 'Enter a port between 1024 and 65535' };
  }
  return { ok: true, value };
}

function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  return trimmed === '' || trimmed === '127.0.0.1' || trimmed === 'localhost' || trimmed === '::1';
}

function openVaultSection() {
  window.location.hash = '#settings=vault';
}

function serviceTagClass(running: boolean | undefined, hasError: boolean): string {
  if (hasError && running === undefined) return 'sp-status-tag sp-status-tag--warn';
  return running ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--off';
}

function serviceTagLabel(running: boolean | undefined, hasError: boolean): string {
  if (hasError && running === undefined) return 'Unavailable';
  return running ? 'Running' : 'Stopped';
}

export function LocalServersPanel({ onNavigate }: SettingsPanelProps) {
  const available = isTauri();
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const [loading, setLoading] = useState(available);
  const [refreshing, setRefreshing] = useState(false);
  const [busyService, setBusyService] = useState<ServiceKey | null>(null);
  const [notice, setNotice] = useState('');

  const [relay, setRelay] = useState<RelayStatus | null>(null);
  const [events, setEvents] = useState<EventStreamStatus | null>(null);
  const [webhook, setWebhook] = useState<WebhookServerStatus | null>(null);
  const [daemon, setDaemon] = useState<DaemonStatus | null>(null);
  const [daemonToken, setDaemonToken] = useState('');
  const [daemonCopied, setDaemonCopied] = useState(false);

  const [relayError, setRelayError] = useState('');
  const [eventsError, setEventsError] = useState('');
  const [webhookError, setWebhookError] = useState('');
  const [daemonError, setDaemonError] = useState('');

  const [relayPort, setRelayPort] = useState('');
  const [relayHost, setRelayHost] = useState('127.0.0.1');
  const [eventsPort, setEventsPort] = useState('');
  const [webhookPort, setWebhookPort] = useState('');
  const [daemonPort, setDaemonPort] = useState('');

  const [relayPortError, setRelayPortError] = useState('');
  const [relayHostError, setRelayHostError] = useState('');
  const [eventsPortError, setEventsPortError] = useState('');
  const [webhookPortError, setWebhookPortError] = useState('');
  const [daemonPortError, setDaemonPortError] = useState('');

  const loadStatuses = useCallback(async (isInitial: boolean) => {
    if (!available) return;
    const reqId = ++requestIdRef.current;
    if (isInitial) setLoading(true);
    else setRefreshing(true);

    const [relayResult, eventsResult, webhookResult, daemonResult] = await Promise.allSettled([
      invoke<RelayStatus>('relay_status'),
      invoke<EventStreamStatus>('event_stream_status'),
      invoke<WebhookServerStatus>('webhook_server_status'),
      invoke<DaemonStatus>('daemon_status'),
    ]);

    if (!mountedRef.current || reqId !== requestIdRef.current) return;

    if (relayResult.status === 'fulfilled') {
      setRelay(relayResult.value);
      setRelayError('');
    } else {
      setRelayError(errorMessage(relayResult.reason));
    }

    if (eventsResult.status === 'fulfilled') {
      setEvents(eventsResult.value);
      setEventsError('');
    } else {
      setEventsError(errorMessage(eventsResult.reason));
    }

    if (webhookResult.status === 'fulfilled') {
      setWebhook(webhookResult.value);
      setWebhookError('');
    } else {
      setWebhookError(errorMessage(webhookResult.reason));
    }

    if (daemonResult.status === 'fulfilled') {
      setDaemon(daemonResult.value);
      setDaemonError('');
    } else {
      setDaemonError(errorMessage(daemonResult.reason));
    }

    setLoading(false);
    setRefreshing(false);
  }, [available]);

  useEffect(() => {
    mountedRef.current = true;
    if (available) {
      void loadStatuses(true);
    } else {
      setLoading(false);
    }
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, [available, loadStatuses]);

  async function handleRelayToggle() {
    if (!available || busyService) return;
    setNotice('');
    setRelayError('');

    if (relay?.running) {
      setBusyService('relay');
      requestIdRef.current += 1;
      try {
        const next = await invoke<RelayStatus>('relay_stop');
        if (!mountedRef.current) return;
        setRelay(next);
        setNotice('Shared Office Relay stopped');
      } catch (reason) {
        if (!mountedRef.current) return;
        setRelayError(errorMessage(reason));
      } finally {
        if (mountedRef.current) setBusyService(null);
      }
      return;
    }

    const parsedPort = parseOptionalPort(relayPort);
    setRelayPortError(parsedPort.ok ? '' : parsedPort.error);
    const trimmedHost = relayHost.trim();
    const hostInvalid = trimmedHost.length > 0 && CONTROL_OR_SPACE_RE.test(trimmedHost);
    setRelayHostError(hostInvalid ? 'Enter a valid host address with no spaces' : '');
    if (!parsedPort.ok || hostInvalid) return;

    const payload: { port?: number; bindHost?: string } = {};
    if (parsedPort.value !== undefined) payload.port = parsedPort.value;
    if (trimmedHost) payload.bindHost = trimmedHost;

    setBusyService('relay');
    requestIdRef.current += 1;
    try {
      const next = await invoke<RelayStatus>('relay_start', payload);
      if (!mountedRef.current) return;
      setRelay(next);
      setNotice('Shared Office Relay started');
    } catch (reason) {
      if (!mountedRef.current) return;
      setRelayError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyService(null);
    }
  }

  async function handleEventsToggle() {
    if (!available || busyService) return;
    setNotice('');
    setEventsError('');

    if (events?.running) {
      setBusyService('events');
      requestIdRef.current += 1;
      try {
        const next = await invoke<EventStreamStatus>('event_stream_stop');
        if (!mountedRef.current) return;
        setEvents(next);
        setNotice('Live event stream stopped');
      } catch (reason) {
        if (!mountedRef.current) return;
        setEventsError(errorMessage(reason));
      } finally {
        if (mountedRef.current) setBusyService(null);
      }
      return;
    }

    const parsedPort = parseOptionalPort(eventsPort);
    setEventsPortError(parsedPort.ok ? '' : parsedPort.error);
    if (!parsedPort.ok) return;

    const payload: { port?: number } = {};
    if (parsedPort.value !== undefined) payload.port = parsedPort.value;

    setBusyService('events');
    requestIdRef.current += 1;
    try {
      const next = await invoke<EventStreamStatus>('event_stream_start', payload);
      if (!mountedRef.current) return;
      setEvents(next);
      setNotice('Live event stream started');
    } catch (reason) {
      if (!mountedRef.current) return;
      setEventsError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyService(null);
    }
  }

  async function handleWebhookToggle() {
    if (!available || busyService) return;
    setNotice('');
    setWebhookError('');

    if (webhook?.running) {
      setBusyService('webhook');
      requestIdRef.current += 1;
      try {
        const next = await invoke<WebhookServerStatus>('webhook_server_stop');
        if (!mountedRef.current) return;
        setWebhook(next);
        setNotice('Webhook server stopped');
      } catch (reason) {
        if (!mountedRef.current) return;
        setWebhookError(errorMessage(reason));
      } finally {
        if (mountedRef.current) setBusyService(null);
      }
      return;
    }

    const parsedPort = parseOptionalPort(webhookPort);
    setWebhookPortError(parsedPort.ok ? '' : parsedPort.error);
    if (!parsedPort.ok) return;

    const payload: { port?: number } = {};
    if (parsedPort.value !== undefined) payload.port = parsedPort.value;

    setBusyService('webhook');
    requestIdRef.current += 1;
    try {
      const next = await invoke<WebhookServerStatus>('webhook_server_start', payload);
      if (!mountedRef.current) return;
      setWebhook(next);
      setNotice('Webhook server started');
    } catch (reason) {
      if (!mountedRef.current) return;
      setWebhookError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyService(null);
    }
  }

  async function handleDaemonToggle() {
    if (!available || busyService) return;
    setNotice('');
    setDaemonError('');
    setDaemonCopied(false);

    if (daemon?.running) {
      setBusyService('daemon');
      requestIdRef.current += 1;
      try {
        const next = await invoke<DaemonStatus>('daemon_stop');
        if (!mountedRef.current) return;
        setDaemon(next);
        setDaemonToken('');
        setNotice('Agent daemon stopped and bearer token cleared');
      } catch (reason) {
        if (!mountedRef.current) return;
        setDaemonError(errorMessage(reason));
      } finally {
        if (mountedRef.current) setBusyService(null);
      }
      return;
    }

    const parsedPort = parseOptionalPort(daemonPort);
    setDaemonPortError(parsedPort.ok ? '' : parsedPort.error);
    if (!parsedPort.ok) return;

    const payload: { port?: number } = {};
    if (parsedPort.value !== undefined) payload.port = parsedPort.value;

    setBusyService('daemon');
    requestIdRef.current += 1;
    try {
      const started = await invoke<DaemonStartResult>('daemon_start', payload);
      if (!mountedRef.current) return;
      setDaemon({
        running: started.running,
        port: started.port,
        url: started.url,
        extensionConnected: started.extensionConnected,
      });
      setDaemonToken(started.token);
      setNotice('Agent daemon started on loopback');
    } catch (reason) {
      if (!mountedRef.current) return;
      setDaemonError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyService(null);
    }
  }

  function copyDaemonToken() {
    if (!daemonToken) return;
    void navigator.clipboard?.writeText(daemonToken);
    setDaemonCopied(true);
    window.setTimeout(() => {
      if (mountedRef.current) setDaemonCopied(false);
    }, 1500);
  }

  async function copyDaemonPairing() {
    if (!daemonToken || !daemon?.url) return;
    setDaemonError('');
    if (!navigator.clipboard?.writeText) {
      setDaemonError('Clipboard access is unavailable in this environment');
      return;
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify({ daemonUrl: daemon.url, token: daemonToken }));
      if (!mountedRef.current) return;
      setNotice(`Copied daemon pairing config (port ${daemon.port})`);
    } catch {
      if (!mountedRef.current) return;
      setDaemonError('Could not copy daemon pairing config to clipboard');
    }
  }

  if (!available) {
    return (
      <section className="sp-sheet" aria-labelledby="sp-heading-services">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-services">Local servers</h2>
            <p>Manage Shared Office Relay, the live event stream, and the webhook listener</p>
          </div>
        </div>
        <div className="sp-empty-inline" role="status">
          <strong>Desktop app required</strong>
          <p>Local server controls run only inside the Tauri desktop app</p>
        </div>
      </section>
    );
  }

  const relayNonLoopback = !isLoopbackHost(relayHost);
  const relayBusy = busyService === 'relay';
  const eventsBusy = busyService === 'events';
  const webhookBusy = busyService === 'webhook';
  const daemonBusy = busyService === 'daemon';
  const controlsDisabled = refreshing || busyService !== null;

  return (
    <>
      {notice && (
        <div className="sp-banner sp-banner--success" role="status" style={{ marginTop: 0 }}>
          <span>{notice}</span>
        </div>
      )}

      <section className="sp-sheet" aria-labelledby="sp-heading-services">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-services">Shared Office Relay</h2>
            <p>Local HTTP relay for Shared Office rooms and message envelopes</p>
          </div>
          <div className="sp-control-inline">
            <span className={serviceTagClass(relay?.running, Boolean(relayError))}>
              {serviceTagLabel(relay?.running, Boolean(relayError))}
            </span>
            <button
              type="button"
              className="sp-btn sp-btn--quiet"
              disabled={controlsDisabled || loading}
              onClick={() => {
                setNotice('');
                void loadStatuses(false);
              }}
            >
              {refreshing ? 'Refreshing' : 'Refresh'}
            </button>
            <button
              type="button"
              className="sp-btn"
              onClick={() => onNavigate('Recent')}
            >
              Open Relay chat
            </button>
            <button
              type="button"
              className={relay?.running ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}
              disabled={controlsDisabled || loading}
              onClick={() => void handleRelayToggle()}
            >
              {relayBusy ? (relay?.running ? 'Stopping' : 'Starting') : (relay?.running ? 'Stop' : 'Start')}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading local server status" count={3} variant="row" />
          </div>
        ) : (
          <>
            {relayError && (
              <div className="sp-inline-pad">
                <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
                  <span>{relayError}</span>
                </div>
              </div>
            )}

            {relay && (
              <div className="sp-table-wrap">
                <table className="sp-kv-table">
                  <tbody>
                    <tr>
                      <th scope="row">URL</th>
                      <td><span className="sp-mono">{relay.url}</span></td>
                    </tr>
                    <tr>
                      <th scope="row">Auth</th>
                      <td>
                        <span className={relay.authEnabled ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--off'}>
                          {relay.authEnabled ? 'Token set' : 'No token'}
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">Rooms</th>
                      <td>{relay.rooms}</td>
                    </tr>
                    <tr>
                      <th scope="row">Messages</th>
                      <td>{relay.totalMessages}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <div className="sp-form-grid">
              <div className="sp-field">
                <label htmlFor="sp-relay-port">Port (optional)</label>
                <input
                  id="sp-relay-port"
                  className="sp-input sp-input--num"
                  type="text"
                  inputMode="numeric"
                  placeholder={String(DEFAULT_RELAY_PORT)}
                  value={relayPort}
                  disabled={controlsDisabled || Boolean(relay?.running)}
                  aria-invalid={Boolean(relayPortError)}
                  aria-describedby={relayPortError ? 'sp-relay-port-err' : undefined}
                  onChange={(event) => {
                    setRelayPort(event.target.value);
                    if (relayPortError) setRelayPortError('');
                  }}
                />
                {relayPortError && (
                  <p id="sp-relay-port-err" className="sp-field-error" role="alert">{relayPortError}</p>
                )}
              </div>

              <div className="sp-field">
                <label htmlFor="sp-relay-host">Bind host</label>
                <input
                  id="sp-relay-host"
                  className="sp-input"
                  type="text"
                  placeholder="127.0.0.1"
                  value={relayHost}
                  disabled={controlsDisabled || Boolean(relay?.running)}
                  aria-invalid={Boolean(relayHostError)}
                  aria-describedby={relayHostError ? 'sp-relay-host-err' : undefined}
                  onChange={(event) => {
                    setRelayHost(event.target.value);
                    if (relayHostError) setRelayHostError('');
                  }}
                />
                {relayHostError && (
                  <p id="sp-relay-host-err" className="sp-field-error" role="alert">{relayHostError}</p>
                )}
              </div>
            </div>

            {relayNonLoopback && (
              <ul className="sp-rows" style={{ borderTop: '1px solid var(--line-soft)' }}>
                <li className="sp-row">
                  <div className="sp-row-label">
                    <div className="sp-control-inline">
                      <span className="sp-status-tag sp-status-tag--warn">Non-loopback bind</span>
                      <span className="sp-row-title">Secret token required</span>
                    </div>
                    <p className="sp-row-desc">
                      Binding outside loopback fails closed unless <code className="sp-mono">relay_token</code> is saved in Secret vault
                    </p>
                  </div>
                  <div className="sp-row-control">
                    <button type="button" className="sp-btn" onClick={openVaultSection}>
                      Open Secret vault
                    </button>
                  </div>
                </li>
              </ul>
            )}
          </>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-events">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-events">Live event stream (SSE)</h2>
            <p>Loopback server-sent events feed for live harness activity</p>
          </div>
          <div className="sp-control-inline">
            <span className={serviceTagClass(events?.running, Boolean(eventsError))}>
              {serviceTagLabel(events?.running, Boolean(eventsError))}
            </span>
            <button
              type="button"
              className="sp-btn"
              onClick={() => onNavigate('Live dashboard')}
            >
              Open Live dashboard
            </button>
            <button
              type="button"
              className={events?.running ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}
              disabled={controlsDisabled || loading}
              onClick={() => void handleEventsToggle()}
            >
              {eventsBusy ? (events?.running ? 'Stopping' : 'Starting') : (events?.running ? 'Stop' : 'Start')}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading event stream status" count={2} variant="row" />
          </div>
        ) : (
          <>
            {eventsError && (
              <div className="sp-inline-pad">
                <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
                  <span>{eventsError}</span>
                </div>
              </div>
            )}

            {events && (
              <div className="sp-table-wrap">
                <table className="sp-kv-table">
                  <tbody>
                    <tr>
                      <th scope="row">URL</th>
                      <td><span className="sp-mono">{events.url}</span></td>
                    </tr>
                    <tr>
                      <th scope="row">Subscribers</th>
                      <td>{events.subscribers}</td>
                    </tr>
                    <tr>
                      <th scope="row">Buffered</th>
                      <td>{events.buffered}</td>
                    </tr>
                    <tr>
                      <th scope="row">Dropped events</th>
                      <td>{events.droppedEvents}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <div className="sp-form-grid">
              <div className="sp-field">
                <label htmlFor="sp-events-port">Port (optional)</label>
                <input
                  id="sp-events-port"
                  className="sp-input sp-input--num"
                  type="text"
                  inputMode="numeric"
                  placeholder={String(DEFAULT_EVENT_PORT)}
                  value={eventsPort}
                  disabled={controlsDisabled || Boolean(events?.running)}
                  aria-invalid={Boolean(eventsPortError)}
                  aria-describedby={eventsPortError ? 'sp-events-port-err' : undefined}
                  onChange={(event) => {
                    setEventsPort(event.target.value);
                    if (eventsPortError) setEventsPortError('');
                  }}
                />
                {eventsPortError && (
                  <p id="sp-events-port-err" className="sp-field-error" role="alert">{eventsPortError}</p>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-webhooks">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-webhooks">Webhook server</h2>
            <p>Loopback HTTP listener for incoming webhook triggers</p>
          </div>
          <div className="sp-control-inline">
            <span className={serviceTagClass(webhook?.running, Boolean(webhookError))}>
              {serviceTagLabel(webhook?.running, Boolean(webhookError))}
            </span>
            <button
              type="button"
              className="sp-btn"
              onClick={() => onNavigate('Webhook server')}
            >
              Open Webhook server
            </button>
            <button
              type="button"
              className={webhook?.running ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}
              disabled={controlsDisabled || loading}
              onClick={() => void handleWebhookToggle()}
            >
              {webhookBusy ? (webhook?.running ? 'Stopping' : 'Starting') : (webhook?.running ? 'Stop' : 'Start')}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading webhook server status" count={2} variant="row" />
          </div>
        ) : (
          <>
            {webhookError && (
              <div className="sp-inline-pad">
                <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
                  <span>{webhookError}</span>
                </div>
              </div>
            )}

            {webhook && (
              <div className="sp-table-wrap">
                <table className="sp-kv-table">
                  <tbody>
                    <tr>
                      <th scope="row">URL</th>
                      <td><span className="sp-mono">{webhook.url}</span></td>
                    </tr>
                    <tr>
                      <th scope="row">Received events</th>
                      <td>{webhook.eventCount}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <div className="sp-form-grid">
              <div className="sp-field">
                <label htmlFor="sp-webhook-port">Port (optional)</label>
                <input
                  id="sp-webhook-port"
                  className="sp-input sp-input--num"
                  type="text"
                  inputMode="numeric"
                  placeholder={String(DEFAULT_WEBHOOK_PORT)}
                  value={webhookPort}
                  disabled={controlsDisabled || Boolean(webhook?.running)}
                  aria-invalid={Boolean(webhookPortError)}
                  aria-describedby={webhookPortError ? 'sp-webhook-port-err' : undefined}
                  onChange={(event) => {
                    setWebhookPort(event.target.value);
                    if (webhookPortError) setWebhookPortError('');
                  }}
                />
                {webhookPortError && (
                  <p id="sp-webhook-port-err" className="sp-field-error" role="alert">{webhookPortError}</p>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-daemon">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-daemon">Agent daemon (HTTP)</h2>
            <p>Authenticated loopback API for sessions, FTS5 memory, and Rust engine runs</p>
          </div>
          <div className="sp-control-inline">
            <span className={serviceTagClass(daemon?.running, Boolean(daemonError))}>
              {serviceTagLabel(daemon?.running, Boolean(daemonError))}
            </span>
            <button
              type="button"
              className={daemon?.running ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}
              disabled={controlsDisabled || loading}
              onClick={() => void handleDaemonToggle()}
            >
              {daemonBusy ? (daemon?.running ? 'Stopping' : 'Starting') : (daemon?.running ? 'Stop' : 'Start')}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Loading agent daemon status" count={2} variant="row" />
          </div>
        ) : (
          <>
            {daemonError && (
              <div className="sp-inline-pad">
                <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
                  <span>{daemonError}</span>
                </div>
              </div>
            )}

            {daemon && (
              <div className="sp-table-wrap">
                <table className="sp-kv-table">
                  <tbody>
                    <tr>
                      <th scope="row">URL</th>
                      <td><span className="sp-mono">{daemon.url}</span></td>
                    </tr>
                    <tr>
                      <th scope="row">Routes</th>
                      <td><span className="sp-mono">/health · /v1/sessions · /v1/memory · /v1/runs</span></td>
                    </tr>
                    {typeof daemon.extensionConnected === 'boolean' && (
                      <tr>
                        <th scope="row">Browser extension</th>
                        <td>
                          <span className={daemon.extensionConnected ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--off'}>
                            {daemon.extensionConnected ? 'Companion connected' : 'Not connected'}
                          </span>
                        </td>
                      </tr>
                    )}
                    <tr>
                      <th scope="row">Bearer token</th>
                      <td>
                        {daemonToken ? (
                          <div className="sp-control-inline">
                            <span className="sp-row-desc">Issued in memory</span>
                            <button type="button" className="sp-btn" onClick={copyDaemonToken}>
                              {daemonCopied ? 'Copied' : 'Copy token'}
                            </button>
                            <button type="button" className="sp-btn" onClick={() => void copyDaemonPairing()}>
                              Copy extension pairing
                            </button>
                            <span className="sp-row-desc">In memory only — cleared on Stop</span>
                          </div>
                        ) : (
                          <span className="sp-row-desc">
                            {daemon.running ? 'Issued on start (hidden after refresh)' : 'Generated on start (256-bit CSPRNG)'}
                          </span>
                        )}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <div className="sp-form-grid">
              <div className="sp-field">
                <label htmlFor="sp-daemon-port">Port (optional)</label>
                <input
                  id="sp-daemon-port"
                  className="sp-input sp-input--num"
                  type="text"
                  inputMode="numeric"
                  placeholder={String(DEFAULT_DAEMON_PORT)}
                  value={daemonPort}
                  disabled={controlsDisabled || Boolean(daemon?.running)}
                  aria-invalid={Boolean(daemonPortError)}
                  aria-describedby={daemonPortError ? 'sp-daemon-port-err' : undefined}
                  onChange={(event) => {
                    setDaemonPort(event.target.value);
                    if (daemonPortError) setDaemonPortError('');
                  }}
                />
                {daemonPortError && (
                  <p id="sp-daemon-port-err" className="sp-field-error" role="alert">{daemonPortError}</p>
                )}
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
}

export function IntegrationsPanel(_props: SettingsPanelProps) {
  const available = isTauri();
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const [loading, setLoading] = useState(available);
  const [refreshing, setRefreshing] = useState(false);

  const [smtp, setSmtp] = useState<SmtpStatus | null>(null);
  const [smtpError, setSmtpError] = useState('');

  const [tools, setTools] = useState<Record<DesktopToolId, DesktopToolStatus | null>>({
    deskdive: null,
    freefall: null,
  });
  const [toolErrors, setToolErrors] = useState<Record<DesktopToolId, string>>({
    deskdive: '',
    freefall: '',
  });

  const loadAll = useCallback(async (isInitial: boolean) => {
    if (!available) return;
    const reqId = ++requestIdRef.current;
    if (isInitial) setLoading(true);
    else setRefreshing(true);

    const [smtpResult, deskdiveResult, freefallResult] = await Promise.allSettled([
      invoke<SmtpStatus>('smtp_status'),
      invoke<DesktopToolStatus>('desktop_control_status', { id: 'deskdive' }),
      invoke<DesktopToolStatus>('desktop_control_status', { id: 'freefall' }),
    ]);

    if (!mountedRef.current || reqId !== requestIdRef.current) return;

    if (smtpResult.status === 'fulfilled') {
      setSmtp(smtpResult.value);
      setSmtpError('');
    } else {
      setSmtpError(errorMessage(smtpResult.reason));
    }

    setTools({
      deskdive: deskdiveResult.status === 'fulfilled' ? deskdiveResult.value : null,
      freefall: freefallResult.status === 'fulfilled' ? freefallResult.value : null,
    });
    setToolErrors({
      deskdive: deskdiveResult.status === 'rejected' ? errorMessage(deskdiveResult.reason) : '',
      freefall: freefallResult.status === 'rejected' ? errorMessage(freefallResult.reason) : '',
    });

    setLoading(false);
    setRefreshing(false);
  }, [available]);

  useEffect(() => {
    mountedRef.current = true;
    if (available) {
      void loadAll(true);
    } else {
      setLoading(false);
    }
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, [available, loadAll]);

  if (!available) {
    return (
      <section className="sp-sheet" aria-labelledby="sp-heading-integrations">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-integrations">Integrations</h2>
            <p>SMTP email credential presence and desktop control tool checks</p>
          </div>
        </div>
        <div className="sp-empty-inline" role="status">
          <strong>Desktop app required</strong>
          <p>Integration checks run only inside the Tauri desktop app</p>
        </div>
      </section>
    );
  }

  const smtpRows: Array<{ key: string; role: string; present: boolean; required: boolean }> = smtp
    ? [
        { key: 'SMTP_HOST', role: 'Mail server host (required)', present: smtp.hostPresent, required: true },
        { key: 'SMTP_USER', role: 'Account username (required)', present: smtp.userPresent, required: true },
        { key: 'SMTP_PASS', role: 'Account password (required)', present: smtp.passPresent, required: true },
        { key: 'SMTP_FROM', role: 'Sender address (optional)', present: smtp.fromAddrPresent, required: false },
      ]
    : [];

  const toolOrder: DesktopToolId[] = ['deskdive', 'freefall'];

  return (
    <>
      <section className="sp-sheet" aria-labelledby="sp-heading-integrations">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-integrations">SMTP email</h2>
            <p>Credential presence in Secret vault without exposing values</p>
          </div>
          <div className="sp-control-inline">
            {smtp ? (
              <span className={smtp.configured ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--warn'}>
                {smtp.configured ? 'Configured' : 'Incomplete'}
              </span>
            ) : smtpError ? (
              <span className="sp-status-tag sp-status-tag--warn">Unavailable</span>
            ) : null}
            <button
              type="button"
              className="sp-btn sp-btn--quiet"
              disabled={refreshing || loading}
              onClick={() => void loadAll(false)}
            >
              {refreshing ? 'Refreshing' : 'Refresh'}
            </button>
            <button type="button" className="sp-btn" onClick={openVaultSection}>
              Open Secret vault
            </button>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Checking SMTP credential presence" count={3} variant="row" />
          </div>
        ) : (
          <>
            {smtpError && (
              <div className="sp-inline-pad">
                <div className="sp-banner sp-banner--error" role="alert" style={{ marginTop: 0 }}>
                  <span>{smtpError}</span>
                </div>
              </div>
            )}

            {smtp && (
              <div className="sp-table-wrap">
                <table className="sp-data-table">
                  <thead>
                    <tr>
                      <th scope="col">Secret key</th>
                      <th scope="col">Role</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {smtpRows.map((row) => (
                      <tr key={row.key}>
                        <td><span className="sp-mono">{row.key}</span></td>
                        <td>{row.role}</td>
                        <td>
                          <span
                            className={
                              row.present
                                ? 'sp-status-tag sp-status-tag--ok'
                                : row.required
                                  ? 'sp-status-tag sp-status-tag--warn'
                                  : 'sp-status-tag sp-status-tag--off'
                            }
                          >
                            {row.present ? 'Present' : 'Missing'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      <section className="sp-sheet" aria-labelledby="sp-heading-desktop-tools">
        <div className="sp-sheet-head">
          <div>
            <h2 id="sp-heading-desktop-tools">Desktop control tools</h2>
            <p>External CLI binaries detected on PATH</p>
          </div>
        </div>

        {loading ? (
          <div className="sp-inline-pad">
            <LoadingSkeleton label="Checking desktop control tools" count={2} variant="row" />
          </div>
        ) : (
          <div className="sp-table-wrap">
            <table className="sp-data-table">
              <thead>
                <tr>
                  <th scope="col">Tool</th>
                  <th scope="col">Status</th>
                  <th scope="col">Doctor check</th>
                  <th scope="col">Path or install hint</th>
                </tr>
              </thead>
              <tbody>
                {toolOrder.map((id) => {
                  const status = tools[id];
                  const err = toolErrors[id];
                  if (err && !status) {
                    return (
                      <tr key={id}>
                        <td><span className="sp-mono">{id}</span></td>
                        <td><span className="sp-status-tag sp-status-tag--warn">Unavailable</span></td>
                        <td>Not run</td>
                        <td>{err}</td>
                      </tr>
                    );
                  }
                  if (!status) {
                    return (
                      <tr key={id}>
                        <td><span className="sp-mono">{id}</span></td>
                        <td><span className="sp-status-tag sp-status-tag--off">Unknown</span></td>
                        <td>Not run</td>
                        <td>No data returned</td>
                      </tr>
                    );
                  }

                  const hasDoctor = id === 'deskdive' && status.installed;
                  return (
                    <tr key={id}>
                      <td><span className="sp-mono">{status.id}</span></td>
                      <td>
                        <span className={status.installed ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--off'}>
                          {status.installed ? 'Installed' : 'Missing'}
                        </span>
                      </td>
                      <td>
                        {hasDoctor ? (
                          <div className="sp-control-inline">
                            <span className={status.doctorOk ? 'sp-status-tag sp-status-tag--ok' : 'sp-status-tag sp-status-tag--warn'}>
                              {status.doctorOk ? 'Passed' : status.doctorStatus === 'issues' ? 'Issues' : 'Failed'}
                            </span>
                            {status.doctorSummary && (
                              <span className="sp-mono">{status.doctorSummary}</span>
                            )}
                            {status.doctorStatus === 'issues' && status.failedChecks.length > 0 && (
                              <ul className="sp-failed-checks">
                                {status.failedChecks.map((check) => <li key={check}>{check}</li>)}
                              </ul>
                            )}
                          </div>
                        ) : (
                          <span>{status.installed ? 'Not applicable' : 'Not installed'}</span>
                        )}
                      </td>
                      <td>
                        <span className="sp-mono">
                          {status.installed && status.path ? status.path : status.installHint}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

export function ExtensionsSettingsPanel({ onNavigate }: SettingsPanelProps) {
  return (
    <section className="sp-sheet" aria-labelledby="sp-heading-extensions">
      <div className="sp-sheet-head">
        <div>
          <h2 id="sp-heading-extensions">Extensions</h2>
          <p>Unified registry for external MCP servers and local plugin or skill bundles</p>
        </div>
        <button type="button" className="sp-btn" onClick={() => onNavigate('Extensions')}>
          Open Extensions
        </button>
      </div>
      <ul className="sp-rows">
        <li className="sp-row">
          <div className="sp-row-label">
            <span className="sp-row-title">MCP servers</span>
            <p className="sp-row-desc">Register stdio binaries or HTTPS endpoints, reference Vault keys by name, and inspect discovered tools</p>
          </div>
          <div className="sp-row-control">
            <span className="sp-provenance">stdio · https</span>
          </div>
        </li>
        <li className="sp-row">
          <div className="sp-row-label">
            <span className="sp-row-title">Plugins &amp; skills</span>
            <p className="sp-row-desc">Inspect plugin.json or SKILL.md manifests, enable or disable bundles, and remove them without executing install scripts</p>
          </div>
          <div className="sp-row-control">
            <span className="sp-provenance">Manifest preview</span>
          </div>
        </li>
      </ul>
      <div className="sp-inline-pad">
        <div className="sp-banner" role="status">
          <span>MCP tools and enabled skills bind to new Kova Work sessions. Raw secrets stay in Vault and are never sent to this screen.</span>
        </div>
      </div>
    </section>
  );
}
