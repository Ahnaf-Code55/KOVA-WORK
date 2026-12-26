import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

test('Settings exposes Daemon, Engine Sessions, and FTS5 Memory IPC commands', () => {
  const servicesSrc = readFileSync(join(root, 'src/screens/settings/SettingsServicesPanels.tsx'), 'utf8');
  for (const cmd of ['daemon_status', 'daemon_start', 'daemon_stop']) {
    assert.match(servicesSrc, new RegExp(`'${cmd}'`), `missing ${cmd} in SettingsServicesPanels.tsx`);
  }
  assert.match(servicesSrc, /In memory only/, 'daemon token must clearly state in-memory lifecycle');
  assert.doesNotMatch(servicesSrc, /localStorage/, 'daemon token must never persist to localStorage');

  const engineSrc = readFileSync(join(root, 'src/screens/settings/SettingsEnginePanel.tsx'), 'utf8');
  for (const cmd of [
    'engine_session_list',
    'engine_session_verify',
    'engine_session_events',
    'engine_session_fork',
    'engine_session_revert',
    'engine_memory_search',
    'engine_memory_save',
    'engine_memory_delete',
  ]) {
    assert.match(engineSrc, new RegExp(`'${cmd}'`), `missing ${cmd} in SettingsEnginePanel.tsx`);
  }
});

test('PromptBar uses searchable grouped model picker and Context Box holds Engine/CLI toggle', () => {
  const composer = readFileSync(join(root, 'src/HomeComposer.tsx'), 'utf8');
  const promptBar = readFileSync(join(root, 'src/components/PromptBar.tsx'), 'utf8');
  const statusPanel = readFileSync(join(root, 'src/KovaStatusPanel.tsx'), 'utf8');
  const main = readFileSync(join(root, 'src/main.tsx'), 'utf8');
  assert.match(composer, /ENGINE_CATALOG_MODELS/);
  assert.doesNotMatch(composer, /opencode-zen::x-preview-f-free/);
  assert.doesNotMatch(composer, /name:\s*'Claude CLI'/);
  assert.match(promptBar, /Search models/);
  assert.match(promptBar, /'Recent'/);
  assert.match(statusPanel, /Execution runtime/);
  assert.match(statusPanel, /Signed-in CLI tool/);
  assert.match(main, /homeEngineProviderId/);
  assert.match(main, /homeRunMode/);
});
