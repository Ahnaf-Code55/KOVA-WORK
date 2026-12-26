import type { ProviderStatus } from './providersCatalog.ts';

export const PROVIDERS_CHANGED_EVENT = 'kova:providers-changed';
export const MAX_API_KEY_LENGTH = 512;

export type ApiKeyValidationResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Returns providers that can be connected via a single API key stored in Vault.
 * Requires `authMethod === 'api_key'` and a non-empty `secretName`.
 */
export function connectableProviders(items: readonly ProviderStatus[]): ProviderStatus[] {
  return items.filter(
    (item) =>
      item.authMethod === 'api_key' &&
      typeof item.secretName === 'string' &&
      item.secretName.trim().length > 0,
  );
}

/**
 * Filters connectable API-key providers by query (id, label, secretName, envVar).
 * Tolerates a leading `/connect` prefix so slash-command arguments work directly.
 */
export function filterConnectProviders(
  items: readonly ProviderStatus[],
  query: string,
): ProviderStatus[] {
  const connectable = connectableProviders(items);
  const cleaned = query.trim().replace(/^\/connect\b\s*/i, '').trim().toLowerCase();
  if (!cleaned) return connectable;

  return connectable.filter((item) => {
    const fields = [item.id, item.label, item.secretName ?? '', item.envVar ?? ''];
    return fields.some((field) => field.toLowerCase().includes(cleaned));
  });
}

export function isProviderConnected(provider: ProviderStatus): boolean {
  return Boolean(provider.vaultKeyPresent || provider.envVarPresent || provider.ready);
}

/**
 * Validates an API key before sending it to the OS Keychain / Vault IPC.
 * Never echoes the raw value in error messages.
 */
export function validateApiKey(raw: string): ApiKeyValidationResult {
  const value = raw.trim();
  if (!value) {
    return { ok: false, error: 'Paste an API key to continue.' };
  }
  if (value.length > MAX_API_KEY_LENGTH) {
    return { ok: false, error: `API key must be ${MAX_API_KEY_LENGTH} characters or fewer.` };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: 'API key cannot contain spaces or control characters.' };
  }
  return { ok: true, value };
}
