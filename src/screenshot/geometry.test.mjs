import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./geometry.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { intersect, monitorAt, placeToolbar, placeMagnifier } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

test('mixed DPI: adjacent negative-origin screens, taskbar offsets and crossing selections', () => {
  const left = { x: -1920, y: -160, width: 1920, height: 1080, scale_factor: 1 };
  const right = { x: 0, y: 0, width: 3840, height: 2160, scale_factor: 2 };
  const monitors = [left, right];
  const selection = { x: -100, y: 200, width: 440, height: 250 };
  assert.equal(intersect(selection, left).width, 100);
  assert.equal(intersect(selection, right).width, 340);
  assert.equal(monitorAt({ x: -1, y: 300 }, monitors), left);
  assert.equal(monitorAt({ x: 0, y: 300 }, monitors), right);
  for (const m of monitors) {
    for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
      const work = { x: m.x + 48, y: m.y + 20, width: m.width - 48, height: m.height - 80 };
      for (const x of [work.x, work.x + work.width - 1]) {
        for (const y of [work.y, work.y + work.height - 1]) {
          const w = Math.round(510 * scale), h = Math.round(42 * scale);
          const bar = placeToolbar({ x, y, width: 1, height: 1 }, w, h, work);
          const glass = placeMagnifier({ x, y }, Math.round(170 * scale), 112 * scale, work);
          for (const r of [{ ...bar, width: w, height: h }, { ...glass, width: Math.round(170 * scale), height: 112 * scale }]) {
            assert.deepEqual(intersect(r, work), r);
          }
        }
      }
    }
  }
});
