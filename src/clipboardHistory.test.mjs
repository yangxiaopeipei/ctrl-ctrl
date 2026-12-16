import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./clipboardHistory.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText.replace(/^import .*;\s*$/gm, '');
const moduleText = `const api = { clipText: (...args) => globalThis.__clipText(...args) };\n${js}`;
const { clipboardTranslationText, clipIsUrl, cacheClipImage, imageCache, thumbCache, DEFAULT_EXCLUDED_APPS, mergeDefaultExcludedApps } = await import(`data:text/javascript;base64,${Buffer.from(moduleText).toString('base64')}`);

const clip = (content, text_chars = Array.from(content).length) => ({ id: 1, kind: 'text', content, text_chars });

test('image cache limits both data URL length and item count', () => {
  const mb = 1024 * 1024;
  cacheClipImage(imageCache, 1, 'a'.repeat(5 * mb));
  cacheClipImage(imageCache, 2, 'b'.repeat(4 * mb));
  cacheClipImage(imageCache, 3, 'c'.repeat(9 * mb));
  assert.deepEqual([...imageCache.keys()], [2]);
  for (let id = 0; id <= 80; id++) cacheClipImage(thumbCache, id, 'url');
  assert.equal(thumbCache.size, 80);
  assert.equal(thumbCache.has(0), false);
});

test('translation reads full text before trimming and slicing', async () => {
  const full = ' '.repeat(2048) + 'translated text';
  globalThis.__clipText = async (id) => { assert.equal(id, 1); return full; };
  assert.equal(await clipboardTranslationText(clip(full.slice(0, 2048), full.length)), 'translated text');
  globalThis.__clipText = async () => { throw new Error('lookup failed'); };
  await assert.rejects(clipboardTranslationText(clip('partial', 100)), /lookup failed/);
  assert.equal(await clipboardTranslationText(clip(' short ')), 'short');
});

test('URL classification requires the complete truncated text', () => {
  const preview = clip('https://example.com/' + 'a'.repeat(2040), 2100);
  assert.equal(clipIsUrl(preview), false);
  assert.equal(clipIsUrl(preview, preview.content + ' extra text'), false);
  assert.equal(clipIsUrl(preview, preview.content + 'more'), true);
  assert.equal(clipIsUrl(clip(' https://example.com ')), true);
});

test('mergeDefaultExcludedApps preserves custom entries and deduplicates case-insensitively', () => {
  const merged = mergeDefaultExcludedApps([' custom.exe ', 'keepassxc', 'C:\\Apps\\1password.exe', '']);
  assert.equal(merged[0], 'custom.exe');
  assert.equal(merged[1], 'keepassxc');
  assert.equal(merged[2], 'C:\\Apps\\1password.exe');
  assert.equal(merged.filter((item) => item.toLowerCase().includes('keepassxc')).length, 1);
  assert.equal(merged.filter((item) => item.toLowerCase().includes('1password')).length, 1);
  assert.ok(merged.includes('Bitwarden.exe'));
  assert.equal(merged.length, DEFAULT_EXCLUDED_APPS.length + 1);
});
