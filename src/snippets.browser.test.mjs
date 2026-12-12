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

async function exercise({ createElement, createRoot, Launcher }) {
  const wait = (ms = 70) => new Promise(resolve => setTimeout(resolve, ms));
  const calls = [];
  const errors = [];
  let finishSave;
  const snippet = { id: 17, name: 'Old snippet', keyword: ';old', content: 'old body', updated_at: 0 };
  const config = { theme: 'hardware', show_home_dropdown: true, web_searches: [], pinned_ids: [],
    ai_providers: [], translate_providers: ['google'], bookmarks_enabled: false, use_everything: false,
    ui_font: 'Microsoft YaHei UI', snippet_expand_enabled: false };
  window.onerror = message => errors.push(message);
  window.onunhandledrejection = event => errors.push(String(event.reason));
  window.confirm = () => true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'get_config': return config;
        case 'snippet_list':
          if (args.query === 'failure') throw Error('list failed');
          if (args.query === 'empty') return [];
          if (args.query === 'slow') return new Promise(resolve => setTimeout(() => resolve([snippet]), 400));
          return [snippet];
        case 'snippet_expand': return args.template;
        case 'snippet_save': return new Promise(resolve => { finishSave = resolve; });
        case 'plugin:event|listen': return 1;
        default: return [];
      }
    },
  };
  const check = (ok, message) => { if (!ok || errors.length) throw Error([message, ...errors, document.body.innerText.slice(0, 500)].join(' / ')); };
  const get = selector => document.querySelector(selector);
  const count = cmd => calls.filter(call => call.cmd === cmd).length;
  const input = () => get('header input');
  const type = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const key = (el, key, ctrlKey = false, repeat = false, shiftKey = false, altKey = false) =>
    el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, repeat, shiftKey, altKey, bubbles: true, cancelable: true }));
  const root = createRoot(get('#root'));
  root.render(createElement(Launcher));
  await wait(250);
  key(window, '4', true);
  await wait(600);
  check(document.body.innerText.includes('Old snippet'), 'initial results');
  type(input(), 'slow');
  await wait(15);
  check(!document.body.innerText.includes('Old snippet'), 'old result visible during debounce');
  key(input(), 'Enter');
  key(input(), 'Enter', false, false, true);
  key(input(), 'c', true);
  key(input(), 'd', true);
  key(input(), '1', false, false, false, true);
  await wait(80);
  check(!count('snippet_paste') && !count('copy_text') && !count('snippet_delete'), 'stale keyboard actions');
  type(input(), 'failure');
  await wait(150);
  check(document.body.innerText.includes('加载失败') && !document.body.innerText.includes('Old snippet'), 'failed search');
  await wait(400);
  check(!document.body.innerText.includes('Old snippet'), 'late response replaced failed search');
  type(input(), 'empty');
  await wait(150);
  check(document.body.innerText.includes('没有匹配的文本片段'), 'empty search');
  key(input(), 'n', true);
  await wait();
  let name = get('input[placeholder^="片段名称"]');
  check(name, 'new editor');
  type(name, 'draft name');
  type(get('textarea'), 'draft body');
  await wait();
  key(window, '6', true);
  await wait(180);
  key(window, '4', true);
  await wait(180);
  name = get('input[placeholder^="片段名称"]');
  check(name?.value === 'draft name' && get('textarea')?.value === 'draft body', 'draft survived mode switch');
  key(name, 'Enter', true);
  key(name, 'Enter', true, true);
  const save = [...document.querySelectorAll('button')].find(button => button.innerText.includes('保存片段'));
  check(save, 'save action');
  save.click();
  await wait();
  check(count('snippet_save') === 1 && save.disabled, 'duplicate save');
  key(window, '6', true);
  await wait(120);
  key(window, '4', true);
  await wait(180);
  name = get('input[placeholder^="片段名称"]');
  check(name?.value === 'draft name', 'pending save retains draft on return');
  type(input(), 'failure');
  await wait(150);
  key(name, 'Enter', true);
  check(count('snippet_save') === 1, 'pending save remains guarded after remount');
  finishSave();
  await wait(150);
  check(!get('input[placeholder^="片段名称"]'), 'successful save closes remounted editor');
  check(document.body.innerText.includes('加载失败') && !document.body.innerText.includes('Old snippet'), 'save refresh uses current query');
  key(input(), 'n', true);
  await wait();
  name = get('input[placeholder^="片段名称"]');
  type(name, 'discard me');
  key(name, 'Escape');
  await wait();
  key(window, '6', true);
  await wait(120);
  key(window, '4', true);
  await wait(180);
  check(!get('input[placeholder^="片段名称"]'), 'explicit cancellation');
  root.unmount();
  document.body.textContent = 'PASS';
}

test('snippets avoid stale actions, protect saves, and preserve drafts across modes', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-snippets-'));
  try {
    const entry = fileURLToPath(new URL('./snippets-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'snippets-test', resolveId: id => id.endsWith('snippets-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Launcher} from './Launcher';` : null }],
      build: { write: false, lib: { entry, name: 'App', formats: ['iife'] } },
    });
    await writeFile(join(dir, 'bundle.js'), [result].flat()[0].output.find(item => item.type === 'chunk').code);
    const page = join(dir, 'test.html');
    await writeFile(page, `<meta charset=utf-8><body><main id="root"></main><script src="bundle.js"></script><script>(${exercise})(App).catch(e => document.body.textContent = e.stack)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    assert.ok(stdout.includes('<body>PASS</body>'), stdout.slice(stdout.indexOf('<body>'), stdout.indexOf('<body>') + 1000));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
