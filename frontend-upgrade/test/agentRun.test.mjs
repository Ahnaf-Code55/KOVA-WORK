import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AGENT_RUN_PROMPT_MAX_BYTES,
  agentRunCancelPayload,
  agentRunPollPayload,
  agentRunStartPayload,
  agentRunStatusLabel,
  applyAgentRunSnapshot,
  createAgentRunState,
  formatAgentRunUsage,
  normalizeAgentRunEffort,
  parseAgentRunCancelResult,
  parseAgentRunRoutes,
  parseAgentRunSnapshot,
  parseAgentRunStart,
  terminalAgentRunState,
  validateAgentRunPrompt,
  validateAgentRunRouteId,
  validateAgentRunRunId,
  validateAgentRunWorkspaceId,
} from '../src/agentRun.ts';

const composerSource = readFileSync(new URL('../src/HomeComposer.tsx', import.meta.url), 'utf8');
const dispatchSource = readFileSync(new URL('../src/composerDispatch.ts', import.meta.url), 'utf8');

test('direct API payload builders emit camelCase keys and validate inputs', () => {
  assert.deepEqual(agentRunStartPayload({
    workspaceId: 'company_1',
    routeId: 'openai.gpt-4o',
    prompt: '  Summarize this  ',
    effort: 'High',
  }), {
    workspaceId: 'company_1',
    routeId: 'openai.gpt-4o',
    prompt: 'Summarize this',
    effort: 'high',
  });
  assert.deepEqual(agentRunPollPayload('run-123:abc'), { runId: 'run-123:abc' });
  assert.deepEqual(agentRunCancelPayload('run-123:abc'), { runId: 'run-123:abc' });
  assert.equal(normalizeAgentRunEffort('EXTRA'), 'extra');
  assert.equal(normalizeAgentRunEffort('unknown'), 'medium');
});

test('direct API validators reject malformed ids, empty prompts, NUL and oversized prompts', () => {
  assert.equal(validateAgentRunWorkspaceId(' company '), 'company');
  assert.throws(() => validateAgentRunWorkspaceId('../company'), /Connect a workspace/);
  assert.throws(() => validateAgentRunWorkspaceId(''), /Connect a workspace/);
  assert.equal(validateAgentRunRouteId('route_1'), 'route_1');
  assert.throws(() => validateAgentRunRouteId('route id'), /Select a configured/);
  assert.throws(() => validateAgentRunRouteId(''), /Select a configured/);
  assert.throws(() => validateAgentRunRunId('bad run'), /handle is invalid/);
  assert.throws(() => validateAgentRunPrompt('   '), /Write a prompt/);
  assert.throws(() => validateAgentRunPrompt('hello\0world'), /NUL/);
  assert.equal(validateAgentRunPrompt('a'.repeat(60)), 'a'.repeat(60));
  assert.throws(() => validateAgentRunPrompt('a'.repeat(AGENT_RUN_PROMPT_MAX_BYTES + 1)), /64 KB/);
  // Multi-byte UTF-8 is measured in bytes, not JS code units.
  assert.throws(() => validateAgentRunPrompt('é'.repeat(AGENT_RUN_PROMPT_MAX_BYTES / 2 + 1)), /64 KB/);
});

test('parseAgentRunRoutes keeps only usable routes and sorts enabled first', () => {
  const routes = parseAgentRunRoutes({
    routes: [
      { id: 'z-route', provider: 'openai', model: 'gpt-4o', tier: 'frontier', enabled: false, secretName: 'openai_api_key' },
      { id: 'a-route', provider: 'anthropic', model: 'claude-sonnet', tier: 'balanced', enabled: true, secretName: 'anthropic_api_key' },
      { id: 'bad id', provider: 'openai', model: 'x' },
      { id: 'no-model', provider: 'openai', model: '' },
      { id: 'b-route', provider: 'ollama', model: 'llama3', tier: 'weird', enabled: true, secretName: null },
    ],
  });
  assert.deepEqual(routes.map(route => route.id), ['a-route', 'b-route', 'z-route']);
  assert.deepEqual(routes[0], {
    id: 'a-route', provider: 'anthropic', model: 'claude-sonnet', tier: 'balanced',
    enabled: true, secretName: 'anthropic_api_key',
  });
  assert.equal(routes[1].tier, 'balanced');
  assert.equal(routes[2].secretName, 'openai_api_key');
  assert.throws(() => parseAgentRunRoutes(null), /malformed/);
  assert.throws(() => parseAgentRunRoutes({ routes: 'nope' }), /malformed/);
});

test('start and snapshot parsers validate backend shapes', () => {
  assert.deepEqual(parseAgentRunStart({ runId: 'run-1' }), { runId: 'run-1' });
  assert.throws(() => parseAgentRunStart({ run_id: 'run-1' }), /run handle/);
  assert.throws(() => parseAgentRunStart({ runId: 'bad run id' }), /run handle/);

  const snapshot = parseAgentRunSnapshot({
    runId: 'run-1', status: 'running', text: 'Hel', done: false,
    usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, costUsd: 0.0012 },
  });
  assert.deepEqual(snapshot, {
    runId: 'run-1', status: 'running', text: 'Hel', done: false, error: null,
    usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, costUsd: 0.0012 },
  });
  const terminal = parseAgentRunSnapshot({ runId: 'run-1', status: 'failed', text: '', error: ' 429 rate limit ' });
  assert.equal(terminal.done, true);
  assert.equal(terminal.error, '429 rate limit');
  assert.throws(() => parseAgentRunSnapshot({ runId: 'run-1', status: 'weird' }), /snapshot/);
  assert.throws(() => parseAgentRunSnapshot({
    runId: 'run-1', status: 'running', usage: { inputTokens: -1, outputTokens: 0, totalTokens: 0, costUsd: null },
  }), /usage/);
});

test('run state guards stale snapshots and preserves terminal state', () => {
  let state = createAgentRunState('run-a');
  assert.equal(state.status, 'queued');
  const running = parseAgentRunSnapshot({ runId: 'run-a', status: 'running', text: 'Hello', done: false });
  state = applyAgentRunSnapshot(state, running);
  assert.equal(state.text, 'Hello');

  const stale = parseAgentRunSnapshot({ runId: 'run-other', status: 'failed', error: 'stale', done: true });
  assert.equal(applyAgentRunSnapshot(state, stale), state);

  state = terminalAgentRunState(state, 'cancelled');
  assert.equal(state.status, 'cancelled');
  assert.equal(state.done, true);
  const late = parseAgentRunSnapshot({ runId: 'run-a', status: 'completed', text: 'late', done: true });
  assert.equal(applyAgentRunSnapshot(state, late), state);
  assert.deepEqual(terminalAgentRunState(state, 'failed', 'ignored'), state);
});

test('cancel result parser accepts snapshots or void and rejects malformed data', () => {
  assert.deepEqual(parseAgentRunCancelResult({
    runId: 'run-1', status: 'cancelled', text: 'partial', done: true,
  }), {
    runId: 'run-1', status: 'cancelled', text: 'partial', done: true, error: null, usage: null,
  });
  assert.deepEqual(parseAgentRunCancelResult({
    snapshot: { runId: 'run-1', status: 'completed', text: 'done', done: true },
  })?.status, 'completed');
  assert.equal(parseAgentRunCancelResult(null), null);
  assert.equal(parseAgentRunCancelResult(false), null);
  assert.equal(parseAgentRunCancelResult({ runId: 'run-1', status: 'bogus' }), null);
});

test('labels and usage formatting are stable', () => {
  assert.equal(agentRunStatusLabel('queued'), 'Queued');
  assert.equal(agentRunStatusLabel('running'), 'Streaming');
  assert.equal(agentRunStatusLabel('completed'), 'Completed');
  assert.equal(agentRunStatusLabel('failed'), 'Failed');
  assert.equal(agentRunStatusLabel('cancelled'), 'Cancelled');
  assert.equal(formatAgentRunUsage({ inputTokens: 1000, outputTokens: 20, totalTokens: 1020, costUsd: null }), '1,000 in · 20 out · 1,020 total tokens');
  assert.match(formatAgentRunUsage({ inputTokens: 1, outputTokens: 2, totalTokens: 3, costUsd: 0.01234 }), /\$0\.0123$/);
});

test('HomeComposer wires direct-run IPC with camelCase keys and race guards', () => {
  for (const [command, key] of Object.entries({
    agent_run_start: 'workspaceId',
    agent_run_poll: 'runId',
    agent_run_cancel: 'runId',
  })) {
    const source = command === 'agent_run_start' ? dispatchSource : composerSource;
    assert.match(source, new RegExp(command), `Missing ${command}`);
    if (command === 'agent_run_start') {
      assert.match(source, /agentRunStartPayload\(/);
      assert.match(source, /routeId/);
      assert.doesNotMatch(source, /\b(?:workspace_id|route_id|run_id)\s*:/);
    }
  }
  assert.match(composerSource, /applyAgentRunSnapshot/);
  assert.match(composerSource, /terminalAgentRunState/);
  assert.match(composerSource, /router_config_read/);
  assert.match(composerSource, /parseAgentRunRoutes/);
  assert.match(composerSource, /onNavigate\('Recent'\)/);
});

test('polling backs off only after repeated unchanged snapshots', async () => {
  const { runPollDelay } = await import('../src/agentRun.ts');
  assert.equal(runPollDelay(0), 400);
  assert.equal(runPollDelay(2), 400);
  assert.equal(runPollDelay(3), 1000);
});
