import assert from 'node:assert/strict';
import test from 'node:test';
import { PREVIEW_PROVIDERS } from '../src/providersCatalog.ts';
import {
  MAX_API_KEY_LENGTH,
  connectableProviders,
  filterConnectProviders,
  isProviderConnected,
  validateApiKey,
} from '../src/connectProviderLogic.ts';

test('connectableProviders includes only api_key providers with non-empty secretName', () => {
  const list = connectableProviders([
    ...PREVIEW_PROVIDERS,
    {
      ...PREVIEW_PROVIDERS[4],
      id: 'missing-secret',
      authMethod: 'api_key',
      secretName: '   ',
    },
  ]);

  assert.ok(list.length > 0);
  assert.ok(list.every((p) => p.authMethod === 'api_key' && p.secretName && p.secretName.trim().length > 0));
  assert.ok(!list.some((p) => p.id === 'claude-sub'));
  assert.ok(!list.some((p) => p.id === 'gemini-sub'));
  assert.ok(!list.some((p) => p.id === 'ollama-local'));
  assert.ok(!list.some((p) => p.id === 'missing-secret'));
  assert.ok(list.some((p) => p.id === 'openrouter-api'));
  assert.ok(list.some((p) => p.id === 'gemini-api'));
});

test('filterConnectProviders matches id, label, secretName, envVar, and /connect prefix', () => {
  assert.equal(
    filterConnectProviders(PREVIEW_PROVIDERS, '').length,
    connectableProviders(PREVIEW_PROVIDERS).length,
  );
  const openrouter = filterConnectProviders(PREVIEW_PROVIDERS, 'openrouter');
  assert.equal(openrouter.length, 1);
  assert.equal(openrouter[0].id, 'openrouter-api');

  const gemini = filterConnectProviders(PREVIEW_PROVIDERS, '/connect GEMINI');
  assert.equal(gemini.length, 1);
  assert.equal(gemini[0].id, 'gemini-api');

  const byEnv = filterConnectProviders(PREVIEW_PROVIDERS, 'GITHUB_TOKEN');
  assert.equal(byEnv.length, 1);
  assert.equal(byEnv[0].id, 'github-models');

  const bySecret = filterConnectProviders(PREVIEW_PROVIDERS, 'deepseek_api_key');
  assert.equal(bySecret.length, 1);
  assert.equal(bySecret[0].id, 'deepseek-api');

  assert.equal(filterConnectProviders(PREVIEW_PROVIDERS, 'nonexistent-provider-xyz').length, 0);
});

test('isProviderConnected checks vaultKeyPresent, envVarPresent, and ready', () => {
  const base = PREVIEW_PROVIDERS.find((p) => p.id === 'openai-api');
  assert.ok(base);
  assert.equal(isProviderConnected({ ...base, vaultKeyPresent: false, envVarPresent: false, ready: false }), false);
  assert.equal(isProviderConnected({ ...base, vaultKeyPresent: true }), true);
  assert.equal(isProviderConnected({ ...base, envVarPresent: true }), true);
  assert.equal(isProviderConnected({ ...base, ready: true }), true);
});

test('validateApiKey trims, rejects invalid keys, and never echoes raw input', () => {
  const valid = validateApiKey('  sk-test-1234567890  ');
  assert.deepEqual(valid, { ok: true, value: 'sk-test-1234567890' });

  const empty = validateApiKey('   ');
  assert.equal(empty.ok, false);

  const secretWithSpace = 'sk-secret-value with-space';
  const spaced = validateApiKey(secretWithSpace);
  assert.equal(spaced.ok, false);
  assert.ok(!spaced.error.includes('sk-secret-value'));

  const withControl = validateApiKey('sk-secret\nnext');
  assert.equal(withControl.ok, false);
  assert.ok(!withControl.error.includes('sk-secret'));

  const tooLong = validateApiKey(`sk-${'a'.repeat(MAX_API_KEY_LENGTH)}`);
  assert.equal(tooLong.ok, false);
  assert.ok(!tooLong.error.includes('aaaa'));
});
