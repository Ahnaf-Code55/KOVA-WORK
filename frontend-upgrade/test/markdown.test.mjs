import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLineDiff,
  extractThinkingAndText,
  KOVA_THINKING_VERBS,
  parseKovaUiSpec,
  parseMarkdownBlocks,
  pickThinkingVerb,
  suggestFollowUps,
} from '../src/components/outputLogic.ts';

test('parseMarkdownBlocks handles headings, lists, quotes, tables, code fences, and streaming blocks', () => {
  const md = [
    '# Overview',
    '',
    'Hello **world** with `code`.',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '- First item',
    '- Second item',
    '',
    '1. Step one',
    '2. Step two',
    '',
    '> Note line',
    '',
    '```ts',
    'const x = 1;',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].kind, 'heading');
  assert.equal(blocks[1].kind, 'p');
  assert.equal(blocks[2].kind, 'table');
  assert.deepEqual(blocks[2].headers, ['Col A', 'Col B']);
  assert.deepEqual(blocks[2].rows, [['1', '2']]);
  assert.equal(blocks[3].kind, 'ul');
  assert.equal(blocks[3].items.length, 2);
  assert.equal(blocks[4].kind, 'ol');
  assert.equal(blocks[4].items.length, 2);
  assert.equal(blocks[5].kind, 'quote');
  assert.equal(blocks[6].kind, 'code');
  assert.equal(blocks[6].lang, 'ts');
  assert.equal(blocks[6].code, 'const x = 1;');
});

test('extractThinkingAndText strips closed and streaming think tags cleanly', () => {
  const closed = extractThinkingAndText('<think>Plan A</think>\n\nFinal answer');
  assert.equal(closed.thinking, 'Plan A');
  assert.equal(closed.body, 'Final answer');

  const streaming = extractThinkingAndText('<think>Drafting step');
  assert.equal(streaming.thinking, 'Drafting step');
  assert.equal(streaming.body, '');
});

test('parseKovaUiSpec validates choices, checklist, table, chart, form, canvas, and rejects junk', () => {
  assert.equal(parseKovaUiSpec('not json'), null);
  assert.equal(parseKovaUiSpec(JSON.stringify({ type: 'script' })), null);

  const choices = parseKovaUiSpec(JSON.stringify({
    type: 'choices',
    title: 'Pick one',
    items: [{ label: 'Fast', prompt: 'Do fast path' }],
  }));
  assert.equal(choices?.type, 'choices');

  const checklist = parseKovaUiSpec(JSON.stringify({
    type: 'checklist',
    items: ['Read file', { label: 'Run tests', done: true }],
  }));
  assert.equal(checklist?.type, 'checklist');

  const table = parseKovaUiSpec(JSON.stringify({
    type: 'table',
    columns: ['Name', 'Score'],
    rows: [['A', 10], ['B', 20]],
  }));
  assert.equal(table?.type, 'table');

  const chart = parseKovaUiSpec(JSON.stringify({
    type: 'chart',
    unit: 'ms',
    bars: [{ label: 'Build', value: 120 }],
  }));
  assert.equal(chart?.type, 'chart');

  const form = parseKovaUiSpec(JSON.stringify({
    type: 'form',
    fields: [{ name: 'goal', label: 'Goal' }],
  }));
  assert.equal(form?.type, 'form');

  const canvas = parseKovaUiSpec(JSON.stringify({
    type: 'canvas',
    title: 'Spec',
    content: '# Spec\nDetails',
  }));
  assert.equal(canvas?.type, 'canvas');
});

test('suggestFollowUps and computeLineDiff return crisp deterministic output', () => {
  assert.equal(suggestFollowUps('fix bug', '```ts\nconst a = 1;\n```').length, 3);
  const diff = computeLineDiff('a\nb\nc', 'a\nx\nc\nd');
  assert.deepEqual(diff, [
    { kind: 'same', text: 'a' },
    { kind: 'del', text: 'b' },
    { kind: 'add', text: 'x' },
    { kind: 'same', text: 'c' },
    { kind: 'add', text: 'd' },
  ]);
});

test('KOVA thinking verbs are distinct, non-empty, and rotate cleanly', () => {
  assert.ok(KOVA_THINKING_VERBS.length >= 8);
  assert.equal(new Set(KOVA_THINKING_VERBS).size, KOVA_THINKING_VERBS.length);
  for (const verb of KOVA_THINKING_VERBS) {
    assert.ok(verb.length >= 4);
    assert.ok(!/gobbl|boogi|combobulat/i.test(verb));
  }
  assert.equal(pickThinkingVerb(0), KOVA_THINKING_VERBS[0]);
  assert.equal(pickThinkingVerb(KOVA_THINKING_VERBS.length), KOVA_THINKING_VERBS[0]);
});

test('public plans are separated from streaming and completed answers', () => {
  assert.deepEqual(extractThinkingAndText('<plan>Check sources'), { thinking: 'Check sources', body: '' });
  assert.deepEqual(extractThinkingAndText('<plan>Check sources</plan>\nAnswer'), { thinking: 'Check sources', body: 'Answer' });
});
