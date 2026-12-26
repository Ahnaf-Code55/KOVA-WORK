import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  containsSecretMarker,
  defaultAppSettings,
  diffSettingsPatch,
  filterSettingsSections,
  formatBytes,
  formatSettingsHash,
  normalizeAppSettings,
  parseSettingsMeta,
  parseSettingsSectionFromHash,
  resetSettingsSection,
  resolveTheme,
  validateAppSettings,
} from '../src/settingsLogic.ts';

const here = dirname(fileURLToPath(import.meta.url));
const frontendRoot = join(here, '..');

test('default settings are valid and produce an empty diff', () => {
  const defaults = defaultAppSettings();
  assert.deepEqual(validateAppSettings(defaults), {});
  assert.deepEqual(diffSettingsPatch(defaults, defaults), { patch: {}, count: 0 });
});

test('normalizeAppSettings clamps bounds and rejects malformed values', () => {
  const normalized = normalizeAppSettings({
    theme: 'invalid',
    reducedMotion: 'yes',
    defaultRelaySender: '  Ahnaf  ',
    defaultWorkspaceId: '../escape',
    harness: { maxTurns: 999, maxMinutes: 0, maxCostUsd: 12.349, autoVerify: false },
    notifications: { enabled: true, sound: true, minSeverity: 'loud' },
    privacy: { redactHostPaths: false, storeUsageMetadataOnly: 'nope' },
  });
  assert.equal(normalized.theme, 'system');
  assert.equal(normalized.reducedMotion, false);
  assert.equal(normalized.defaultRelaySender, 'Ahnaf');
  assert.equal(normalized.defaultWorkspaceId, null);
  assert.equal(normalized.harness.maxTurns, 200);
  assert.equal(normalized.harness.maxMinutes, 1);
  assert.equal(normalized.harness.maxCostUsd, 12.35);
  assert.equal(normalized.harness.autoVerify, false);
  assert.equal(normalized.notifications.minSeverity, 'warn');
  assert.equal(normalized.notifications.sound, true);
  assert.equal(normalized.privacy.redactHostPaths, false);
  assert.equal(normalized.privacy.storeUsageMetadataOnly, true);
});

test('validateAppSettings catches bounds and secret markers', () => {
  const draft = defaultAppSettings();
  draft.defaultRelaySender = 'sk-proj-secret-token';
  draft.defaultWorkspaceId = 'bad/id';
  draft.harness.maxTurns = 0;
  draft.harness.maxMinutes = 600;
  draft.harness.maxCostUsd = -1;

  const errors = validateAppSettings(draft);
  assert.match(errors.defaultRelaySender ?? '', /Vault/);
  assert.ok(errors.defaultWorkspaceId);
  assert.ok(errors['harness.maxTurns']);
  assert.ok(errors['harness.maxMinutes']);
  assert.ok(errors['harness.maxCostUsd']);
  assert.equal(containsSecretMarker('ghp_12345'), true);
  assert.equal(containsSecretMarker('SK-proj-12345'), true);
  assert.equal(containsSecretMarker('sk\u200b-proj-12345'), true);
  assert.equal(containsSecretMarker('bearer mytoken'), true);
  assert.equal(containsSecretMarker('github_pat_abc'), true);
  assert.equal(containsSecretMarker('task-runner'), false);
  assert.equal(containsSecretMarker('desk-lead'), false);
  assert.equal(containsSecretMarker('Ahnaf'), false);

  draft.defaultRelaySender = 'name\u0085control';
  assert.ok(validateAppSettings(draft).defaultRelaySender);
  draft.defaultRelaySender = 'name\u202espoof';
  assert.ok(validateAppSettings(draft).defaultRelaySender);
});

test('diffSettingsPatch emits minimal nested patches', () => {
  const saved = defaultAppSettings();
  const draft = defaultAppSettings();
  draft.theme = 'dark';
  draft.harness.maxTurns = 64;
  draft.privacy.redactHostPaths = false;

  const diff = diffSettingsPatch(saved, draft);
  assert.equal(diff.count, 3);
  assert.deepEqual(diff.patch, {
    theme: 'dark',
    harness: { maxTurns: 64 },
    privacy: { redactHostPaths: false },
  });
});

test('resetSettingsSection restores one section without altering others', () => {
  const current = defaultAppSettings();
  current.theme = 'dark';
  current.showFloatingAgent = false;
  current.harness.maxTurns = 12;
  current.notifications.sound = true;

  const afterHarness = resetSettingsSection(current, 'harness');
  assert.equal(afterHarness.harness.maxTurns, 40);
  assert.equal(afterHarness.theme, 'dark');
  assert.equal(afterHarness.showFloatingAgent, false);
  assert.equal(afterHarness.notifications.sound, true);

  const afterAll = resetSettingsSection(current, 'all');
  assert.deepEqual(afterAll, defaultAppSettings());
});

test('hash parsing, theme resolution, byte formatting, and meta parsing work cleanly', () => {
  assert.equal(parseSettingsSectionFromHash('#settings=appearance'), 'appearance');
  assert.equal(parseSettingsSectionFromHash('#settings=security'), 'vault');
  assert.equal(parseSettingsSectionFromHash('#settings=models'), 'models');
  assert.equal(parseSettingsSectionFromHash('#settings=unknown'), 'general');
  assert.equal(parseSettingsSectionFromHash('#other'), null);
  assert.equal(formatSettingsHash('services'), '#settings=services');
  assert.equal(SETTINGS_GROUPS.length, 5);
  assert.equal(SETTINGS_SECTIONS.length, 17);
  assert.equal(parseSettingsSectionFromHash('#settings=budgets'), 'general');
  assert.equal(filterSettingsSections('Agent runs').length, 0);
  assert.equal(parseSettingsSectionFromHash('#settings=capabilities'), 'capabilities');
  assert.ok(filterSettingsSections('always').some((s) => s.id === 'capabilities'));
  assert.equal(parseSettingsSectionFromHash('#settings=extensions'), 'extensions');
  assert.ok(filterSettingsSections('smtp').some((s) => s.id === 'integrations'));
  assert.ok(filterSettingsSections('mcp').some((s) => s.id === 'extensions'));
  assert.ok(filterSettingsSections('router').some((s) => s.id === 'models'));
  assert.ok(filterSettingsSections('ox-ctx').some((s) => s.id === 'cache'));
  assert.equal(filterSettingsSections('zzzz-no-match').length, 0);

  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(parseSettingsMeta({ configPath: '/x/config.json', appVersion: '0.8.15', exists: true, sizeBytes: 120 })?.sizeBytes, 120);
  assert.equal(parseSettingsMeta({}), null);
});

test('settings-page.css preserves Hallmark floor (no literal colors, no transition all, no tracked caps)', () => {
  const css = readFileSync(join(frontendRoot, 'src/screens/settings-page.css'), 'utf8');
  assert.match(css, /^\/\* Hallmark · shape: app screen/);
  assert.doesNotMatch(css, /transition\s*:\s*all\b/);
  assert.doesNotMatch(css, /text-transform\s*:\s*uppercase\b/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\(/);
  assert.doesNotMatch(css, /font-family\s*:\s*["']/);
  assert.match(css, /\.sp-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(css, /text-wrap:\s*balance/);
});
