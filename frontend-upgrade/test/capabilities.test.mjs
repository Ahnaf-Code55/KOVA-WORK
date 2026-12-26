import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITY_CATALOG,
  TOOL_ACCESS_OPTIONS,
  defaultCapabilities,
  isCapabilityEnabled,
} from '../src/capabilities.ts';

test('capabilities defaults cover every toggleable feature and tool access modes', () => {
  const defs = defaultCapabilities();
  assert.equal(defs.toolAccess, 'auto');
  assert.deepEqual(
    TOOL_ACCESS_OPTIONS.map(o => o.id),
    ['auto', 'on_demand', 'always'],
  );
  assert.equal(defs.kits, true);
  assert.equal(defs.browser, true);
  assert.equal(defs.terminal, true);
  assert.equal(defs.mcpBinding, true);
  assert.equal(defs.floatingAssistant, false);
  assert.equal(isCapabilityEnabled('kits', defs), true);
  assert.equal(isCapabilityEnabled('floatingAssistant', defs), false);
  assert.ok(CAPABILITY_CATALOG.length >= 10);
});
