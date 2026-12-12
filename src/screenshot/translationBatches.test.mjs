import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./translationBatches.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { screenshotTarget, translateInBatches } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('automatic target matches the translation backend for East Asian scripts', () => {
  for (const text of ['日本語の文章', '한국어 漢字', '가']) assert.equal(screenshotTarget(text, 'auto'), 'zh');
  for (const text of ['中文', '𠀀']) assert.equal(screenshotTarget(text, 'auto'), 'en');
  assert.equal(screenshotTarget('hello', 'auto'), 'zh');
  assert.equal(screenshotTarget('日本語', 'fr'), 'fr');
});

test('batches in order under both count and UTF-8 byte caps', async () => {
  const blocks = [...Array.from({ length: 130 }, (_, i) => `line ${i}`), '汉'.repeat(50000), '字'.repeat(50000)];
  const batches = [];
  const result = await translateInBatches(blocks, async batch => {
    batches.push(batch);
    return batch.map(s => `translated ${s}`);
  }, () => false);
  assert.deepEqual(result, blocks.map(s => `translated ${s}`));
  assert.deepEqual(batches.map(b => b.length), [128, 3, 1]);
  assert.ok(batches.every(b => Buffer.byteLength(b.join('')) <= 256 * 1024));
});

test('rejects oversized blocks and incomplete responses', async () => {
  await assert.rejects(translateInBatches(['汉'.repeat(90000)], async b => b, () => false));
  await assert.rejects(translateInBatches(['a', 'b'], async () => ['a'], () => false));
});

test('retry resumes at the failed batch without translating completed blocks again', async () => {
  const blocks = Array.from({ length: 260 }, (_, i) => `line ${i}`);
  let completed = [];
  const calls = [];
  await assert.rejects(translateInBatches(blocks, async batch => {
    calls.push(batch[0]);
    if (batch[0] === 'line 128') throw new Error('temporary');
    return batch.map(s => `translated ${s}`);
  }, () => false, [], progress => { completed = progress; }), /temporary/);
  assert.equal(completed.length, 128);
  const result = await translateInBatches(blocks, async batch => {
    calls.push(batch[0]);
    return batch.map(s => `translated ${s}`);
  }, () => false, completed);
  assert.deepEqual(calls, ['line 0', 'line 128', 'line 128', 'line 256']);
  assert.deepEqual(result, blocks.map(s => `translated ${s}`));
});

test('cancellation stops subsequent batches and ignores in-flight results', async () => {
  let cancelled = false;
  let calls = 0;
  await assert.rejects(translateInBatches(Array(129).fill('a'), async b => {
    calls++;
    cancelled = true;
    return b;
  }, () => cancelled));
  assert.equal(calls, 1);
});
