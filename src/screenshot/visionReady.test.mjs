import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../api.ts', import.meta.url), 'utf8');
const file = ts.createSourceFile('api.ts', source, ts.ScriptTarget.Latest, true);
const declaration = file.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'visionReady');
const js = ts.transpileModule(declaration.getText(file), { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const { visionReady } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('anonymous HTTPS vision is ready with safe URL and model', () => {
  const config = { ai_providers: [], ocr_ai_provider: '', vision_api_base: 'https://example.com/v1', vision_api_key: '', vision_api_model: 'vision' };
  assert.equal(visionReady(config), true);
  for (const base of ['http://example.com/v1', 'https://user@example.com/v1', 'https://example.com/v1?key=secret', 'https://example.com/#x']) {
    assert.equal(visionReady({ ...config, vision_api_base: base }), false);
  }
  assert.equal(visionReady({ ...config, vision_api_base: 'http://127.0.0.1:1234/v1' }), true);
  assert.equal(visionReady({ ...config, ocr_ai_provider: 'missing' }), false);
  assert.equal(visionReady({ ...config, vision_api_model: ' ' }), false);
  assert.equal(
    visionReady({
      ...config,
      vision_api_base: '',
      vision_api_model: 'gemini-2.5-flash',
      ocr_ai_provider: 'p1',
      ai_providers: [{ id: 'p1', base_url: 'http://127.0.0.1:3425/v1' }],
    }),
    true,
  );
});
