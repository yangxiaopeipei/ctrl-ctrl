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

// Exercise real launcher handlers without reading the user's files or touching the system clipboard.
async function exercise({ createElement, createRoot, Launcher, TranslatePopup }) {
  const wait = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
  const calls = [];
  const openedTranslate = [];
  const errors = [];
  const text = '长'.repeat(3000) + 'END';
  let sent;
  window.onerror = message => errors.push(message);
  window.onunhandledrejection = event => errors.push(String(event.reason));
  const file = { name: 'sample.txt', path: 'C:/mock/sample.txt', is_dir: false, icon: null };
  const config = { theme: 'hardware', show_home_dropdown: true, web_searches: [], pinned_ids: [],
    ai_providers: [], translate_providers: ["google"], ai_trigger: "manual", translate_target: "auto",
    bookmarks_enabled: false, use_everything: false, ui_font: 'Microsoft YaHei UI' };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push(cmd);
      switch (cmd) {
        case 'get_config': return config;
        case 'clip_list': return [{ id: 17, kind: 'text', content: text.slice(0, 2048), text_chars: text.length }];
        case 'clip_text': return text;
        case 'translate': sent = args.text; return new Promise(() => {});
        case 'open_translate': openedTranslate.push(args.text); return null;
        case 'update_config': return Object.assign(config, args.patch);
        case 'search_apps': return args.query === 'demo' ? [{ id: 'sample', name: 'Demo', path: null, icon: null }] : [];
        case 'file_index_status': return { generation: 1, scanned: 4, building: false, error: null };
        case 'everything_status': return { running: false, installed: false };
        case 'search_files': return args.query === 'sample' ? [file] : [];
        case 'preview_file': return { ...file, kind: 'text', text: 'demo', children: [] };
        case 'plugin:event|listen': return 1;
        default: return [];
      }
    },
  };
  function check(ok, message) {
    if (!ok || errors.length) throw Error([message, ...errors, document.body.innerText.slice(0, 200)].join(' / '));
  }
  const get = selector => document.querySelector(selector);
  const input = () => get('header input');
  function type(el, value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function key(el, key, ctrlKey = false, repeat = false) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, repeat, bubbles: true, cancelable: true }));
  }
  const count = cmd => calls.filter(name => name === cmd).length;
  const root = createRoot(get('#root'));
  root.render(createElement(Launcher));
  await wait(200);
  check(input() && !input().disabled, 'launcher input');
  const quickCmds = [...document.querySelectorAll('kbd')].map(el => el.textContent?.trim());
  check(quickCmds.includes('tr') && !quickCmds.includes('fy'), `quick strip should use English tr command: ${quickCmds.join(',')}`);
  type(input(), 'tr hello');
  await wait();
  type(input(), 'fy world');
  await wait();
  check(openedTranslate.join(',') === 'hello,world', `tr and fy aliases should both open translate: ${openedTranslate.join(',')}`);
  for (const [q, expected] of [['sstr', '截图翻译'], ['ssfy', '截图翻译']]) {
    type(input(), q);
    await wait();
    check(document.body.innerText.includes(expected), `${q} should match ${expected}`);
  }
  for (const trig of ['unit', 'radix', 'color']) {
    type(input(), trig);
    await wait();
    const triggers = [...document.querySelectorAll('.cmd-trigger')].map(el => el.textContent?.trim());
    check(triggers.includes(trig), `expected English trigger ${trig}, got ${triggers.join(',')}`);
  }
  type(input(), 'demo');
  await wait(150);
  key(input(), 'k', true);
  await wait();
  const alias = [...document.querySelectorAll('.act-row')].find(el => el.innerText.includes('编辑应用别名'));
  check(alias, 'alias action');
  alias.click();
  await wait();
  const field = get('input[aria-label="应用别名"]');
  check(field && document.activeElement === field, 'alias editor focus');
  type(field, 'Demo，应用 demo');
  await wait();
  get('form button[type="submit"]').click();
  await wait();
  check(config.app_aliases?.sample.join(',') === 'demo,应用', 'aliases normalized and deduplicated');
  type(input(), 'f sample');
  await wait(400);
  check(document.body.innerText.includes(file.name), 'file search');
  check(!count('get_fx_rates'), 'unrelated search requested FX');
  key(input(), 'k', true);
  await wait();
  const trash = [...document.querySelectorAll('.act-row')].find(el => el.innerText.includes('移至回收站'));
  check(trash, 'file action');
  trash.focus();
  key(trash, 'Escape');
  await wait();
  check(!get('.act-panel') && input().value === 'sample' && document.activeElement === input(), 'Escape should close just the menu');
  key(input(), 'k', true);
  await wait();
  [...document.querySelectorAll('.act-row')].find(el => el.innerText.includes('移至回收站')).click();
  await wait();
  check(!count('trash_file'), 'first panel activation trashed the file');
  const dialog = get('dialog.confirm-dialog:modal');
  check(dialog, 'confirmation must make the rest of the launcher inert');
  const [cancel, confirm] = dialog.querySelectorAll('button');
  check(document.activeElement === cancel, 'cancel should receive initial focus');
  get('.clear-btn').focus();
  check(document.activeElement === cancel, 'focus escaped to launcher');
  key(cancel, 'Tab');
  check(document.activeElement === confirm, 'Tab should move to confirm');
  confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  check(document.activeElement === cancel, 'Shift+Tab should return to cancel');
  key(cancel, 'Escape');
  await wait();
  check(!get('.confirm-dialog') && document.activeElement === input() && input().value === 'sample', 'cancel should restore focus and query');
  key(input(), 'Delete', true);
  await wait();
  document.activeElement.click();
  await wait();
  key(input(), 'Delete', true);
  await wait();
  key(document.activeElement, 'Delete', true, true);
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
  await wait();
  check(!count('trash_file'), 'repeat or cancelled confirmation trashed the file');
  key(document.activeElement, 'Delete', true);
  await wait();
  check(count('trash_file') === 1, 'confirmed action did not execute exactly once');
  key(window, '6', true);
  await wait(250);
  const editor = get('textarea.dev-area');
  check(editor, 'developer tools');
  type(editor, '{');
  await wait();
  key(editor, 'Enter', true);
  await wait();
  check(!count('paste_text'), 'invalid JSON pasted a value');
  type(editor, '{"x":1}');
  await wait();
  key(editor, 'Enter', true);
  await wait();
  check(count('paste_text') === 1, 'valid JSON paste');
  const generator = [...document.querySelectorAll('.header-tab')].find(el => el.innerText.includes('密码'));
  generator.click();
  await wait();
  const password = get('.dev-out-pane:last-child .gen-row');
  check(password, 'password generator');
  password.querySelector('button[title="复制"]').click();
  password.querySelector('button[title="粘贴回原应用"]').click();
  await wait();
  check(count('write_sensitive_text') === 2 && count('paste_text') === 1 && !count('copy_text'), 'sensitive clipboard routing');
  root.render(createElement(TranslatePopup));
  await wait(300);
  const clip = get('.trp-clip-btn');
  check(clip, 'clipboard preview');
  clip.click();
  await wait(450);
  check(get('textarea').value === text && !count('translate'), 'manual translation must wait and load full source');
  const run = [...document.querySelectorAll('button')].find(b => b.innerText === '翻译全部');
  check(run, 'manual trigger');
  run.click();
  await wait(450);
  check(sent === text && count('translate') === 1, 'manual full text submission');
  type(get('textarea'), '新内容');
  await wait(400);
  check(count('cancel_translation') === 1 && count('translate') === 1, 'old request cancelled, new request waits');
  root.unmount();
  document.body.textContent = 'PASS';
}

test('launcher protects dangerous actions, passwords, tool output and manual translations', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-launcher-'));
  try {
    const entry = fileURLToPath(new URL('./launcher-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{ name: 'launcher-test', resolveId: id => id.endsWith('launcher-test-entry.js') ? entry : null,
        load: id => id === entry ? `export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Launcher} from './Launcher'; export {default as TranslatePopup} from './TranslatePopup';` : null }],
      build: { write: false, lib: { entry, name: 'App', formats: ['iife'] } },
    });
    await writeFile(join(dir, 'bundle.js'), [result].flat()[0].output.find(item => item.type === 'chunk').code);
    const page = join(dir, 'test.html');
    await writeFile(page, `<meta charset=utf-8><body><main id="root"></main><script src="bundle.js"></script><script>(${exercise})(App).catch(e => document.body.textContent = e.stack)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    assert.ok(stdout.includes('<body>PASS</body>'), stdout.slice(stdout.indexOf('<body>'), stdout.indexOf('<body>') + 700));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
