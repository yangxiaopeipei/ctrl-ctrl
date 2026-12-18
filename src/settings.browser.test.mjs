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

async function exercise({ createElement, createRoot, Settings }) {
  const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
  const errors = [];
  window.addEventListener('error', event => errors.push(event.error?.stack || event.message));
  window.onunhandledrejection = event => errors.push(String(event.reason));
  const config = { theme: 'hardware', ui_font: '', proxy: '', clipboard_max: 500, clipboard_enabled: true,
    clipboard_retention_days: 30, hotkey: 'Ctrl+K', clipboard_hotkey: 'Ctrl+V',
    translate_hotkey: '', screenshot_hotkey: '', screenshot_ocr_hotkey: '', screenshot_translate_hotkey: '',
    screenshot_gif_hotkey: '', screenshot_scroll_hotkey: '', color_picker_hotkey: '', pin_hotkey: '',
    web_searches: [], ai_providers: [], translate_providers: [], scan_dirs: [], pinned_ids: [] };
  const patches = [];
  let confirmation = true;
  let message = '';
  let confirmations = 0;
  let failSave = false;
  window.confirm = text => { confirmations++; message = text; return confirmation; };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      switch (cmd) {
        case 'get_config': return { ...config };
        case 'update_config':
          patches.push({ ...args.patch });
          if (failSave && 'clipboard_max' in args.patch) throw Error('save failed');
          return Object.assign(config, args.patch);
        case 'take_settings_tab': return 'clipboard';
        case 'clip_stats': return { total: 220, pinned: 20, image_count: 0, disk_bytes: 0 };
        case 'plugin:event|listen': return 1;
        default: return [];
      }
    },
  };
  const check = (ok, text) => { if (!ok || errors.length) throw Error([text, ...errors, document.body.innerText.slice(0, 300)].join(' / ')); };
  const type = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const key = (el, key, options = {}) => {
    const event = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true, ...options });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const count = () => patches.filter(p => 'clipboard_max' in p).length;
  const root = createRoot(document.querySelector('#root'));
  root.render(createElement(Settings));
  await wait(300);
  const input = document.querySelector('input[aria-label="最多保留条数"]');
  check(input, 'clipboard limit input');
  input.focus();
  type(input, '10');
  await wait(600);
  type(input, '1000');
  await wait(600);
  check(count() === 0 && config.clipboard_max === 500, 'intermediate limit must not clean up history');
  type(input, '50');
  await wait(600);
  input.blur();
  await wait();
  check(count() === 0, 'typing and blur must not save');
  key(input, 'Enter', { repeat: true });
  key(input, 'Enter', { isComposing: true });
  await wait();
  check(confirmations === 0 && count() === 0, 'repeat and IME must not apply');
  confirmation = false;
  key(input, 'Enter');
  await wait();
  check(count() === 0 && input.value === '500' && message.includes('150'), 'cancel reduction and estimate');
  for (const invalid of ['', '1', '10001', '10.5']) {
    type(input, invalid);
    key(input, 'Enter');
    await wait();
    check(count() === 0, `invalid value ${invalid}`);
  }
  key(input, 'Escape');
  await wait();
  check(input.value === '500', 'escape rolls back');
  type(input, '50');
  confirmation = true;
  key(input, 'Enter');
  await wait(200);
  check(count() === 1 && config.clipboard_max === 50, 'confirmed reduction saves once');
  type(input, '600');
  await wait(600);
  check(count() === 1, 'increase remains a draft');
  [...document.querySelectorAll('button')].find(b => b.textContent === '应用').click();
  await wait(200);
  check(count() === 2 && config.clipboard_max === 600, 'explicit increase saves');
  failSave = true;
  type(input, '100');
  key(input, 'Enter');
  await wait(200);
  check(count() === 3 && config.clipboard_max === 600 && input.value === '600', 'failed save rolls back');
  failSave = false;
  [...document.querySelectorAll('button')].find(b => b.textContent.includes('快捷键与指令')).click();
  await wait();
  const hotkey = document.querySelector('.hotkey-input');
  check(hotkey, 'hotkey input');
  for (const name of ['Delete', 'Backspace', 'Tab']) {
    check(key(hotkey, name, { ctrlKey: true }), `Ctrl+${name} prevented`);
    await wait(150);
    check(hotkey.value === `Ctrl+${name}`, `Ctrl+${name} captured`);
  }
  check(!key(hotkey, 'Tab') && !key(hotkey, 'Tab', { shiftKey: true }), 'plain Tab navigation');
  key(hotkey, 'Delete', { repeat: true });
  key(hotkey, 'Backspace', { isComposing: true });
  await wait();
  check(hotkey.value === 'Ctrl+Tab', 'repeat and composition cannot clear the binding');
  key(hotkey, 'Delete');
  await wait();
  check(hotkey.value === '', 'plain Delete clears');
  [...document.querySelectorAll('.s-nav-list button')].find(b => b.textContent.includes('通用与外观')).click();
  await wait();
  const cards = [...document.querySelectorAll('.theme-card')];
  check(cards.length === 6, 'six selectable skins');
  cards.find(card => card.textContent.includes('深海蓝')).click();
  await wait();
  const data = document.documentElement.dataset;
  check(config.theme === 'pro-dark' && data.theme === 'dark' && data.hardware === 'false', 'Pro dark is flat');
  const sync = document.querySelector('.theme-gallery').parentElement.querySelector('[role="switch"]');
  sync.click();
  await wait();
  const systemSkin = matchMedia('(prefers-color-scheme: dark)').matches ? 'pro-dark' : 'light';
  check(config.theme === 'system' && data.skin === systemSkin, 'system follows Pro palette');
  const family = document.querySelector('select[aria-label="跟随系统的主题系列"]');
  family.value = 'system-glass';
  family.dispatchEvent(new Event('change', { bubbles: true }));
  await wait();
  const glassSkin = matchMedia('(prefers-color-scheme: dark)').matches ? 'glass-dark' : 'glass-light';
  check(config.theme === 'system-glass' && data.skin === glassSkin && data.glass === 'true', 'system follows glass palette');
  family.value = 'system-hardware';
  family.dispatchEvent(new Event('change', { bubbles: true }));
  await wait();
  const hardwareSkin = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'hardware';
  check(config.theme === 'system-hardware' && data.skin === hardwareSkin && data.hardware === 'true', 'system follows keycap palette');
  sync.click();
  await wait();
  check(config.theme === hardwareSkin, 'turning off sync keeps the current palette');
  root.unmount();
  document.body.textContent = 'PASS';
}

test('settings clipboard limit and shortcut capture', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-settings-'));
  try {
    const entry = fileURLToPath(new URL('./settings-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'settings-test', resolveId: id => id.endsWith('settings-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Settings} from './Settings';` : null }],
      build: { write: false, lib: { entry, name: 'App', formats: ['iife'] } },
    });
    const bundle = [result].flat()[0].output.find(item => item.type === 'chunk').code;
    const page = join(dir, 'test.html');
    await writeFile(page, `<meta charset=utf-8><body><main id="root"></main><script>${bundle}</script><script>(${exercise})(App).catch(e => document.body.textContent = e.stack)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    assert.ok(stdout.includes('<body>PASS</body>'), stdout.slice(stdout.indexOf('<body>'), stdout.indexOf('<body>') + 1000));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
