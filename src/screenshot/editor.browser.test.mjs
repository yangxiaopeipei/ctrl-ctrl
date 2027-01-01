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

async function exerciseQrOcr({ createElement, createRoot, PinText }) {
  const tick = () => new Promise(resolve => setTimeout(resolve, 45));
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const image = document.createElement('canvas');
  image.width = 240;
  image.height = 240;
  const cacheRef = { current: null };
  const opened = [];
  const copied = [];
  const prevInvoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'get_config')
      return {
        ocr_engine: 'windows',
        ai_providers: [],
        translate_providers: ['google'],
      };
    if (cmd === 'ocr_image')
      return {
        engine: 'windows',
        lang: 'zh-Hans-CN',
        full_text: 'https://example.com/qr\njavascript:alert(1)',
        lines: [],
        blocks: [],
        qr_codes: [
          { text: 'https://example.com/qr', x: 20, y: 20, w: 90, h: 90 },
          { text: 'javascript:alert(1)', x: 130, y: 20, w: 90, h: 90 },
        ],
        has_boxes: true,
      };
    if (cmd === 'open_url') {
      opened.push(args.url);
      return;
    }
    if (cmd === 'copy_text') {
      copied.push(args.text);
      return;
    }
    return [];
  };
  try {
    root.render(createElement(PinText, { image, pinId: 'qr-test', mode: 'ocr', cacheRef, panelOpen: true }));
    await tick();
    const cards = mount.querySelectorAll('.pt-qr-card');
    if (cards.length !== 2) throw new Error(`expected 2 QR cards, got ${cards.length}`);
    const boxes = mount.querySelectorAll('.pt-qr-box');
    if (boxes.length !== 2) throw new Error(`expected 2 QR boxes on stage, got ${boxes.length}`);
    const openBtns = mount.querySelectorAll('.pt-qr-open');
    if (openBtns.length !== 1) throw new Error(`expected only 1 safe http(s) open button, got ${openBtns.length}`);
    openBtns[0].click();
    await tick();
    if (opened[0] !== 'https://example.com/qr') throw new Error(`unexpected opened url: ${opened[0]}`);
    boxes[1].click();
    await tick();
    if (copied[0] !== 'javascript:alert(1)') throw new Error(`unexpected copied qr text: ${copied[0]}`);
  } finally {
    root.unmount();
    mount.remove();
    window.__TAURI_INTERNALS__.invoke = prevInvoke;
  }
}

async function exerciseOutsidePlacement({ createElement, createRoot, ScreenshotOverlay, PinWindow, PinToolbar }, cssText) {
  const tick = () => new Promise(resolve => setTimeout(resolve, 45));
  const check = (ok, reason) => {
    if (!ok) throw new Error(reason);
  };
  const style = document.createElement('style');
  style.textContent = cssText;
  document.head.append(style);
  const prevMainStyle = document.querySelector('main').style.cssText;
  const barMount = document.createElement('div');
  barMount.style.cssText = 'position:fixed;left:0;top:420px;width:300px;height:36px';
  document.body.append(barMount);
  try {
    // 1. ScreenshotOverlay: selection near bottom forces toolbar above selection; floating properties must also stay outside selection.
    document.querySelector('main').style.cssText = 'position:fixed;inset:0';
    const w = innerWidth,
      h = innerHeight;
    let pinGeom = { x: 100, y: 80, width: 420, height: 220 };
    let cbId = 0;
    const callbacks = new Map();
    const listeners = new Map();
    const emit = (event, payload) => {
      for (const fn of listeners.get(event) || []) fn({ event, payload });
    };
    let pinBarShown = 0;
    let pinDragCalls = 0;
    let simulateMoveOnDrag = false;
    window.__TAURI_INTERNALS__ = {
      transformCallback: cb => {
        const id = ++cbId;
        callbacks.set(id, cb);
        return id;
      },
      invoke: async (cmd, args = {}) => {
        if (cmd === 'plugin:event|listen') {
          const list = listeners.get(args.event) || [];
          const fn = callbacks.get(args.handler);
          if (fn) list.push(fn);
          listeners.set(args.event, list);
          return ++cbId;
        }
        if (cmd === 'get_config') return { screenshot_snap_distance: 10, theme: 'light' };
        if (cmd === 'screenshot_pending')
          return {
            id: 99,
            intent: 'capture',
            width: w,
            height: h,
            origin_x: 0,
            origin_y: 0,
            cursor_x: 10,
            cursor_y: 10,
            monitors: [{ x: 0, y: 0, width: w, height: h, work_x: 0, work_y: 0, work_w: w, work_h: h, scale_factor: 1 }],
            windows: [],
          };
        if (cmd === 'screenshot_frame') return new ArrayBuffer(w * h * 4);
        if (cmd === 'pin_get_init')
          return {
            kind: 'image',
            mode: 'pin',
            text: null,
            image_width: 420,
            image_height: 220,
            ...pinGeom,
            work_x: 0,
            work_y: 0,
            work_w: 1920,
            work_h: 1040,
            scale_factor: 1,
            opacity: 1,
            locked: false,
            dock: false,
            view: { rotation: 0, flip_x: false, flip_y: false, gray: false, invert: false, previous: null },
          };
        if (cmd === 'pin_get_image') return new ArrayBuffer(420 * 220 * 4);
        if (cmd === 'pin_fit_geometry' || cmd === 'pin_set_geometry') {
          pinGeom = {
            x: args.x ?? pinGeom.x,
            y: args.y ?? pinGeom.y,
            width: args.width,
            height: args.height,
          };
          return pinGeom;
        }
        if (cmd === 'pin_bar_show') {
          pinBarShown++;
          return null;
        }
        if (cmd === 'pin_bar_get_state') {
          return { pin_id: 'pin-test', kind: 'image', has_text: false, locked: false };
        }
        if (cmd === 'pin_bar_action') {
          emit('pin-bar-command', args.action);
          return null;
        }
        if (cmd === 'pin_start_drag') {
          pinDragCalls++;
          if (simulateMoveOnDrag) {
            pinGeom = { ...pinGeom, x: 340, y: 260 };
            emit('pin-moved', { x: 340, y: 260 });
            return true;
          }
          return false;
        }
        if (cmd === 'pin_snap') return [pinGeom.x, pinGeom.y];
        return [];
      },
    };
    const root = createRoot(document.querySelector('main'));
    root.render(createElement(ScreenshotOverlay));
    await new Promise(resolve => setTimeout(resolve, 200));
    const surface = document.querySelector('.ss-input');
    surface.setPointerCapture = () => {};
    const selTop = Math.max(360, Math.floor(h * 0.45));
    const selBottom = h - 4;
    for (const [type, x, y] of [
      ['pointerdown', 80, selTop],
      ['pointermove', Math.min(w - 420, 680), selBottom],
      ['pointerup', Math.min(w - 420, 680), selBottom],
    ]) {
      surface.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y }));
      await tick();
    }
    document.querySelector('[data-hybrid-slot="rect"] .hybrid-tool-button').click();
    await tick();
    const selRight = Math.min(w - 420, 680);
    const selBox = { x: 80, y: selTop, width: selRight - 80, height: selBottom - selTop };
    const tbRect = document.querySelector('.ss-toolbar').getBoundingClientRect();
    const propRect = document.querySelector('.floating-properties').getBoundingClientRect();
    const boxOverlaps = (r, s) =>
      Math.min(r.right, s.x + s.width) > Math.max(r.left, s.x) &&
      Math.min(r.bottom, s.y + s.height) > Math.max(r.top, s.y);
    check(tbRect.bottom <= selBox.y, `ss-toolbar overlapped selection: tb.bottom=${tbRect.bottom} sel.y=${selBox.y}`);
    check(!boxOverlaps(propRect, selBox), `floating-properties overlapped selection: ${JSON.stringify(propRect)} vs ${JSON.stringify(selBox)}`);

    // 1b. Selection with toolbar below but insufficient room below toolbar: floating properties moves outside selection instead of flipping into selection.
    root.render(createElement(ScreenshotOverlay, { key: 'second' }));
    await new Promise(resolve => setTimeout(resolve, 200));
    const surface2 = document.querySelector('.ss-input');
    surface2.setPointerCapture = () => {};
    const sel2Bottom = h - 80;
    for (const [type, x, y] of [
      ['pointerdown', 80, 120],
      ['pointermove', selRight, sel2Bottom],
      ['pointerup', selRight, sel2Bottom],
    ]) {
      surface2.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y }));
      await tick();
    }
    document.querySelector('[data-hybrid-slot="rect"] .hybrid-tool-button').click();
    await tick();
    const sel2Box = { x: 80, y: 120, width: selRight - 80, height: sel2Bottom - 120 };
    const tb2Rect = document.querySelector('.ss-toolbar').getBoundingClientRect();
    const prop2Rect = document.querySelector('.floating-properties').getBoundingClientRect();
    check(tb2Rect.top >= sel2Box.y + sel2Box.height, `ss-toolbar2 overlapped selection: tb.top=${tb2Rect.top} sel.bottom=${sel2Box.y + sel2Box.height}`);
    check(!boxOverlaps(prop2Rect, sel2Box), `floating-properties2 overlapped selection: ${JSON.stringify(prop2Rect)} vs ${JSON.stringify(sel2Box)}`);
    root.unmount();
    await tick();

    // 2. PinWindow + external PinToolbar: normal pin has NO in-frame toolbar; external PinToolbar triggers annotation mode; annotation window is draggable and preserves moved position.
    document.querySelector('main').style.cssText = 'position:fixed;left:0;top:0;width:880px;height:360px';
    const pinRoot = createRoot(document.querySelector('main'));
    const barRoot = createRoot(barMount);
    pinRoot.render(createElement(PinWindow, { pinId: 'pin-test' }));
    barRoot.render(createElement(PinToolbar));
    await new Promise(resolve => setTimeout(resolve, 150));
    check(!document.querySelector('main .pin-toolbar'), 'normal pin window still rendered .pin-toolbar inside frame');
    document.querySelector('.pin-window').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    await tick();
    check(pinBarShown >= 1, 'hovering pin window did not request external pin-bar');

    const editBtn = barMount.querySelector('button[title*="原地补标注"]');
    check(Boolean(editBtn), 'external PinToolbar did not render annotation button');
    editBtn.click();
    await tick();
    const main = document.querySelector('main');
    const barEl = main.querySelector('.pin-toolbar-editing');
    const imageFrame = main.querySelector('.pin-image-frame');
    const tools = [...barEl.querySelectorAll('button.ann-btn[aria-pressed]')];
    const setControlValue = (input, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const directFields = {
      矩形: ['边框宽', '填充', '填充不透明度'],
      文字: ['字体', '字号', '粗体', '斜体'],
      画笔: ['粗细', '不透明度'],
      标注气泡: ['字号', '边框', '填充'],
      马赛克: ['马赛克', '模糊', '纯色', '矩形', '自由'],
      水印: ['文字', '字号', '角度'],
    };
    for (const width of [760, 750, 602, 599, 320, 880]) {
      main.style.width = `${width}px`;
      main.style.height = width === 750 ? '200px' : '360px';
      const selectTool = tools.find(button => button.getAttribute('aria-label') === '调整选区');
      selectTool.click();
      await tick();
      const baseImgRect = imageFrame.getBoundingClientRect();
      const baseBarRect = barEl.getBoundingClientRect();
      check(baseImgRect.height > 0, `toolbar exhausted the canvas at ${width}px (toolbar ${baseBarRect.height}px)`);
      if (width >= 602) check(baseBarRect.height <= 84, `toolbar wrapped at ${width}px`);
      check(barEl.querySelector('.ann-options').offsetHeight <= (width >= 602 ? 36 : 64), `properties left too much space at ${width}px`);
      const checkLayout = label => {
        const barRect = barEl.getBoundingClientRect();
        const imageRect = imageFrame.getBoundingClientRect();
        check(Math.abs(barRect.height - baseBarRect.height) < 0.5, `toolbar height changed for ${label}`);
        check(barRect.bottom <= imageRect.top + 0.5, `toolbar overlapped image for ${label}`);
        check(['x', 'y', 'width', 'height'].every(key => Math.abs(imageRect[key] - baseImgRect[key]) < 0.5),
          `image shifted or resized for ${label}: ${JSON.stringify(imageRect)} vs ${JSON.stringify(baseImgRect)}`);
      };
      for (const button of tools.filter(button => button !== selectTool)) {
        button.click();
        await tick();
        const label = `${button.getAttribute('aria-label')} at ${width}px`;
        const props = barEl.querySelector('.ann-properties');
        checkLayout(label);
        const name = button.getAttribute('aria-label');
        if (name === '选择标注') continue;
        check(props, `missing property bar for ${label}`);
        check(!props.querySelector('select[aria-label="样式分组"]'), `extra group selection for ${label}`);
        for (const field of directFields[name] || []) {
          const control = props.querySelector(`[aria-label="${field}"]`);
          check(control?.offsetWidth > 0, `missing direct control ${field} for ${label}`);
        }
        const checkRow = () => {
          const row = props.querySelector('.ann-quick-controls');
          check(row.scrollWidth <= row.clientWidth + 1, `properties overflowed for ${label}: ${row.scrollWidth} > ${row.clientWidth}`);
          check(props.scrollWidth <= props.clientWidth + 1, `palette overflowed for ${label}`);
          check(row.offsetHeight <= 27 && props.offsetHeight <= (width >= 602 ? 27 : 58), `properties wrapped for ${label}`);
          for (const select of row.querySelectorAll('select')) {
            check(select.offsetWidth >= 40, `unusable ${select.getAttribute('aria-label')} for ${label}: ${select.offsetWidth}px`);
          }
          checkLayout(label);
        };
        checkRow();
        if (name === '画笔' && width === 760) {
          const range = props.querySelector('input[aria-label="粗细滑杆"]');
          const number = props.querySelector('input[aria-label="粗细"]');
          setControlValue(range, '13');
          await tick();
          range.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
          await tick();
          check(number.value === '13', 'brush slider and numeric value diverged');
          number.focus();
          setControlValue(number, '7');
          await tick();
          number.blur();
          await tick();
          check(range.value === '7', 'typing a width did not update the slider');
        }
        if (name === '马赛克') {
          for (const option of ['自由', '纯色', '模糊', '马赛克']) {
            props.querySelector(`button[aria-label="${option}"]`).click();
            await Promise.resolve();
            checkRow();
          }
        }
        if (name === '标注气泡' && width === 760) {
          const fill = props.querySelector('input[aria-label="填充"]');
          const before = fill.value;
          props.querySelector('[aria-label="预设颜色 #3b82f6"]').click();
          await Promise.resolve();
          check(props.querySelector('input[aria-label="自定义颜色"]').value === '#3b82f6' && fill.value === before, 'palette changed the wrong property');
        }
        const more = props.querySelector('.ann-more-trigger');
        more.click();
        await Promise.resolve();
        const panel = props.querySelector('.ann-more-panel');
        const bounds = panel.getBoundingClientRect();
        check(bounds.height > 36 && bounds.left >= 0 && bounds.right <= width && bounds.bottom <= main.clientHeight, `panel outside window for ${label}: ${JSON.stringify(bounds)}`);
        check(panel.scrollWidth <= panel.clientWidth + 1, `panel overflowed for ${label}: ${panel.scrollWidth} > ${panel.clientWidth}`);
        check(panel.querySelector('.ann-prop-footer'), `missing reset and remember options for ${label}`);
        checkLayout(label + ' with more settings');
        if (name === '文字' && width === 760) {
          const outline = panel.querySelector('input[aria-label="描边宽"]');
          outline.focus();
          setControlValue(outline, '3');
          await tick();
          imageFrame.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
          await tick();
          more.click();
          await tick();
          check(props.querySelector('input[aria-label="描边宽"]').value === '3', 'outside dismissal lost a numeric edit');
          more.click();
        } else if (name === '文字') {
          const outline = panel.querySelector('input[aria-label="描边宽"]');
          check(outline, 'more settings missing text outline');
          outline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        } else if (name === '画笔') {
          const click = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
          imageFrame.dispatchEvent(click);
          check(click.defaultPrevented, 'outside press also reached the drawing surface');
        } else {
          more.click();
        }
        await Promise.resolve();
        check(!props.querySelector('.ann-more-panel') && button.getAttribute('aria-pressed') === 'true', `dismissal changed the tool for ${label}`);
        checkLayout(label + ' after closing settings');
      }
    }
    const pinBar = document.querySelector('.pin-toolbar-editing').getBoundingClientRect();
    const pinSurf = document.querySelector('.pin-surface').getBoundingClientRect();
    const pinImg = document.querySelector('.pin-image-frame').getBoundingClientRect();
    check(pinBar.height > 40, 'pin annotation toolbar did not render');
    check(pinBar.bottom <= pinSurf.top + 0.5, `pin toolbar overlapped surface: bar.bottom=${pinBar.bottom} surface.top=${pinSurf.top}`);
    check(pinBar.bottom <= pinImg.top + 0.5, `pin toolbar overlapped image: bar.bottom=${pinBar.bottom} img.top=${pinImg.top}`);

    // Dragging grip, toolbar blank space, and surface backdrop while a drawing tool is active must all drag the window.
    const beforeDrags = pinDragCalls;
    document.querySelector('.pin-edit-grip').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await tick();
    check(pinDragCalls === beforeDrags + 1, 'dragging .pin-edit-grip did not invoke pin_start_drag');

    document.querySelector('.pin-toolbar-editing').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await tick();
    check(pinDragCalls === beforeDrags + 2, 'dragging blank space on .pin-toolbar-editing did not invoke pin_start_drag');

    simulateMoveOnDrag = true;
    document.querySelector('.pin-surface').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await tick();
    check(pinDragCalls === beforeDrags + 3, 'dragging .pin-surface backdrop did not invoke pin_start_drag');

    // Exiting annotation mode after dragging must keep the new (x, y) while restoring original image dimensions.
    Array.from(document.querySelectorAll('.pin-editing-actions button')).find(b => b.textContent === '取消').click();
    await tick();
    check(pinGeom.x === 340 && pinGeom.y === 260, `exiting annotation snapped back to old coords: ${JSON.stringify(pinGeom)}`);
    check(pinGeom.width === 420 && pinGeom.height === 220, `exiting annotation did not restore pin size: ${JSON.stringify(pinGeom)}`);

    barRoot.unmount();
    pinRoot.unmount();
  } finally {
    barMount.remove();
    document.querySelector('main').style.cssText = prevMainStyle;
    style.remove();
  }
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
                ? `import '../styles.css'; export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {AnnotationEditor} from './AnnotationEditor'; export {default as ScreenshotOverlay} from '../ScreenshotOverlay'; export {default as PinText} from './PinText'; export {default as PinWindow} from '../PinWindow'; export {default as PinToolbar} from '../PinToolbar';`
                : null,
          },
        ],
        build: { write: false, lib: { entry, name: 'EditorTest', formats: ['iife'] } },
      });
      const outputs = [result].flat()[0].output;
      const chunk = outputs.find(item => item.type === 'chunk');
      const cssText = outputs
        .filter(item => item.type === 'asset' && item.fileName.endsWith('.css'))
        .map(item => String(item.source))
        .join('\n');
      await writeFile(join(dir, 'bundle.js'), chunk.code);
      await writeFile(join(dir, 'styles.js'), `window.__TEST_CSS__ = ${JSON.stringify(cssText)};`);
      const page = join(dir, 'test.html');
      await writeFile(
        page,
        `<!doctype html><meta charset="utf-8"><main style="position:absolute;inset:0;width:400px;height:300px"></main><div class="ss-toolbar"></div>
      <script src="styles.js"></script><script src="bundle.js"></script><script>(${exercise})(EditorTest).then(()=>(${exerciseTranslation})(EditorTest)).then(()=>(${exerciseQrOcr})(EditorTest)).then(()=>(${exerciseOutsidePlacement})(EditorTest,window.__TEST_CSS__)).then(()=>document.body.textContent='PASSED', e=>document.body.textContent=e.stack)</script>`,
      );
      const { stdout } = await promisify(execFile)(
        browser,
        [
          '--headless',
          '--disable-gpu',
          '--no-first-run',
          '--window-size=1280,800',
          `--user-data-dir=${join(dir, 'profile')}`,
          '--virtual-time-budget=20000',
          '--dump-dom',
          pathToFileURL(page).href,
        ],
        { timeout: 30000 },
      );
      assert.match(stdout, /<body>PASSED<\/body>/, stdout.match(/<body>[\s\S]*<\/body>/)?.[0] ?? stdout.slice(-600));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
