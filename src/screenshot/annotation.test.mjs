import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./annotation.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { bounds, renderAnnotations } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

class MockContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this.globalAlpha = 1;
    this.globalCompositeOperation = 'source-over';
    this.stack = [];
  }
  save() {
    this.stack.push([this.globalAlpha, this.globalCompositeOperation]);
  }
  restore() {
    [this.globalAlpha, this.globalCompositeOperation] = this.stack.pop();
  }
  record(name, ...args) {
    this.calls.push({ name, args, operation: this.globalCompositeOperation });
  }
  beginPath() {
    this.record('beginPath');
  }
  moveTo(...a) {
    this.record('moveTo', ...a);
  }
  lineTo(...a) {
    this.record('lineTo', ...a);
  }
  quadraticCurveTo(...a) {
    this.record('quadraticCurveTo', ...a);
  }
  closePath() {
    this.record('closePath');
  }
  rect(...a) {
    this.record('rect', ...a);
  }
  roundRect(...a) {
    this.record('roundRect', ...a);
  }
  arc(...a) {
    this.record('arc', ...a);
  }
  ellipse(...a) {
    this.record('ellipse', ...a);
  }
  clip(...a) {
    this.record('clip', ...a);
  }
  fill(...a) {
    this.record('fill', ...a);
  }
  stroke() {
    this.record('stroke');
  }
  fillRect(...a) {
    this.record('fillRect', ...a);
  }
  clearRect(...a) {
    this.record('clearRect', ...a);
  }
  drawImage(...a) {
    this.record('drawImage', ...a);
  }
  setLineDash(...a) {
    this.record('setLineDash', ...a);
  }
  translate(...a) {
    this.record('translate', ...a);
  }
  rotate(...a) {
    this.record('rotate', ...a);
  }
  fillText(...a) {
    this.record('fillText', ...a);
  }
  strokeText(...a) {
    this.record('strokeText', ...a);
  }
  measureText(s) {
    return { width: s.length * 10 };
  }
  createPattern() {
    return 'pattern';
  }
}
class MockCanvas {
  constructor() {
    this.width = 100;
    this.height = 100;
    this.ctx = new MockContext(this);
  }
  getContext() {
    return this.ctx;
  }
}
const canvases = [];
globalThis.document = {
  createElement() {
    const canvas = new MockCanvas();
    canvases.push(canvas);
    return canvas;
  },
};
const clip = { x: 0, y: 0, width: 100, height: 100 };
const item = (tool, extra = {}) => ({
  id: 1,
  tool,
  points: [
    { x: 10, y: 10 },
    { x: 60, y: 40 },
  ],
  color: '#ff0000',
  width: 3,
  ...extra,
});
function render(items) {
  canvases.length = 0;
  const frame = new MockCanvas();
  const overlay = new MockCanvas();
  const result = renderAnnotations(frame, items, clip, overlay);
  return { frame, overlay, result, layer: canvases[1] };
}

test('reuses and clears rendering buffers across redraws and effects', () => {
  canvases.length = 0;
  const workspace = {};
  const frame = new MockCanvas();
  const overlay = new MockCanvas();
  const effects = [item('mosaic', { mosaicMode: 'blur' }), item('mosaic', { mosaicMode: 'blur' })];
  renderAnnotations(frame, effects, clip, overlay, workspace);
  const allocated = canvases.length;
  assert.equal(allocated, 7);
  const clears = workspace.layer.ctx.calls.filter(call => call.name === 'clearRect').length;
  renderAnnotations(frame, effects, clip, overlay, workspace);
  assert.equal(canvases.length, allocated);
  assert.equal(workspace.layer.ctx.calls.filter(call => call.name === 'clearRect').length, clears + 1);
});

test('magnifier and rotated items expose unrotated geometric bounds', () => {
  assert.deepEqual(
    bounds(
      item('magnifier', {
        points: [
          { x: 30, y: 40 },
          { x: 33, y: 44 },
        ],
      }),
    ),
    { x: 25, y: 35, width: 10, height: 10 },
  );
  assert.deepEqual(bounds(item('rect', { rotation: 90 })), { x: 10, y: 10, width: 50, height: 30 });
});
test('filled arrows fill a head, while an explicit open head stays open', () => {
  const filled = render([item('arrow', { arrowStyle: 'filled' })]).layer.ctx.calls;
  assert.ok(filled.some(c => c.name === 'fill'));
  const open = render([item('arrow', { arrowStyle: 'filled', arrowHead: 'open' })]).layer.ctx.calls;
  assert.equal(
    open.some(c => c.name === 'fill'),
    false,
  );
});
test('local eraser clears the annotation layer, preserving the source frame', () => {
  const { frame, result, layer } = render([item('brush'), item('eraser')]);
  assert.ok(layer.ctx.calls.some(c => c.name === 'stroke' && c.operation === 'destination-out'));
  assert.ok(result.ctx.calls.some(c => c.name === 'drawImage' && c.args[0] === frame));
  assert.equal(
    result.ctx.calls.some(c => c.operation === 'destination-out'),
    false,
  );
});
test('alternating locked runs reuse one selection-sized surface at 4K', () => {
  canvases.length = 0;
  const workspace = {};
  const frame = new MockCanvas();
  frame.width = 3840;
  frame.height = 2160;
  const selection = { x: 0, y: 0, width: 3840, height: 2160 };
  const items = Array.from({ length: 24 }, (_, i) => item('brush', { locked: i % 2 === 1 }));
  items.push(item('eraser'));
  renderAnnotations(frame, items, selection, undefined, workspace);
  assert.equal(canvases.length, 3);
  assert.equal(workspace.run.width, 3840);
  assert.equal(workspace.run.height, 2160);
  assert.equal(workspace.layer.ctx.calls.filter(c => c.name === 'drawImage').length, 24);
  renderAnnotations(frame, items, selection, undefined, workspace);
  assert.equal(canvases.length, 3);
  const withEffect = count => {
    canvases.length = 0;
    const runs = Array.from({ length: count }, (_, i) => item('brush', { locked: i % 2 === 1 }));
    renderAnnotations(frame, [...runs, item('magnifier', { locked: true }), item('eraser')], selection);
    return canvases.length;
  };
  assert.equal(withEffect(24), withEffect(4));
});
test('alternating solid redactions do not allocate snapshots per item', () => {
  const frame = new MockCanvas();
  frame.width = 3840;
  frame.height = 2160;
  const selection = { x: 0, y: 0, width: 3840, height: 2160 };
  const allocated = count => {
    canvases.length = 0;
    const covers = Array.from({ length: count }, (_, i) =>
      item('mosaic', {
        locked: i % 2 === 1,
        mosaicMode: 'solid',
        mosaicShape: 'rect',
      }),
    );
    renderAnnotations(frame, [...covers, item('eraser')], selection);
    return canvases.length;
  };
  assert.equal(allocated(24), allocated(4));
});
test('4K blur, pixelation and lens runs share the same sampling buffers', () => {
  const frame = new MockCanvas();
  frame.width = 3840;
  frame.height = 2160;
  const selection = { x: 0, y: 0, width: frame.width, height: frame.height };
  const allocated = count => {
    canvases.length = 0;
    const effects = Array.from({ length: count }, (_, i) =>
      item(i % 3 === 2 ? 'magnifier' : 'mosaic', {
        locked: i % 2 === 1,
        mosaicMode: i % 3 === 0 ? 'blur' : 'mosaic',
        mosaicShape: 'rect',
      }),
    );
    effects.splice(3, 0, item('eraser'));
    renderAnnotations(frame, [...effects, item('eraser')], selection);
    return canvases.filter(c => c.width >= frame.width && c.height >= frame.height).length;
  };
  assert.equal(allocated(24), allocated(6));
});

test('twenty 4K diagonal erasers checkpoint only stroke tiles before a lens', () => {
  canvases.length = 0;
  const frame = new MockCanvas();
  frame.width = 3840;
  frame.height = 2160;
  const selection = { x: 0, y: 0, width: frame.width, height: frame.height };
  const allocated = count => {
    canvases.length = 0;
    const erasers = Array.from({ length: count }, (_, i) =>
      item('eraser', {
        id: i + 10,
        width: 12,
        eraserProtectedIds: [1],
        points: [
          { x: 0, y: 0 },
          { x: 3840, y: 2160 },
        ],
      }),
    );
    renderAnnotations(frame, [item('brush', { id: 1 }), item('brush', { id: 2 }), ...erasers, item('magnifier')], selection);
    const tiles = canvases.filter(c => c.width <= 128 && c.height <= 128);
    const tilePixels = tiles.reduce((sum, c) => sum + c.width * c.height, 0);
    assert.ok(tiles.length > 0);
    assert.ok(canvases.filter(c => c.width === frame.width && c.height === frame.height).length <= 5);
    return tilePixels;
  };
  const one = allocated(1),
    twenty = allocated(20);
  assert.equal(twenty, one, 'strokes in one sampling interval should share checkpoints');
  assert.ok(twenty < (frame.width * frame.height) / 2, `checkpoint pixels: ${twenty}`);
});

test('rectangular solid effect clips to its geometry and uses the selected color', () => {
  const { layer } = render([item('mosaic', { mosaicMode: 'solid', mosaicShape: 'rect' })]);
  assert.ok(layer.ctx.calls.some(c => c.name === 'rect' && c.args.join(',') === '10,10,50,30'));
  assert.ok(layer.ctx.calls.some(c => c.name === 'clip'));
  assert.ok(canvases.some(c => c.ctx.calls.some(call => call.name === 'fillRect')));
});
test('zero border width omits outlines while retaining the fill', () => {
  const { layer } = render([item('rect', { borderWidth: 0, fillColor: '#fff' })]);
  assert.ok(layer.ctx.calls.some(c => c.name === 'fill'));
  assert.equal(
    layer.ctx.calls.some(c => c.name === 'stroke'),
    false,
  );
});
test('only sampling tools snapshot the frame between annotations', () => {
  const { frame, result } = render([item('rect'), item('brush'), item('mosaic'), item('line')]);
  assert.equal(result.ctx.calls.filter(c => c.name === 'drawImage' && c.args[0] === frame).length, 2);
});
test('arrow controls and callout tips use the third point', () => {
  const points = [
    { x: 10, y: 10 },
    { x: 60, y: 40 },
    { x: 35, y: 75 },
  ];
  assert.deepEqual(bounds(item('arrow', { points })), { x: 10, y: 10, width: 50, height: 30 });
  assert.deepEqual(bounds(item('callout', { points })), { x: 10, y: 10, width: 50, height: 30 });
  let calls = render([item('arrow', { points, arrowStyle: 'curved' })]).layer.ctx.calls;
  assert.ok(calls.some(c => c.name === 'quadraticCurveTo' && c.args.join(',') === '35,75,60,40'));
  calls = render([item('arrow', { points, arrowStyle: 'elbow' })]).layer.ctx.calls;
  assert.ok(calls.some(c => c.name === 'lineTo' && c.args.join(',') === '35,40'));
  calls = render([item('callout', { points })]).layer.ctx.calls;
  assert.ok(calls.some(c => c.name === 'lineTo' && c.args.join(',') === '35,75'));
});
test('flat nib fills a ribbon and tile spacing changes repetition', () => {
  const brush = render([item('brush', { nib: 'flat' })]).layer.ctx.calls;
  assert.ok(brush.some(c => c.name === 'fill'));
  const dense = render([item('watermark', { watermarkText: 'a', watermarkTiled: true, watermarkSpacing: 50 })]).layer.ctx.calls.filter(
    c => c.name === 'fillText',
  ).length;
  const sparse = render([
    item('watermark', { watermarkText: 'a', watermarkTiled: true, watermarkSpacing: 100 }),
  ]).layer.ctx.calls.filter(c => c.name === 'fillText').length;
  assert.ok(dense > sparse);
});
test('step formats render padded and lowercase labels', () => {
  for (const [stepFormat, label] of [
    ['number-padded', '01'],
    ['letter-lower', 'aa'],
  ]) {
    const { layer } = render([item('step', { stepFormat, number: label === '01' ? 1 : 27 })]);
    assert.ok(layer.ctx.calls.some(c => c.name === 'fillText' && c.args[0] === label));
  }
});
