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

const browser = [process.env.CHROME_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));

function play({ createElement, createRoot, GifPreview }) {
  const seen = new Set();
  let cache;
  let exported;
  const set = Map.prototype.set;
  Map.prototype.set = function (key, value) {
    if (value instanceof ImageData) cache = this;
    return set.call(this, key, value);
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (name, args) => {
      if (name === 'gif_preview_get_meta') return {
        id: 1, width: 640, height: 360, preview_width: 640, preview_height: 360,
        frame_count: 100, delays_cs: Array(100).fill(2), total_ms: 2000, fps: 50,
      };
      if (name === 'gif_preview_get_frame') {
        seen.add(args.index);
        return new ArrayBuffer(640 * 360 * 4);
      }
      if (name === 'gif_preview_export') exported = args;
      if (name === 'get_config') return { gif_loop_count: 3, gif_output_width: 320 };
    },
  };
  const root = createRoot(document.querySelector('main'));
  root.render(createElement(GifPreview));
  const timer = setInterval(() => {
    if (seen.size < 100 || !cache) return;
    clearInterval(timer);
    const bytes = [...cache.values()].reduce((n, frame) => n + frame.data.byteLength, 0);
    document.querySelector('.gp-foot-btns .primary').click();
    root.unmount();
    document.body.textContent = JSON.stringify({ bytes, exported });
  }, 50);
}

function failures({ createElement, createRoot, GifPreview }) {
  let callbackId = 0, mode = 'pending', resolveOld, metaId = 1;
  const callbacks = new Map(), listeners = new Map(), calls = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: cb => { callbacks.set(++callbackId, cb); return callbackId; },
    invoke: async (name, args = {}) => {
      if (name === 'plugin:event|listen') { listeners.set(args.event, callbacks.get(args.handler)); return callbackId; }
      if (name === 'get_config') return { gif_loop_count: 0, gif_output_width: 0 };
      if (name === 'gif_preview_get_meta') return { id: metaId, width: 2, height: 2, preview_width: 2, preview_height: 2, frame_count: mode === 'meta' ? 0 : 2, delays_cs: [100, 100], total_ms: 2000, fps: 1 };
      if (name === 'gif_preview_get_frame') {
        if (mode === 'pending' && args.index === 0) return new Promise(resolve => { resolveOld = resolve; });
        if (mode === 'reject' && args.index === 1) throw new Error('frame failed');
        if (mode === 'invalid' && args.index === 1) return new ArrayBuffer(1);
        return new ArrayBuffer(16);
      }
      if (name === 'gif_preview_export') calls.push(args.options.action);
      if (name === 'gif_preview_close') calls.push(args.id);
    },
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ready = () => listeners.get('gif-preview-ready')({ payload: null });
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.includes(text));
  const key = (el, value, extra = {}) => { const e = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }); el.dispatchEvent(e); return e.defaultPrevented; };
  const snapshot = () => ({ canvas: !!document.querySelector('canvas'), counter: document.querySelector('.gp-frame-num')?.textContent ?? null, error: document.querySelector('.gp-state-card')?.textContent ?? null });
  (async () => {
    createRoot(document.querySelector('main')).render(createElement(GifPreview));
    await wait(80);
    const loading = snapshot();
    mode = 'reject'; metaId = 2; ready(); await wait(100);
    const save = button('另存为');
    const buttonEnter = key(save, 'Enter'), buttonSpace = key(save, ' ');
    save.click(); await wait(20); key(document.body, 'Enter'); await wait(20); key(save, 's', { ctrlKey: true }); await wait(20);
    key(document.body, 'ArrowRight'); await wait(80);
    const failed = snapshot();
    resolveOld(new ArrayBuffer(16)); await wait(50);
    const stale = snapshot();
    mode = 'invalid'; button('重新加载').click(); await wait(100); key(document.body, 'ArrowRight'); await wait(80);
    const invalid = snapshot();
    mode = 'meta'; button('重新加载').click(); await wait(80);
    const badMeta = snapshot();
    button('关闭窗口').click(); await wait(20);
    badMeta.closedId = calls.pop();
    mode = 'ok'; button('重新加载').click(); await wait(100);
    const retried = snapshot();
    document.body.textContent = JSON.stringify({ loading, buttonEnter, buttonSpace, calls, failed, stale, invalid, badMeta, retried });
  })().catch(e => { document.body.textContent = 'ERROR ' + e.stack; });
}

function replacement({ createElement, createRoot, GifPreview }) {
  let callbackId = 0, id = 1, resolveExport;
  const callbacks = new Map(), listeners = new Map(), calls = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: cb => { callbacks.set(++callbackId, cb); return callbackId; },
    invoke: async (name, args = {}) => {
      if (name === 'plugin:event|listen') { listeners.set(args.event, callbacks.get(args.handler)); return callbackId; }
      if (name === 'get_config') return { gif_loop_count: 0, gif_output_width: 0 };
      if (name === 'gif_preview_get_meta') return { id, width: 2, height: 2, preview_width: 2, preview_height: 2, frame_count: 1, delays_cs: [100], total_ms: 1000, fps: 1 };
      if (name === 'gif_preview_get_frame') { calls.push([name, args.id]); return new ArrayBuffer(16); }
      if (name === 'gif_preview_export') { calls.push([name, args.id]); return new Promise(resolve => { resolveExport = resolve; }); }
      if (name === 'gif_preview_close' || name === 'gif_preview_rerecord') calls.push([name, args.id]);
    },
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  (async () => {
    createRoot(document.querySelector('main')).render(createElement(GifPreview));
    await wait(100);
    document.querySelector('.gp-foot-btns .primary').click(); await wait(30);
    id = 2; listeners.get('gif-preview-ready')({ payload: null }); await wait(100);
    listeners.get('gif-encode-progress')({ payload: { id: 1, done: 1, total: 1 } });
    resolveExport({ path: 'old.gif', size_bytes: 99, clipboard_error: null }); await wait(100);
    const text = document.querySelector('main').textContent;
    listeners.get('gif-preview-close-requested')({ payload: null }); await wait(30);
    document.body.textContent = JSON.stringify({ calls, stale: text.includes('old.gif'), progress: text.includes('编码完成') });
  })().catch(e => { document.body.textContent = 'ERROR ' + e.stack; });
}

test('GIF playback bounds the pixel cache and submits the selected export options', { skip: !browser }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pipe-gif-'));
  try {
    const entry = fileURLToPath(new URL('./gif-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'gif-test', resolveId: id => id.endsWith('gif-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as GifPreview} from '../GifPreview';` : null }],
      build: { write: false, lib: { entry, name: 'Preview', formats: ['iife'] } },
    });
    await writeFile(join(dir, 'bundle.js'), [result].flat()[0].output.find(item => item.type === 'chunk').code);
    const page = join(dir, 'test.html');
    await writeFile(page, `<main></main><script src="bundle.js"></script><script>(${play})(Preview)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    const { bytes, exported } = JSON.parse(stdout.match(/<body>([^<]+)<\/body>/)?.[1] ?? '{}');
    assert.deepEqual(exported, { id: 1, options: {
      startFrame: 0, endFrame: 99, maxDim: 320, speedMul: 1, quality: 'medium', loopCount: 3, action: 'save',
    } });
    assert.ok(bytes > 0 && bytes <= 32 * 1024 * 1024, stdout.slice(0, 500));
    t.diagnostic(`100 frames at 640x360, ${bytes} cached RGBA bytes`);
    await writeFile(page, `<meta charset="utf-8"><main></main><script src="bundle.js"></script><script>(${failures})(Preview)</script>`);
    const regression = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    const raw = regression.stdout.match(/<body>(.*?)<\/body>/s)?.[1];
    assert.ok(raw && !raw.startsWith('ERROR'), regression.stdout);
    const data = JSON.parse(raw.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.equal(data.loading.counter, '加载中…');
    assert.equal(data.buttonEnter, false);
    assert.equal(data.buttonSpace, false);
    assert.deepEqual(data.calls, ['save_as', 'save', 'save']);
    assert.match(data.failed.error, /加载 GIF 帧失败/);
    assert.equal(data.failed.canvas, false);
    assert.equal(data.failed.counter, null);
    assert.deepEqual(data.stale, data.failed);
    assert.match(data.invalid.error, /加载 GIF 帧失败/);
    assert.match(data.badMeta.error, /数据无效/);
    assert.equal(data.badMeta.closedId, 2);
    assert.equal(data.retried.counter, '1 / 2');
    await writeFile(page, `<meta charset="utf-8"><main></main><script src="bundle.js"></script><script>(${replacement})(Preview)</script>`);
    const replaced = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    const replacedRaw = replaced.stdout.match(/<body>(.*?)<\/body>/s)?.[1];
    assert.ok(replacedRaw && !replacedRaw.startsWith('ERROR'), replaced.stdout);
    const result2 = JSON.parse(replacedRaw.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.ok(result2.calls.some(call => call[0] === 'gif_preview_get_frame' && call[1] === 1));
    assert.ok(result2.calls.some(call => call[0] === 'gif_preview_get_frame' && call[1] === 2));
    assert.ok(result2.calls.some(call => call[0] === 'gif_preview_export' && call[1] === 1));
    assert.ok(result2.calls.some(call => call[0] === 'gif_preview_close' && call[1] === 2));
    assert.equal(result2.stale, false);
    assert.equal(result2.progress, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
