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

async function waitForPreview(previousUrl) {
  for (let i = 0; i < 200; i++) {
    const url = document.querySelector('.sp-img-wrap img')?.src;
    if (url && url !== previousUrl && document.querySelector('.sp-meta-pill')) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Scroll preview did not finish decoding the image');
}

function exercise({ createElement, createRoot, ScrollPreview }) {
  let id = 1, callbackId = 0, finishOld;
  const callbacks = new Map(), listeners = new Map(), calls = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: cb => { callbacks.set(++callbackId, cb); return callbackId; },
    invoke: async (name, args = {}) => {
      if (name === 'plugin:event|listen') { listeners.set(args.event, callbacks.get(args.handler)); return callbackId; }
      if (name === 'scroll_preview_get_meta') return { id, width: 100, height: 1000, stitched_frames: 2 };
      if (name === 'scroll_preview_get_png') return Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), c => c.charCodeAt(0)).buffer;
      if (name === 'scroll_preview_export') {
        calls.push(args);
        if (args.action === 'pin') return new Promise(resolve => { finishOld = resolve; });
        return { path: 'saved.png', width: 100, height: args.bottomPx - args.topPx, clipboard_error: null };
      }
      if (name === 'scroll_preview_ocr') return new Promise(() => {});
      if (name === 'get_config') return {};
    },
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.includes(text));
  const setNumber = (label, value) => {
    const input = [...document.querySelectorAll('label')].find(el => el.textContent.includes(label)).querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  (async () => {
    createRoot(document.querySelector('main')).render(createElement(ScrollPreview));
    await waitForPreview();
    setNumber('顶裁', '10.8'); setNumber('底裁', '20.7');
    await wait(50);
    button('分段保存').click();
    await wait(100);
    const segment = calls[0];
    button('贴图').click();
    await wait(50);
    const previousUrl = document.querySelector('.sp-img-wrap img').src;
    id = 2;
    listeners.get('scroll-preview-ready')({ payload: null });
    await waitForPreview(previousUrl);
    button('本机 Windows OCR').click();
    await wait(20);
    finishOld({ width: 100, height: 970 });
    await wait(50);
    document.body.textContent = JSON.stringify({ segment, pin: calls[1], meta: document.querySelector('.sp-meta-pill')?.textContent, busy: document.querySelector('.sp-foot-right .primary').disabled });
  })().catch(e => { document.body.textContent = 'ERROR ' + e.stack; });
}

function failures({ createElement, createRoot, ScrollPreview }) {
  let id = 1, callbackId = 0, mode = 'ok', resolveOld;
  const callbacks = new Map(), listeners = new Map(), calls = [], revoked = [];
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
  const png = () => Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), c => c.charCodeAt(0)).buffer;
  window.__TAURI_INTERNALS__ = {
    transformCallback: cb => { callbacks.set(++callbackId, cb); return callbackId; },
    invoke: async (name, args = {}) => {
      if (name === 'plugin:event|listen') { listeners.set(args.event, callbacks.get(args.handler)); return callbackId; }
      if (name === 'get_config') return {};
      if (name === 'scroll_preview_get_meta' && mode === 'meta') throw new Error('metadata failed');
      if (name === 'preview_session_id') return id;
      if (name === 'scroll_preview_close') calls.push(args.id);
      if (name === 'scroll_preview_get_meta') return { id, width: id * 100, height: 1000, stitched_frames: 2 };
      if (name === 'scroll_preview_get_png') {
        if (mode === 'pending') return new Promise(resolve => { resolveOld = resolve; });
        if (mode === 'reject') throw new Error('PNG failed');
        return mode === 'invalid' ? new ArrayBuffer(1) : png();
      }
      if (name === 'scroll_preview_export') calls.push(args.action);
    },
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ready = () => listeners.get('scroll-preview-ready')({ payload: null });
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.includes(text));
  const key = (el, value, extra = {}) => { const e = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }); el.dispatchEvent(e); return e.defaultPrevented; };
  const snapshot = () => ({ meta: document.querySelector('.sp-meta-pill')?.textContent ?? null, img: !!document.querySelector('.sp-img-wrap'), error: document.querySelector('.sp-state-card')?.textContent ?? null, loading: !!document.querySelector('.sp-loading') });
  (async () => {
    createRoot(document.querySelector('main')).render(createElement(ScrollPreview));
    await waitForPreview();
    const initial = snapshot();
    const save = button('另存为');
    const buttonEnter = key(save, 'Enter'), buttonSpace = key(save, ' ');
    save.click(); await wait(20);
    key(document.body, 'Enter'); await wait(20);
    key(save, 's', { ctrlKey: true }); await wait(20);
    mode = 'pending'; id = 2; ready(); await wait(50);
    const pending = snapshot();
    const revokedOnReplacement = revoked.length;
    mode = 'reject'; id = 3; ready(); await wait(70);
    const failed = snapshot();
    resolveOld(png()); await wait(50);
    const stale = snapshot();
    mode = 'invalid'; button('重新加载').click(); await wait(100);
    const invalid = snapshot();
    mode = 'ok'; button('重新加载').click(); await waitForPreview();
    const retried = snapshot();
    mode = 'meta'; id = 4; ready(); await wait(80);
    button('关闭窗口').click(); await wait(20);
    retried.closedId = calls.pop();
    document.body.textContent = JSON.stringify({ initial, buttonEnter, buttonSpace, calls, pending, revokedOnReplacement, failed, stale, invalid, retried });
  })().catch(e => { document.body.textContent = 'ERROR ' + e.stack; });
}

test('scroll preview exports integer segment bounds and ignores old completion', { skip: !browser }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pipe-scroll-'));
  try {
    const entry = fileURLToPath(new URL('./scroll-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({ configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'scroll-test', resolveId: id => id.endsWith('scroll-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as ScrollPreview} from '../ScrollPreview';` : null }],
      build: { write: false, lib: { entry, name: 'Preview', formats: ['iife'] } } });
    await writeFile(join(dir, 'bundle.js'), [result].flat()[0].output.find(item => item.type === 'chunk').code);
    const page = join(dir, 'test.html');
    await writeFile(page, `<meta charset="utf-8"><main></main><script src="bundle.js"></script><script>${waitForPreview}; (${exercise})(Preview)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    const body = stdout.match(/<body>(.*?)<\/body>/s)?.[1];
    assert.ok(body && !body.startsWith('ERROR'), stdout);
    const resultData = JSON.parse(body.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.equal(resultData.segment.topPx, 10);
    assert.equal(resultData.segment.bottomPx, 980);
    assert.equal(resultData.segment.id, 1);
    assert.equal(resultData.pin.id, 1);
    assert.match(resultData.meta, /100×1000/);
    assert.equal(resultData.busy, true);
    await writeFile(page, `<meta charset="utf-8"><main></main><script src="bundle.js"></script><script>${waitForPreview}; (${failures})(Preview)</script>`);
    const regression = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    const raw = regression.stdout.match(/<body>(.*?)<\/body>/s)?.[1];
    assert.ok(raw && !raw.startsWith('ERROR'), regression.stdout);
    const data = JSON.parse(raw.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.match(data.initial.meta, /100×1000/);
    assert.equal(data.buttonEnter, false);
    assert.equal(data.buttonSpace, false);
    assert.deepEqual(data.calls, ['save_as', 'copy', 'save']);
    assert.equal(data.pending.meta, null);
    assert.equal(data.pending.img, false);
    assert.equal(data.pending.loading, true);
    assert.equal(data.revokedOnReplacement, 1);
    assert.match(data.failed.error, /PNG failed/);
    assert.deepEqual(data.stale, data.failed);
    assert.match(data.invalid.error, /图片加载失败/);
    assert.equal(data.invalid.meta, null);
    assert.match(data.retried.meta, /300×1000/);
    assert.equal(data.retried.closedId, 4);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
