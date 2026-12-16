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

async function exercise({ createElement, createRoot, useState, DevToolsView, TranslatePopup }) {
  const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
  const calls = [];
  const config = { theme: 'hardware', ui_font: 'Microsoft YaHei UI', web_searches: [], ai_providers: [],
    translate_providers: ['google', 'baidu'], ai_trigger: 'auto', translate_target: 'auto', baidu_appid: 'id', baidu_key: 'secret', deepl_key: '', youdao_key: '', youdao_secret: '' };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'get_config') return config;
      if (cmd === 'translate') return { text: `result ${args.provider}`, dict: [], phonetic: null, detected: null };
      if (cmd === 'plugin:event|listen') return 1;
      return [];
    },
  };
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const get = selector => document.querySelector(selector);
  const key = (el, value, options = {}) => {
    const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const type = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  let mode = '';
  function Tools() {
    const [tool, setTool] = useState('gen');
    return createElement(DevToolsView, { tool, setTool, seedText: '', seedSeq: 0, showSeq: 0,
      keyRef: { current: null }, notify() {}, enterMode: value => { mode = value; } });
  }
  const root = createRoot(get('#root'));
  root.render(createElement(Tools));
  await wait();
  let select = get('select[aria-label="UUID 格式"]');
  const button = get('.gen-opts button');
  for (const el of [select, button, get('input[type="checkbox"]')]) {
    el.focus();
    check(!key(el, 'Tab') && !key(el, 'Tab', { shiftKey: true }), 'tool control must allow Tab in both directions');
    check(!key(el, 'Enter') && !key(el, ' '), 'tool control must allow activation keys');
  }
  select.focus();
  check(!key(select, 'Escape') && !mode, 'Escape must reach tool select');
  check(key(select, 'Tab', { ctrlKey: true }), 'Ctrl+Tab must switch tools');
  await wait();
  check(get('textarea.dev-area'), 'Ctrl+Tab switched from generator to JSON');
  check(key(get('textarea'), 'Tab', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+Tab must switch tools backward');
  await wait();
  check(get('select[aria-label="UUID 格式"]'), 'reverse tool cycle');
  root.render(createElement(TranslatePopup));
  await wait(250);
  select = get('select[aria-label="目标语言"]');
  const source = get('.trp-input-card textarea');
  check(select && source, 'translation controls');
  for (const el of [select, source, get('.trp-source-btn')]) {
    el.focus();
    check(!key(el, 'Tab') && !key(el, 'Tab', { shiftKey: true }), 'translation control must allow Tab in both directions');
    check(!key(el, 'Enter') && !key(el, ' '), 'translation control must allow activation keys');
  }
  select.focus();
  check(!key(select, 'Escape') && !calls.some(c => c.cmd === 'hide_window'), 'Escape must reach translation select');
  check(!key(select, 'ArrowDown'), 'select must receive arrows');
  check(key(select, 'Tab', { ctrlKey: true }), 'Ctrl+Tab cycles language');
  await wait();
  check(select.value === 'zh', 'forward language cycle');
  check(key(select, 'Tab', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+Tab cycles language backward');
  await wait();
  check(select.value === 'auto', 'reverse language cycle');
  type(source, 'hello');
  await wait(700);
  check(get('.trp-result-text')?.textContent.includes('result'), 'translation result loaded');
  select.focus();
  select.value = 'en';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await wait();
  check(document.activeElement === select, 'changing language preserves focus');
  const picker = get('.trp-source-btn');
  picker.focus();
  check(!key(picker, 'Enter') && !key(picker, 'ArrowDown'), 'focused button keys must not invoke result shortcuts');
  check(!key(source, 'Enter'), 'textarea Enter must allow a newline');
  check(!key(source, 'Tab', { ctrlKey: true, isComposing: true }), 'composition must not trigger shortcuts');
  const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  prevented.preventDefault();
  source.dispatchEvent(prevented);
  check(!calls.some(c => c.cmd === 'hide_window'), 'handled Escape must not hide popup');
  picker.click();
  await wait();
  check(get('.trp-picker-panel'), 'provider picker opened');
  const pickerIcons = Array.from(document.querySelectorAll('.trp-picker-panel svg.provider-icon')).map(el => el.dataset.provider);
  for (const id of ['google', 'bing', 'volcengine', 'baidu', 'youdao', 'deepl', 'deeplx', 'ai']) {
    check(pickerIcons.includes(id), `missing vendor SVG logo for ${id}`);
  }
  check(key(picker, 'Escape'), 'Escape closes picker');
  await wait();
  check(!get('.trp-picker-panel') && !calls.some(c => c.cmd === 'hide_window'), 'picker closes before popup');
  check(key(source, 'Escape'), 'Escape closes popup');
  await wait();
  check(calls.some(c => c.cmd === 'hide_window'), 'popup hidden');
  root.unmount();
  document.body.textContent = 'PASS';
}

test('tool and translation keyboard navigation respects focused controls', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-tool-navigation-'));
  try {
    const entry = fileURLToPath(new URL('./tool-navigation-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'tool-navigation-test', resolveId: id => id.endsWith('tool-navigation-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement, useState} from 'react'; export {createRoot} from 'react-dom/client'; export {default as DevToolsView} from './DevToolsView'; export {default as TranslatePopup} from './TranslatePopup';` : null }],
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
