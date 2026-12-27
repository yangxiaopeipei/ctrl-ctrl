import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./geometry.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { intersect, monitorAt, placeToolbar, placeFloatingPanel, placeMagnifier } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

function overlaps(a, b) {
  return intersect(a, b) !== null;
}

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

test('toolbar and floating panels stay outside selection when side or top space exists', () => {
  const work = { x: 0, y: 0, width: 1920, height: 1040 };

  // Tall narrow selection touching top and bottom: toolbar moves to side instead of covering image.
  const tallSel = { x: 100, y: 0, width: 320, height: 1040 };
  const sideBar = { ...placeToolbar(tallSel, 560, 44, work), width: 560, height: 44 };
  assert.equal(overlaps(sideBar, tallSel), false);
  assert.deepEqual(intersect(sideBar, work), sideBar);

  // Selection near bottom: toolbar sits above selection, floating properties must sit above toolbar (not inside selection).
  const bottomSel = { x: 300, y: 460, width: 800, height: 570 };
  const topBar = { ...placeToolbar(bottomSel, 560, 44, work), width: 560, height: 44 };
  assert.equal(overlaps(topBar, bottomSel), false);
  const topProps = { ...placeFloatingPanel(topBar, bottomSel, 352, 240, work), width: 352, height: 240 };
  assert.equal(overlaps(topProps, bottomSel), false);
  assert.equal(overlaps(topProps, topBar), false);
  assert.deepEqual(intersect(topProps, work), topProps);

  // Selection near bottom with toolbar below, not enough room below toolbar for tall panel: must move outside selection.
  const midBottomSel = { x: 300, y: 260, width: 700, height: 580 };
  const belowBar = { ...placeToolbar(midBottomSel, 560, 44, work), width: 560, height: 44 };
  assert.equal(overlaps(belowBar, midBottomSel), false);
  const sideProps = { ...placeFloatingPanel(belowBar, midBottomSel, 352, 240, work), width: 352, height: 240 };
  assert.equal(overlaps(sideProps, midBottomSel), false);
  assert.equal(overlaps(sideProps, belowBar), false);
  assert.deepEqual(intersect(sideProps, work), sideProps);

  // Fullscreen selection with no outside space: still fits work and never covers toolbar.
  const fullSel = { x: 0, y: 0, width: 1920, height: 1040 };
  const fullBar = { ...placeToolbar(fullSel, 560, 44, work), width: 560, height: 44 };
  const fullProps = { ...placeFloatingPanel(fullBar, fullSel, 352, 240, work), width: 352, height: 240 };
  assert.equal(overlaps(fullProps, fullBar), false);
  assert.deepEqual(intersect(fullProps, work), fullProps);
});
