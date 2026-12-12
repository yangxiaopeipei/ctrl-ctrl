import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';

const browser = [
  process.env.CHROME_BIN,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find(path => path && existsSync(path));

// Run the real React event handlers in a fresh browser profile without native capture or clipboard access.
async function exercise({ createElement, createRoot, AnnotationEditor, ScreenshotOverlay }) {
  const tick = () => new Promise(resolve => setTimeout(resolve, 30));
  const check = (ok, reason) => {
    if (!ok) throw new Error(reason);
  };
  const frame = document.createElement('canvas');
  frame.width = 400;
  frame.height = 300;
  const toolbar = document.querySelector('.ss-toolbar');
  const rect = { x: 0, y: 0, width: 400, height: 300 };
  let editor;
  const root = createRoot(document.querySelector('main'));
  root.render(
    createElement(AnnotationEditor, {
      frame,
      rect,
      toolbarHost: toolbar,
      ref: ref => (editor = ref),
      hybrid: { toolbar, work: rect, busy: false },
    }),
  );
  await tick();
  let canvas = document.querySelector('main canvas');
  // Synthetic pointers aren't registered with the browser's pointer capture manager.
  canvas.setPointerCapture = () => {};
  const pointer = async (type, x, y) => {
    canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1 }));
    await tick();
  };
  const click = async selector => {
    document.querySelector(selector).click();
    await tick();
  };
  const key = async (key, ctrlKey = false) => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ctrlKey }));
    await tick();
  };
  const draw = async () => {
    await pointer('pointerdown', 50, 50);
    await pointer('pointermove', 200, 200);
    await pointer('pointerup', 200, 200);
  };
  const calls = [];
  window.__TAURI_INTERNALS__ = {
    invoke: async command => {
      calls.push(command);
      return [];
    },
  };
  await click('[aria-label="矩形选项"]');
  const shapes = [...document.querySelectorAll('.hybrid-popup .hybrid-menu-item > span:first-of-type')];
  check(shapes.map(el => el.textContent).join(',') === '矩形,椭圆,直线', 'shape choices are split');
  check(!document.querySelector('[data-hybrid-slot="ellipse"]'), 'duplicate ellipse slot');
  shapes[1].click();
  await tick();
  check(document.querySelector('[data-hybrid-slot="rect"] [aria-label="椭圆 (E)"][aria-pressed=true]'), 'ellipse did not select in shape group');
  await click('[aria-label="矩形选项"]');
  await key('l');
  check(
    !document.querySelector('.hybrid-popup') && document.querySelector('[aria-label="直线 (L)"][aria-pressed=true]'),
    'menu shortcut failed',
  );
  await key('r');
  const input = document.querySelector('input[aria-label="边框宽"]');
  input.focus();
  const originalWidth = input.value;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '34');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  await key('Escape');
  check(
    input.value === originalWidth && calls.filter(c => c === 'screenshot_ack_escape').length === 1,
    'Escape must revert and acknowledge once',
  );
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '20');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  await draw();
  check(document.activeElement === canvas, 'focus did not return to canvas');
  check(editor.exportRgba()[(100 * 400 + 57) * 4 + 3] > 200, 'first stroke did not use the pending width');
  await key('z', true);
  check(!editor.hasAnnotations(), 'Ctrl+Z did not undo the drawing');
  await key('n');
  check(document.querySelector('[data-hybrid-slot="step"] [aria-pressed="true"]'), 'shortcut did not select step');
  await click('[aria-label="画笔选项"]');
  check(document.querySelector('.hybrid-popup'), 'group failed to open');
  await pointer('pointerdown', 130, 130);
  await pointer('pointerup', 130, 130);
  check(!document.querySelector('.hybrid-popup') && !editor.hasAnnotations(), 'dismissal drew a step or left the menu open');
  await pointer('pointerdown', 130, 130);
  await pointer('pointerup', 130, 130);
  check(editor.hasAnnotations(), 'next click failed to draw');
  const stamp = async x => {
    await pointer('pointerdown', x, 130);
    await pointer('pointerup', x, 130);
  };
  const stepLabels = () => {
    const labels = [];
    const drawText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      labels.push(text);
      return drawText.call(this, text, ...args);
    };
    try {
      editor.exportRgba();
    } finally {
      CanvasRenderingContext2D.prototype.fillText = drawText;
    }
    return labels.join(',');
  };
  await stamp(230);
  await key('z', true);
  await pointer('pointerdown', 260, 130);
  await pointer('pointercancel', 260, 130);
  await stamp(300);
  check(stepLabels() === '1,2', 'undo or pointer cancel skipped a number');
  await key('z', true);
  await key('y', true);
  await stamp(360);
  check(stepLabels() === '1,2,3', 'redo failed to restore counter');
  await key('z', true);
  await key('z', true);
  await click('[aria-label="画笔选项"]');
  const eraser = [...document.querySelectorAll('.hybrid-menu-item')].find(button => button.textContent.includes('橡皮擦'));
  eraser.click();
  await tick();
  const select = document.querySelector('select[aria-label="擦除模式"]');
  select.focus();
  select.value = 'whole';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  document.querySelector('[data-hybrid-slot="rect"] button').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  await tick();
  check(document.querySelector('.hybrid-popup'), 'context menu failed to open');
  await pointer('pointerdown', 130, 130);
  await pointer('pointerup', 130, 130);
  check(editor.hasAnnotations(), 'menu dismissal erased a step');
  await pointer('pointerdown', 130, 130);
  await pointer('pointerup', 130, 130);
  check(!editor.hasAnnotations(), 'whole eraser did not work after dismissal');
  await key('m');
  await click('button[aria-label="纯色"]');
  check(!document.querySelector('.ann-slider input[aria-label="颗粒大小"]'), 'solid mode still shows mosaic strength');
  await click('button[aria-label="矩形"]');
  check(!document.querySelector('input[aria-label="笔刷大小"]'), 'rectangle mode still shows brush size');
  await click('button[aria-label="自由"]');
  const brush = document.querySelector('input[aria-label="笔刷大小"]');
  brush.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(brush, '48');
  brush.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  await draw();
  const pixels = editor.exportRgba();
  check(
    pixels[(120 * 400 + 150) * 4 + 3] > 200 && pixels[(120 * 400 + 158) * 4 + 3] === 0,
    'brush width differs from displayed pixels',
  );
  await click('[data-hybrid-slot="text"] button');
  await click('button[aria-label="中"]');
  check(document.querySelector('button[aria-label="中"][aria-pressed="true"]'), 'center alignment not applied');

  const reopen = async (initialAnnotations, initialNextStep, selection = rect) => {
    root.render(null);
    await tick();
    root.render(
      createElement(AnnotationEditor, {
        frame,
        rect: selection,
        initialAnnotations,
        initialNextStep,
        toolbarHost: toolbar,
        ref: ref => (editor = ref),
        hybrid: { toolbar, work: rect, busy: false },
      }),
    );
    await tick();
    canvas = document.querySelector('main canvas');
    canvas.setPointerCapture = () => {};
  };
  const savedAnnotations = editor.getAnnotations();
  const savedPixels = editor.exportRgba();
  await reopen(savedAnnotations, editor.getNextStep());
  check(editor.hasAnnotations(), 'annotations did not survive editor remount');
  check(
    editor.exportRgba().every((value, index) => value === savedPixels[index]),
    'remounted export changed',
  );
  const copy = editor.getAnnotations();
  copy[0].points[0].x = -100;
  check(editor.getAnnotations()[0].points[0].x !== -100, 'session annotations share mutable points');
  await reopen([], null);
  await key('n');
  for (const x of [60, 120, 180]) await stamp(x);
  await reopen(editor.getAnnotations(), editor.getNextStep());
  await key('n');
  await stamp(240);
  check(stepLabels() === '1,2,3,4', 'reopening a pin restarted numbering');
  const cover = {
    id: 1,
    tool: 'mosaic',
    mosaicMode: 'solid',
    mosaicShape: 'rect',
    color: '#000000',
    width: 4,
    points: [
      { x: 100, y: 100 },
      { x: 170, y: 160 },
    ],
  };
  await reopen([cover], null, { x: 100, y: 50, width: 200, height: 200 });
  await key('n');
  await stamp(10);
  check(editor.getAnnotations().length === 1, 'outside click drew on selection edge');
  await click('[aria-label="画笔选项"]');
  Array.from(document.querySelectorAll('.hybrid-menu-item'))
    .find(btn => btn.textContent.includes('橡皮擦'))
    .click();
  await tick();
  check(document.querySelector('select[aria-label="擦除模式"]').value === 'whole', 'expected whole-object eraser');
  await stamp(10);
  check(editor.hasAnnotations(), 'outside click erased a redaction');
  await pointer('pointerdown', 110, 60);
  await pointer('pointermove', 10, 60);
  await pointer('pointermove', 10, 140);
  await pointer('pointerup', 10, 140);
  check(editor.hasAnnotations(), 'outside drag was projected onto an edge redaction');
  await pointer('pointerdown', 110, 60);
  await pointer('pointermove', 10, 60);
  await pointer('pointermove', 10, 190);
  await pointer('pointerup', 110, 190);
  check(editor.hasAnnotations(), 'outside travel connected the exit and reentry along the selection edge');
  await pointer('pointerdown', 110, 60);
  await pointer('pointerup', 110, 190);
  check(!editor.hasAnnotations(), 'final pointer-up segment did not erase');
  await key('z', true);
  check(editor.hasAnnotations(), 'undo did not restore the final segment');
  await stamp(110);
  check(!editor.hasAnnotations(), 'inside click should erase');

  await reopen([{ ...cover, locked: true }], null);
  await click('[data-hybrid-slot="brush"] .hybrid-tool-expand');
  Array.from(document.querySelectorAll('.hybrid-menu-item'))
    .find(btn => btn.textContent.includes('橡皮擦'))
    .click();
  await tick();
  const eraseMode = document.querySelector('select[aria-label="擦除模式"]');
  eraseMode.value = 'local';
  eraseMode.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  await pointer('pointerdown', 105, 130);
  await pointer('pointermove', 165, 130);
  await pointer('pointerup', 165, 130);
  const protectedPixels = editor.exportRgba();
  check(protectedPixels[(130 * 400 + 130) * 4 + 3] === 255, 'locked cover not opaque');
  await key('v');
  canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 130, clientY: 110 }));
  await tick();
  Array.from(document.querySelectorAll('[role=menuitem]'))
    .find(btn => btn.textContent === '解锁')
    .click();
  await tick();
  check(!editor.getAnnotations()[0].locked, 'cover did not unlock');
  check(
    editor.exportRgba().every((v, i) => v === protectedPixels[i]),
    'unlock replayed an old erase through the cover',
  );
  await reopen(editor.getAnnotations(), null);
  check(
    editor.exportRgba().every((v, i) => v === protectedPixels[i]),
    'remount exposed the cover',
  );
  const external = editor.getAnnotations();
  external[1].eraserProtectedIds.length = 0;
  check(
    editor.exportRgba().every((v, i) => v === protectedPixels[i]),
    'exported snapshot mutated live protection',
  );
  delete external[1].eraserProtectedIds;
  external[0].locked = true;
  await reopen(external, null);
  check(editor.getAnnotations()[1].eraserProtectedIds.includes(cover.id), 'legacy eraser protection not restored');
  root.render(null);
  await tick();
  toolbar.remove();
  // The overlay occupies the full viewport, unlike the fixed-size editor fixture.
  document.querySelector('main').style.cssText = 'position:fixed;inset:0';
  const width = innerWidth * 2,
    height = innerHeight * 2;
  let intent = 'capture';
  const submitted = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (command, args) => {
      calls.push(command);
      if (command === 'screenshot_finish') submitted.push(args);
      if (command === 'get_config') return { screenshot_snap_distance: 10 };
      if (command === 'screenshot_pending')
        return {
          id: 1,
          intent,
          width,
          height,
          origin_x: 0,
          origin_y: 0,
          cursor_x: 20,
          cursor_y: 20,
          monitors: [],
          windows: [{ x: 212, y: 80, width: 120, height: 240 }],
        };
      if (command === 'screenshot_frame') return new ArrayBuffer(width * height * 4);
      return [];
    },
  };
  root.render(createElement(ScreenshotOverlay));
  await new Promise(resolve => setTimeout(resolve, 200));
  const surface = document.querySelector('.ss-input');
  surface.setPointerCapture = () => {};
  for (const [type, coord] of [
    ['pointerdown', 50],
    ['pointermove', 100],
    ['pointerup', 100],
  ]) {
    surface.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: coord, clientY: coord }));
    await tick();
  }
  check(document.querySelector('.ss-size-label').textContent.includes('100 × 100'), '200% scale snapped to an edge 12 px away');
  await click('.ss-size-label');
  Array.from(document.querySelectorAll('.ss-precision button'))
    .find(btn => btn.textContent === '16:9')
    .click();
  await tick();
  check(document.querySelector('.ss-precision').checkValidity(), 'fractional ratio blocked submission');
  await click('.ss-apply');
  check(document.querySelector('.ss-size-label').textContent.includes('100 × 56'), 'ratio not rounded to image pixels');
  await key('n');
  const overlayCanvas = document.querySelector('.ss-overlay > canvas:not(.ss-frame)');
  overlayCanvas.setPointerCapture = () => {};
  for (const type of ['pointerdown', 'pointerup']) {
    overlayCanvas.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 65, clientY: 65 }));
    await tick();
  }
  for (const label of ['长截图', '录制 GIF']) {
    await click('[data-ss-toggle]');
    Array.from(document.querySelectorAll('.ss-operation-list button'))
      .find(btn => btn.textContent === label)
      .click();
    await tick();
    check(
      document.querySelector('dialog[open]') && !calls.some(c => c.startsWith('screenshot_start_')),
      'capture started without warning',
    );
    if (label === '长截图') {
      await click('dialog button:first-child');
      check(!document.querySelector('[aria-label="撤销"]').disabled, 'returning to editor lost annotations');
    } else {
      await click('dialog button:last-child');
      check(calls.filter(c => c === 'screenshot_start_gif').length === 1, 'confirmation should start exactly one recording');
    }
  }
  for (intent of ['ocr', 'translate']) {
    root.render(createElement(ScreenshotOverlay, { key: intent }));
    await new Promise(resolve => setTimeout(resolve, 200));
    await key('f');
    await click('.ss-size-label');
    for (const label of ['640×480', '16:9']) {
      Array.from(document.querySelectorAll('.ss-precision button'))
        .find(btn => btn.textContent === label)
        .click();
      await tick();
    }
    await click('.ss-apply');
    const area = document.querySelector('.ss-input');
    area.setPointerCapture = () => {};
    for (const [type, x, y] of [
      ['pointerdown', 350, 100],
      ['pointermove', 450, 220],
      ['pointerup', 450, 220],
    ]) {
      area.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, altKey: true }));
      await tick();
      if (type === 'pointermove')
        check(document.querySelector('.ss-size-label').textContent.includes('200 × 113'), 'wrong locked preview');
    }
    const sent = submitted.at(-1);
    check(
      sent?.mode === intent && sent.rect.x === 700 && sent.rect.y === 200 && sent.rect.width === 200 && sent.rect.height === 113,
      `${intent} submitted pixels outside the preview`,
    );
  }
  root.unmount();
}

async function exerciseTranslation({ createElement, createRoot, PinText }) {
  const tick = () => new Promise(resolve => setTimeout(resolve, 45));
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const image = document.createElement('canvas');
  const cacheRef = { current: null };
  let resolveVision;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'get_config')
      return {
        ocr_engine: 'windows',
        ai_providers: [],
        translate_providers: ['google', 'deepl'],
        deepl_key: 'test',
        vision_api_base: 'https://example.com/v1',
        vision_api_model: 'test',
      };
    if (cmd === 'ocr_image' && args.engine === 'vision_api')
      return new Promise(resolve => {
        resolveVision = resolve;
      });
    if (cmd === 'ocr_image') return { full_text: '', lines: [], blocks: [], has_boxes: false, engine: 'windows' };
    return [];
  };
  const render = async panelOpen => {
    root.render(createElement(PinText, { image, pinId: 'test', mode: 'translate', cacheRef, panelOpen }));
    await tick();
  };
  await render(true);
  const start = async () => {
    mount.querySelector('button[title*="视觉 API 结合语境直译"]').click();
    await tick();
  };
  await start();
  resolveVision({ full_text: 'vision-success' });
  await tick();
  if (!mount.textContent.includes('vision-success')) throw new Error('empty OCR hid the vision result');
  for (const expanded of [true, false]) {
    await start();
    if (expanded) mount.querySelectorAll('.pt-eng-pill')[1].click();
    else {
      await render(false);
      const engine = mount.querySelector('select[aria-label="翻译引擎"]');
      engine.value = 'google';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await tick();
    resolveVision({ full_text: 'stale-result' });
    await tick();
    if (cacheRef.current.visionText || mount.textContent.includes('stale-result'))
      throw new Error('engine switch accepted stale result');
  }
  for (const localFirst of [true, false]) {
    let resolveLocal;
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === 'ocr_image' && args.engine === 'windows')
        return new Promise(resolve => {
          resolveLocal = resolve;
        });
      if (cmd === 'ocr_image' && args.engine === 'vision_api' && args.visionTranslateTo !== 'auto')
        throw new Error('premature target detection');
      return invoke(cmd, args);
    };
    const freshCache = { current: null };
    root.render(
      createElement(PinText, {
        key: String(localFirst),
        image,
        pinId: 'race',
        mode: 'translate',
        cacheRef: freshCache,
        panelOpen: true,
      }),
    );
    await tick();
    await start();
    const local = () => resolveLocal({ full_text: '中文', lines: [], blocks: [], has_boxes: false, engine: 'windows' });
    const vision = () => resolveVision({ full_text: 'kept-translation' });
    if (localFirst) local();
    else vision();
    await tick();
    if (localFirst) vision();
    else local();
    await tick();
    if (!mount.textContent.includes('kept-translation'))
      throw new Error(`OCR discarded manual vision translation, localFirst=${localFirst}`);
    window.__TAURI_INTERNALS__.invoke = invoke;
  }
  root.unmount();
}

test(
  'screenshot editor, precision selection, live transition and translation regressions',
  {
    skip: browser ? false : 'Set CHROME_BIN to a Chromium browser executable',
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pipe-editor-'));
    try {
      const entry = fileURLToPath(new URL('./editor-test-entry.js', import.meta.url)).replaceAll('\\', '/');
      const result = await build({
        configFile: false,
        logLevel: 'error',
        esbuild: { jsx: 'automatic' },
        define: { 'process.env.NODE_ENV': JSON.stringify('production') },
        plugins: [
          {
            name: 'editor-test',
            resolveId: id => (id.endsWith('editor-test-entry.js') ? entry : null),
            load: id =>
              id === entry
                ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {AnnotationEditor} from './AnnotationEditor'; export {default as ScreenshotOverlay} from '../ScreenshotOverlay'; export {default as PinText} from './PinText';`
                : null,
          },
        ],
        build: { write: false, lib: { entry, name: 'EditorTest', formats: ['iife'] } },
      });
      const chunk = [result].flat()[0].output.find(item => item.type === 'chunk');
      await writeFile(join(dir, 'bundle.js'), chunk.code);
      const page = join(dir, 'test.html');
      await writeFile(
        page,
        `<main style="position:absolute;inset:0;width:400px;height:300px"></main><div class="ss-toolbar"></div>
      <script src="bundle.js"></script><script>(${exercise})(EditorTest).then(()=>(${exerciseTranslation})(EditorTest)).then(()=>document.body.textContent='PASSED', e=>document.body.textContent=e.stack)</script>`,
      );
      const { stdout } = await promisify(execFile)(
        browser,
        [
          '--headless',
          '--disable-gpu',
          '--no-first-run',
          `--user-data-dir=${join(dir, 'profile')}`,
          '--virtual-time-budget=10000',
          '--dump-dom',
          pathToFileURL(page).href,
        ],
        { timeout: 30000 },
      );
      assert.match(stdout, /<body>PASSED<\/body>/, stdout.slice(0, 600));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
