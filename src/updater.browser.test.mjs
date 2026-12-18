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

async function exercise({ createElement, createRoot, Launcher, Settings }) {
  const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
  const errors = [];
  window.addEventListener('error', event => errors.push(event.error?.stack || event.message));
  window.onunhandledrejection = event => errors.push(String(event.reason));

  const config = {
    theme: 'hardware',
    ui_font: '',
    proxy: '',
    show_home_dropdown: true,
    auto_check_updates: true,
    skipped_update_version: '',
    clipboard_max: 500,
    clipboard_enabled: true,
    clipboard_retention_days: 30,
    hotkey: 'DoubleCtrl',
    clipboard_hotkey: '',
    translate_hotkey: '',
    screenshot_hotkey: '',
    screenshot_ocr_hotkey: '',
    screenshot_translate_hotkey: '',
    screenshot_gif_hotkey: '',
    screenshot_scroll_hotkey: '',
    color_picker_hotkey: '',
    pin_hotkey: '',
    web_searches: [],
    ai_providers: [],
    translate_providers: [],
    file_dirs: [],
    pinned_ids: [],
    app_aliases: {},
    bookmarks_enabled: false,
    use_everything: false,
  };

  let updateState = {
    current_version: '0.1.1',
    install_kind: 'portable',
    phase: 'available',
    update: {
      version: '0.2.0',
      tag: 'v0.2.0',
      release_url: 'https://github.com/yangxiaopeipei/ctrl-ctrl/releases/tag/v0.2.0',
      published_at: '2026-12-20T08:00:00Z',
      notes: '- 新增应用内升级与 SHA-256 校验\n- 便携版原地替换重启',
      asset_name: 'CtrlCtrl_0.2.0_x64-portable.zip',
      asset_url: 'https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/v0.2.0/CtrlCtrl_0.2.0_x64-portable.zip',
      asset_size: 8_388_608,
      checksums_url: 'https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/v0.2.0/SHA256SUMS.txt',
    },
    downloaded: 0,
    total: null,
    last_checked_ms: Date.now(),
    error: null,
  };

  const calls = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'get_config': return { ...config };
        case 'update_config': return Object.assign(config, args.patch);
        case 'search_apps': return [{ id: 'demo', name: 'Demo App', path: 'C:/Demo.exe', icon: null }];
        case 'everything_status': return { running: false, installed: false, exe_path: null };
        case 'file_index_status': return { generation: 1, scanned: 4, building: false, error: null };
        case 'updater_get_state': return { ...updateState };
        case 'updater_check': return { ...updateState };
        case 'updater_download_and_install': return null;
        case 'updater_skip_version':
          config.skipped_update_version = args.version;
          return { ...config };
        case 'take_settings_tab': return 'about';
        case 'plugin:event|listen': return 1;
        default: return [];
      }
    },
  };

  const check = (ok, text) => {
    if (!ok || errors.length) {
      throw Error([text, ...errors, document.body.innerText.slice(0, 300)].join(' / '));
    }
  };
  const key = (el, k, ctrlKey = false) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, ctrlKey, bubbles: true, cancelable: true }));
  };

  const root = createRoot(document.querySelector('#root'));
  root.render(createElement(Launcher));
  await wait(250);

  const firstRow = document.querySelector('.row-item');
  check(firstRow && firstRow.textContent.includes('更新到 Ctrl Ctrl v0.2.0'), 'update row should be first item in home list');
  check(firstRow.textContent.includes('新增应用内升级'), 'update row should show summary');
  check(firstRow.textContent.includes('新版本'), 'update row should show badge');
  check(document.querySelector('.icon-btn-dot'), 'settings gear icon should show update dot');
  check(!document.querySelector('.update-bar'), 'no separate update banner bar should exist');

  const input = document.querySelector('header input');
  // Ctrl+Enter opens details in About tab
  key(input, 'Enter', true);
  await wait();
  check(calls.some(c => c.cmd === 'open_settings' && c.args?.tab === 'about'), 'Ctrl+Enter should open about tab');

  // Click / Enter triggers download & install
  firstRow.click();
  await wait();
  check(calls.some(c => c.cmd === 'updater_download_and_install'), 'clicking update row should start update');

  const more = document.querySelector('.dock-btn[aria-expanded="false"]');
  check(more && more.title.includes('Ctrl+K') && !more.querySelector('kbd'), 'menu hint only on hover');
  more.click();
  await wait();
  check(more.getAttribute('aria-expanded') === 'true' && document.querySelector('.act-panel'), 'click opens actions');
  key(input, 'Escape');
  await wait();
  check(!document.querySelector('.act-panel'), 'escape dismisses actions');
  // Ctrl+K -> ignore this version removes the row
  key(input, 'k', true);
  await wait();
  const skipBtn = [...document.querySelectorAll('.act-row')].find(el => el.textContent.includes('忽略 v0.2.0'));
  check(skipBtn, 'Ctrl+K action panel should include skip version action');
  skipBtn.click();
  await wait(150);
  check(config.skipped_update_version === '0.2.0', 'skip action should save skipped version');
  check(!document.querySelector('.row-item')?.textContent.includes('更新到 Ctrl Ctrl'), 'update row should disappear after skipping');

  // Reset skipped version and test Settings About tab
  config.skipped_update_version = '';
  window.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } };
  root.render(createElement(Settings));
  await wait(250);

  check(document.querySelector('.s-nav-dot'), 'about nav tab should display update indicator dot');
  check(document.body.innerText.includes('便携版'), 'about header should display install kind');
  check(document.body.innerText.includes('发现新版本 v0.2.0'), 'about tab should display available version');
  check(document.body.innerText.includes('便携版原地替换重启'), 'about tab should display release notes');

  const autoSwitch = [...document.querySelectorAll('.s-row')]
    .find(r => r.textContent.includes('启动时自动检查更新'))
    ?.querySelector('button[role="switch"]');
  check(autoSwitch && autoSwitch.getAttribute('aria-checked') === 'true', 'auto check switch should default on');
  autoSwitch.click();
  await wait(150);
  check(config.auto_check_updates === false, 'toggling auto check should save config');

  const recheckBtn = [...document.querySelectorAll('button')].find(b => b.textContent === '重新检查');
  recheckBtn.click();
  await wait(120);
  check(calls.some(c => c.cmd === 'updater_check'), 'recheck button should invoke updater_check');

  root.unmount();
  document.body.textContent = 'PASS';
}

test('updater row in launcher and upgrade controls in settings', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-updater-'));
  try {
    const entry = fileURLToPath(new URL('./updater-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{
        name: 'updater-test',
        resolveId: id => id.endsWith('updater-test-entry.js') ? entry : null,
        load: id => id === entry
          ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Launcher} from './Launcher'; export {default as Settings} from './Settings';`
          : null,
      }],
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
