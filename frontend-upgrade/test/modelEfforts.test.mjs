import test from 'node:test';
import assert from 'node:assert/strict';
import { modelEfforts } from '../src/lastModel.ts';

test('effort options follow the provider and model', () => {
  assert.deepEqual(modelEfforts('openai-api::gpt-5'), ['Auto', 'Minimal', 'Low', 'Medium', 'High']);
  assert.deepEqual(modelEfforts('anthropic-api::claude-sonnet-4-6'), ['Auto', 'Low', 'Medium', 'High', 'Max']);
  assert.deepEqual(modelEfforts('gemini-api::gemini-2.5-pro'), ['Auto', 'Low', 'Medium', 'High']);
  assert.deepEqual(modelEfforts('openai-api::o3'), ['Auto', 'Low', 'Medium', 'High']);
  assert.deepEqual(modelEfforts('openai-api::gpt-4.1'), []);
  assert.deepEqual(modelEfforts('kilocode-api::kilo-auto/free'), []);
  assert.deepEqual(modelEfforts('openrouter-api::openai/gpt-5'), []);
});
