import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const compile = source =>
  ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const annotation = compile(await readFile(new URL('./annotation.ts', import.meta.url), 'utf8'));
const url = `data:text/javascript;base64,${Buffer.from(annotation).toString('base64')}`;
const interaction = compile(await readFile(new URL('./annotationInteraction.ts', import.meta.url), 'utf8')).replace(
  "'./annotation'",
  `'${url}'`,
);
const {
  hitAnnotation,
  rotatePoint,
  renumberSteps,
  availableStepNumber,
  pointInRect,
  clampPointToRect,
  clipSegmentToRect,
  nextStepAfterPlacement,
} = await import(`data:text/javascript;base64,${Buffer.from(interaction).toString('base64')}`);
const preferences = compile(await readFile(new URL('./annotationPreferences.ts', import.meta.url), 'utf8'));
const { getToolDefaults } = await import(`data:text/javascript;base64,${Buffer.from(preferences).toString('base64')}`);
const item = (tool, points, extra = {}) => ({ id: 1, tool, points, width: 2, color: '#000', ...extra });
const p = (x, y) => ({ x, y });

test('selection boundaries distinguish outside starts from clamped drag positions', () => {
  const rect = { x: 10, y: 20, width: 100, height: 80 };
  for (const point of [p(10, 20), p(110, 100), p(60, 50)]) assert.equal(pointInRect(point, rect), true);
  for (const point of [p(9, 50), p(111, 50), p(50, 19), p(50, 101)]) {
    assert.equal(pointInRect(point, rect), false);
    assert.equal(pointInRect(clampPointToRect(point, rect), rect), true);
  }
});

test('eraser movement clips the raw trajectory without sliding along edges', () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 };
  assert.deepEqual(clipSegmentToRect(p(50, 50), p(150, 70), rect), [p(50, 50), p(100, 60)]);
  assert.equal(clipSegmentToRect(p(150, 70), p(150, 10), rect), null);
  assert.deepEqual(clipSegmentToRect(p(150, 10), p(50, 30), rect), [p(100, 20), p(50, 30)]);
  assert.deepEqual(clipSegmentToRect(p(-50, 50), p(150, 50), rect), [p(0, 50), p(100, 50)]);
  assert.equal(clipSegmentToRect(p(-10, -10), p(-5, 105), rect), null);
  assert.deepEqual(clipSegmentToRect(p(0, 0), p(0, 0), rect), [p(0, 0), p(0, 0)]);
});

test('step placement advances only when auto increment is enabled', () => {
  assert.equal(nextStepAfterPlacement(item('step', [p(0, 0)], { number: 4 })), 5);
  assert.equal(nextStepAfterPlacement(item('step', [p(0, 0)], { number: 4, stepAutoIncrement: false })), 4);
  const locked = item('step', [p(0, 0)], { number: 4, locked: true });
  assert.equal(nextStepAfterPlacement(item('step', [p(0, 0)], { number: availableStepNumber([locked], 4) })), 6);
});

test('line, freehand and mosaic use their paths rather than bounding boxes', () => {
  for (const tool of ['line', 'brush', 'highlighter', 'mosaic']) {
    const shape = item(tool, [p(0, 0), p(100, 100)], { width: 2 });
    assert.equal(hitAnnotation(shape, p(50, 50)), true, tool);
    assert.equal(hitAnnotation(shape, p(5, 90)), false, tool);
  }
});

test('curved and elbow arrows include control-point geometry', () => {
  const curved = item('arrow', [p(0, 0), p(100, 0), p(50, 100)], { arrowStyle: 'curved', arrowHead: 'none' });
  assert.equal(hitAnnotation(curved, p(50, 50)), true);
  assert.equal(hitAnnotation(curved, p(50, 0)), false);
  const elbow = item('arrow', [p(0, 0), p(100, 100), p(150, 0)], { arrowStyle: 'elbow', arrowHead: 'none' });
  assert.equal(hitAnnotation(elbow, p(150, 50)), true);
  assert.equal(hitAnnotation(elbow, p(50, 50)), false);
});

test('outlines, fills, leaders and rotations use visible geometry', () => {
  const rect = item('rect', [p(0, 0), p(100, 80)]);
  assert.equal(hitAnnotation(rect, p(50, 40)), false);
  assert.equal(hitAnnotation({ ...rect, fillColor: '#fff' }, p(50, 40)), true);
  const ellipse = item('ellipse', [p(0, 0), p(100, 80)]);
  assert.equal(hitAnnotation(ellipse, p(2, 2)), false);
  assert.equal(hitAnnotation(ellipse, p(50, 0)), true);
  for (const tool of ['rect', 'ellipse']) {
    const defaults = item(tool, [p(0, 0), p(100, 80)], getToolDefaults(tool));
    assert.equal(hitAnnotation(defaults, p(50, 40)), false, `${tool} transparent default`);
  }
  const callout = item('callout', [p(0, 0), p(100, 40), p(150, 100)]);
  assert.equal(hitAnnotation(callout, p(150, 100)), true);
  const line = item('line', [p(0, 0), p(100, 0)], { rotation: 90 });
  assert.equal(hitAnnotation(line, rotatePoint(p(25, 0), p(50, 0), 90)), true);
  assert.equal(hitAnnotation(line, p(25, 0)), false);
});

test('watermarks hit their angled and tiled positions', () => {
  const mark = item('watermark', [p(10, 10)], { watermarkText: 'abc', fontSize: 10, watermarkAngle: 90 });
  assert.equal(hitAnnotation(mark, p(5, 25)), true);
  assert.equal(hitAnnotation(mark, p(35, 10)), false);
  const tiled = { ...mark, watermarkAngle: 0, watermarkTiled: true, watermarkSpacing: 100 };
  assert.equal(hitAnnotation(tiled, p(105, 105), { x: 0, y: 0, width: 300, height: 300 }), true);
  assert.equal(hitAnnotation(tiled, p(160, 160), { x: 0, y: 0, width: 300, height: 300 }), false);
});

test('renumber reserves locked numbers and preserves locked annotations', () => {
  const locked = item('step', [p(0, 0)], { id: 2, number: 2, locked: true });
  const input = [item('step', [p(0, 0)], { number: 8 }), locked, item('step', [p(0, 0)], { id: 3, number: 9 })];
  const result = renumberSteps(input, 1);
  assert.deepEqual(
    result.items.map(i => i.number),
    [1, 2, 3],
  );
  assert.equal(result.items[1], locked);
  assert.equal(result.next, 4);
  assert.equal(availableStepNumber(input, 2), 3);
});
