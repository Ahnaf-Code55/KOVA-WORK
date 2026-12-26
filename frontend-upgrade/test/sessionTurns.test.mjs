import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactTurns,
  deleteSessionTurns,
  loadSessionTurns,
  MAX_SAVED_TOOL_CALLS,
  MAX_SAVED_TOOL_OUTPUT,
  MAX_SAVED_TURNS,
  pruneOrphanedSessionTurns,
  saveSessionTurns,
} from '../src/sessionTurns.ts';

function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    get length() { return store.size; },
    key: i => Array.from(store.keys())[i] ?? null,
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
}

test('session turns round-trip cleanly, cap history, and delete without throwing', () => {
  const ls = createMemoryStorage();
  globalThis.localStorage = ls;

  const turns = Array.from({ length: MAX_SAVED_TURNS + 5 }, (_, i) => ({
    id: `t-${i}`,
    mode: 'engine',
    prompt: `Prompt ${i}`,
    output: `Answer ${i}`,
    error: '',
    bin: 'openrouter · glm',
    status: 'done',
  }));

  saveSessionTurns('company', 'chat-123', 'eng-abc', turns);
  const loaded = loadSessionTurns('company', 'chat-123');
  assert.equal(loaded.engineSessionId, 'eng-abc');
  assert.equal(loaded.turns.length, MAX_SAVED_TURNS);
  assert.equal(loaded.turns[0].id, 't-5');

  deleteSessionTurns('company', 'chat-123');
  assert.equal(loadSessionTurns('company', 'chat-123').turns.length, 0);
});

test('saveSessionTurns caps toolCalls at write time and persists running turns as Interrupted error', () => {
  const ls = createMemoryStorage();
  globalThis.localStorage = ls;

  const hugeToolCalls = Array.from({ length: MAX_SAVED_TOOL_CALLS + 15 }, (_, i) => ({
    call_id: `call-${i}-${'x'.repeat(200)}`,
    name: `tool-${i}-${'n'.repeat(120)}`,
    ok: i % 2 === 0,
    output: 'z'.repeat(MAX_SAVED_TOOL_OUTPUT + 500),
  }));
  hugeToolCalls.unshift({ invalid: true });

  saveSessionTurns('company', 'chat-live', 'eng-live', [
    {
      id: 't-running',
      mode: 'engine',
      prompt: 'Run check',
      output: 'partial output',
      error: '',
      bin: 'openrouter · glm',
      toolCalls: hugeToolCalls,
      chainStatus: 'error',
      status: 'running',
    },
    {
      id: 't-running-msg',
      mode: 'engine',
      prompt: 'Run check 2',
      output: '',
      error: 'Custom interruption',
      bin: 'openrouter · glm',
      status: 'running',
    },
  ]);

  const raw = JSON.parse(ls.getItem('kova-session-turns:company:chat-live'));
  assert.equal(raw.turns[0].status, 'error');
  assert.equal(raw.turns[0].error, 'Interrupted');
  assert.equal(raw.turns[0].chainStatus, 'error');
  assert.equal(raw.turns[0].toolCalls.length, MAX_SAVED_TOOL_CALLS - 1);
  assert.equal(raw.turns[0].toolCalls[0].call_id.length, 120);
  assert.equal(raw.turns[0].toolCalls[0].name.length, 80);
  assert.equal(raw.turns[0].toolCalls[0].output.length, MAX_SAVED_TOOL_OUTPUT);

  assert.equal(raw.turns[1].status, 'error');
  assert.equal(raw.turns[1].error, 'Custom interruption');

  const loaded = loadSessionTurns('company', 'chat-live');
  assert.equal(loaded.turns[0].status, 'error');
  assert.equal(loaded.turns[0].error, 'Interrupted');
  assert.equal(loaded.turns[0].chainStatus, 'error');
});

test('pruneOrphanedSessionTurns removes only orphaned keys in the target scope', () => {
  const ls = createMemoryStorage();
  ls.setItem('kova-session-turns:company:keep-1', '{}');
  ls.setItem('kova-session-turns:company:orphan-1', '{}');
  ls.setItem('kova-session-turns:company:orphan-2', '{}');
  ls.setItem('kova-session-turns:personal:other-ws', '{}');
  ls.setItem('kova-theme', 'dark');

  const removed = pruneOrphanedSessionTurns('company', ['keep-1'], ls);
  assert.equal(removed, 2);
  assert.equal(ls.store.has('kova-session-turns:company:keep-1'), true);
  assert.equal(ls.store.has('kova-session-turns:company:orphan-1'), false);
  assert.equal(ls.store.has('kova-session-turns:company:orphan-2'), false);
  assert.equal(ls.store.has('kova-session-turns:personal:other-ws'), true);
  assert.equal(ls.store.has('kova-theme'), true);
});

test('session turns persist and sanitize endSeq, fallbackFrom, and maxTokensBudget', () => {
  const ls = createMemoryStorage();
  globalThis.localStorage = ls;

  saveSessionTurns('company', 'chat-seq', 'eng-seq', [
    {
      id: 't-valid',
      mode: 'engine',
      prompt: 'Check telemetry',
      output: 'ok',
      error: '',
      bin: 'openrouter',
      sessionId: 'eng-seq',
      endSeq: 12.9,
      fallbackFrom: '  openrouter-api  ',
      maxTokensBudget: 250_000.5,
      status: 'done',
    },
    {
      id: 't-invalid',
      mode: 'engine',
      prompt: 'Bad telemetry',
      output: 'ok',
      error: '',
      bin: 'openrouter',
      endSeq: -5,
      fallbackFrom: '   ',
      maxTokensBudget: 0,
      status: 'done',
    },
  ]);

  const raw = JSON.parse(ls.getItem('kova-session-turns:company:chat-seq'));
  assert.equal(raw.turns[0].endSeq, 12);
  assert.equal(raw.turns[0].fallbackFrom, 'openrouter-api');
  assert.equal(raw.turns[0].maxTokensBudget, 250_000);
  assert.equal(raw.turns[1].endSeq, undefined);
  assert.equal(raw.turns[1].fallbackFrom, undefined);
  assert.equal(raw.turns[1].maxTokensBudget, undefined);

  raw.turns[1].endSeq = '42';
  raw.turns[1].fallbackFrom = 'x'.repeat(200);
  raw.turns[1].maxTokensBudget = -10;
  ls.setItem('kova-session-turns:company:chat-seq', JSON.stringify(raw));

  const loaded = loadSessionTurns('company', 'chat-seq');
  assert.equal(loaded.turns[0].endSeq, 12);
  assert.equal(loaded.turns[0].fallbackFrom, 'openrouter-api');
  assert.equal(loaded.turns[0].maxTokensBudget, 250_000);
  assert.equal(loaded.turns[1].endSeq, undefined);
  assert.equal(loaded.turns[1].fallbackFrom?.length, 120);
  assert.equal(loaded.turns[1].maxTokensBudget, undefined);
});

test('compactTurns leaves short threads untouched and summarizes older turns while preserving last 4', () => {
  const makeTurn = (i, extra = {}) => ({
    id: `t-${i}`,
    mode: 'engine',
    prompt: `Task ${i}:   inspect module ${i}`,
    output: `Done ${i}`,
    error: '',
    bin: 'openrouter',
    sessionId: 'eng-1',
    endSeq: i * 10,
    status: 'done',
    ...extra,
  });

  const short = [makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4)];
  const shortOut = compactTurns(short, 4);
  assert.equal(shortOut.length, 4);
  assert.deepEqual(shortOut.map(t => t.id), ['t-1', 't-2', 't-3', 't-4']);

  const long = Array.from({ length: 7 }, (_, idx) => makeTurn(idx + 1));
  const compacted = compactTurns(long, 4);
  assert.equal(compacted.length, 5);
  assert.equal(compacted[0].prompt, 'Compacted 3 earlier turns');
  assert.equal(compacted[0].endSeq, 30);
  assert.equal(compacted[0].sessionId, 'eng-1');
  assert.match(compacted[0].output, /Summary of 3 earlier turns \(last 4 preserved\):/);
  assert.match(compacted[0].output, /Task 1: inspect module 1/);
  assert.match(compacted[0].output, /Task 3: inspect module 3/);
  assert.deepEqual(compacted.slice(1).map(t => t.id), ['t-4', 't-5', 't-6', 't-7']);

  // Calling compactTurns again with no new turns is idempotent.
  assert.deepEqual(compactTurns(compacted, 4), compacted);

  // Adding more turns merges the prior marker count cleanly.
  const grown = [...compacted, makeTurn(8), makeTurn(9)];
  const recompacted = compactTurns(grown, 4);
  assert.equal(recompacted.length, 5);
  assert.equal(recompacted[0].prompt, 'Compacted 5 earlier turns');
  assert.equal(recompacted[0].endSeq, 50);
  assert.deepEqual(recompacted.slice(1).map(t => t.id), ['t-6', 't-7', 't-8', 't-9']);
});

test('a run paused at a limit stays paused after reopening the chat', () => {
  globalThis.localStorage = createMemoryStorage();
  const turn = {
    id: 'limited-1',
    mode: 'engine',
    prompt: 'Run checks',
    output: 'Reached the model turn limit. You can ask KOVA to continue.',
    error: '',
    bin: 'model',
    status: 'limited',
    toolCalls: [{ call_id: 'c-1', name: 'read_file', ok: true, output: 'done', summary: 'src/main.tsx' }],
  };
  saveSessionTurns('company', 'limited-session', 'engine-limited', [turn]);
  const saved = loadSessionTurns('company', 'limited-session').turns[0];
  assert.equal(saved.status, 'limited');
  assert.equal(saved.error, '');
  assert.equal(saved.output, turn.output);
  assert.deepEqual(saved.toolCalls, turn.toolCalls);
});
