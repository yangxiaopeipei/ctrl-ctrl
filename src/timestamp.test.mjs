import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = (await readFile(new URL('./TimestampView.tsx', import.meta.url), 'utf8'))
  .split('const QUICK_OFFSETS:')[0].replace(/^import .*;\s*$/gm, '');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { parseSmartTime } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const now = new Date(2024, 0, 31, 12, 34, 56).getTime();
const parse = (input, fallback = now) => parseSmartTime(input, fallback);
const date = (input) => {
  const result = parse(input);
  assert.ok(!('err' in result), `${input}: ${result.err}`);
  assert.ok(Number.isFinite(result.date.getTime()));
  return result.date;
};
const invalid = (input, fallback = now) => assert.ok('err' in parse(input, fallback), input);

test('validates local and ISO calendar dates, including leap centuries', () => {
  for (const s of ['2023-02-29', '1900-02-29T12:00:00Z', '2024-04-31T00:00:00+08:00', '2024-13-01T00:00:00Z', '2024-00-01', '2024-01-00', '2024-02-30T00:00:00Z']) invalid(s);
  for (const s of ['2000-02-29', '2024-02-29T12:00:00Z', '2024-02-29T12:00:00+08:00']) date(s);
  assert.equal(date('2024-02-29T12:00:00+08:00').toISOString(), '2024-02-29T04:00:00.000Z');
});

test('validates clock times and ISO timezone offsets', () => {
  for (const s of ['2024-01-01 24:00', '2024-01-01 12:60', '2024-01-01 12:00:60', '2024-01-01T12:00:00+24:00', '2024-01-01T12:00:00+01:60', '2024-01-01T12:00:00+99:99', '2024-01-01T12:00:00+abc']) invalid(s);
  assert.equal(date('2024-01-01 01:02:03.4').getMilliseconds(), 400);
});

test('handles years zero through 99 without the Date constructor century adjustment', () => {
  for (const year of [0, 1, 4, 99]) {
    const d = date(`${String(year).padStart(4, '0')}-01-02 12:00`);
    assert.equal(d.getFullYear(), year);
    assert.equal(d.getMonth(), 0);
    assert.equal(d.getDate(), 2);
  }
  date('0000-02-29');
  invalid('0001-02-29');
});

test('clamps month and year offsets at month ends', () => {
  for (const [input, y, m, d] of [
    ['2024-01-31 + 1mo', 2024, 2, 29], ['2023-01-31 + 1month', 2023, 2, 28],
    ['2024-03-31 - 1月', 2024, 2, 29], ['2024-02-29 + 1y', 2025, 2, 28],
    ['2024-02-29 - 4yr', 2020, 2, 29], ['0099-12-31 + 1mo', 100, 1, 31],
    ['0000-02-29 + 1年', 1, 2, 28], ['2024-01-31 + 13mo', 2025, 2, 28],
  ]) {
    const result = date(input);
    assert.deepEqual([result.getFullYear(), result.getMonth() + 1, result.getDate()], [y, m, d], input);
  }
});

test('rejects overflow and invalid fallback dates without throwing', () => {
  for (const s of ['now + 999999999999999999999999d', 'now + 9007199254740992ms', 'now + 100000000000000d', 'now + 100000000y']) invalid(s);
  invalid('', NaN);
  invalid('today', Infinity);
  invalid('+1d', NaN);
  invalid('now' + ' + 1d'.repeat(102));
});

test('preserves timestamp, relative, and RFC input support', () => {
  assert.equal(date('0').getTime(), 0);
  assert.equal(date('1700000000').getTime(), 1700000000000);
  assert.equal(date('1700000000000').getTime(), 1700000000000);
  assert.equal(date('+3h').getHours(), 15);
  assert.equal(date('2024-01-01 + 2d - 1d').getDate(), 2);
  assert.equal(date('Tue, 01 Jan 2019 00:00:00 GMT').toISOString(), '2019-01-01T00:00:00.000Z');
  invalid('12');
});
