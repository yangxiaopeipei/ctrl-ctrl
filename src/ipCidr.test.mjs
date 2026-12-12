import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./IpView.tsx', import.meta.url), 'utf8');
const cidrSource = source.slice(source.indexOf('function intToIpv4'), source.indexOf('function sourceLabel'));
const js = ts.transpileModule(cidrSource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { parseCidr } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const row = (rows, key) => rows.find((item) => item.key === key);

test('CIDR handles /0, /24, /31 and /32 host and broadcast semantics', () => {
  const all = parseCidr('0.0.0.0/0');
  assert.equal(row(all, 'mask').val, '0.0.0.0');
  assert.equal(row(all, 'count').copyVal, '4294967294');
  const subnet = parseCidr('192.168.1.42/24');
  assert.equal(row(subnet, 'net').val, '192.168.1.0/24');
  assert.equal(row(subnet, 'bcast').val, '192.168.1.255');
  for (const [input, count, range] of [['192.168.1.42/31', '2', '192.168.1.42-192.168.1.43'], ['192.168.1.42/32', '1', '192.168.1.42-192.168.1.42']]) {
    const rows = parseCidr(input);
    assert.equal(row(rows, 'bcast'), undefined);
    assert.equal(row(rows, 'count').copyVal, count);
    assert.equal(row(rows, 'range').copyVal, range);
  }
});

test('CIDR rejects out of range or malformed input', () => {
  for (const input of ['256.1.1.1/24', '1.2.3.4/33', '1.2.3/24', '1.2.3.4/-1']) assert.equal(parseCidr(input), null);
});
