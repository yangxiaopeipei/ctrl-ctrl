import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./calc.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const calc = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('data units distinguish mixed-case bits while retaining lowercase byte aliases', () => {
  for (const [query, expected] of [['8 Mb to MB', '1'], ['1 MB to Mb', '8'], ['1024 mb to gb', '1'], ['8 Kb to KB', '1'], ['8 bit to B', '1'], ['1 KiB to B', '1024']]) {
    const result = calc.evaluateSmart(query);
    assert.equal(result?.kind, 'unit', query);
    assert.equal(result.copyValue, expected, query);
  }
});

test('radix conversions retain integers beyond the safe number range', () => {
  const n = 0x123456789abcdef123456789abcdefn;
  assert.equal(calc.parseRadixLiteral('123456789abcdef123456789abcdef', 'hex'), n);
  assert.equal(calc.parseRadixLiteral('102', 'bin'), null);
  assert.equal(calc.evaluateSmart('0x123456789abcdef123456789abcdef')?.copyValue, String(n));
  assert.equal(calc.evaluateSmart(`${n} to hex`)?.copyValue, `0x${n.toString(16).toUpperCase()}`);
  assert.equal(calc.formatBinGrouped(255n), '1111 1111');
});

test('all alpha bytes survive formatted RGB and HSL round trips', () => {
  for (let a = 0; a <= 255; a++) {
    const color = calc.formatColorSet(23, 149, 241, a);
    assert.deepEqual(calc.parseColorString(color.rgbStr), [23, 149, 241, a]);
    assert.deepEqual(calc.parseColorString(color.hslStr), [23, 149, 241, a]);
  }
  for (let r = 0; r < 256; r += 17) for (let g = 0; g < 256; g += 17) for (let b = 0; b < 256; b += 17) {
    const color = calc.formatColorSet(r, g, b);
    assert.deepEqual(calc.parseColorString(color.hslStr), [r, g, b, 255]);
  }
});

test('math remains safe and provides useful error hints', () => {
  assert.equal(calc.evaluateMathExpr('2(3+4)', true), 14);
  assert.equal(calc.evaluateMathExpr('100 + 6%', true), 106);
  assert.equal(calc.evaluateMathExpr('1/0', true), null);
  assert.match(calc.mathErrorHint('1/0'), /零/);
  assert.match(calc.mathErrorHint('(1+2'), /括号/);
  assert.match(calc.mathErrorHint('unknown(2)'), /无法识别/);
  assert.equal(calc.evaluateMathExpr('sqrt(-1)', true), null);
});
