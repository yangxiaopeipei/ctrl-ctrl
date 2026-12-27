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

async function exercise({ createElement, createRoot, Settings, TranslatePopup }) {
  const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
  const errors = [];
  window.addEventListener('error', event => errors.push(event.error?.stack || event.message));
  window.onunhandledrejection = event => errors.push(String(event.reason));

  const config = {
    theme: 'hardware',
    ui_font: 'Microsoft YaHei UI',
    proxy: '',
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
    ai_translate_services: [],
    ai_translate_provider: '',
    ai_mode: 'smart',
    ai_trigger: 'auto',
    ai_custom_prompt: '',
    ocr_ai_provider: '',
    ocr_engine: 'windows',
    ocr_lang: 'auto',
    ocr_silent: false,
    vision_api_base: '',
    vision_api_key: '',
    vision_api_model: '',
    translate_providers: ['google'],
    translate_target: 'auto',
    google_base: '',
    deepl_key: '',
    deeplx_url: '',
    deeplx_token: '',
    baidu_appid: '',
    baidu_key: '',
    youdao_key: '',
    youdao_secret: '',
    volcengine_access_key: '',
    volcengine_secret_key: '',
    pinned_ids: [],
    file_dirs: [],
  };

  const calls = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'settings' }, currentWebview: { label: 'settings' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args: args ? structuredClone(args) : undefined });
      switch (cmd) {
        case 'get_config':
          return structuredClone(config);
        case 'update_config':
          Object.assign(config, structuredClone(args.patch));
          return structuredClone(config);
        case 'take_settings_tab':
          return 'ai';
        case 'ai_models':
          return ['gemini-2.5-flash', 'claude-sonnet-4'];
        case 'ai_test':
          return '连接成功';
        case 'ai_translate': {
          const svc = config.ai_translate_services.find(s => s.id === args.engineId);
          return `[${svc?.name ?? 'unknown'}|${svc?.model ?? ''}|${args.mode}] ${args.text}`;
        }
        case 'translate':
          return { provider: args.provider, text: `[${args.provider}] ${args.text}`, detected: 'en', phonetic: null, dict: [] };
        case 'plugin:event|listen':
          return 1;
        default:
          return [];
      }
    },
  };

  const check = (ok, msg) => {
    if (!ok || errors.length) {
      throw Error([msg, ...errors, document.body.innerText.slice(0, 400)].join(' / '));
    }
  };
  const type = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const selectVal = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const root = createRoot(document.querySelector('#root'));
  root.render(createElement(Settings));
  await wait(250);

  // 1. In "AI 服务", verify header buttons have identical height, open modal, test /models, and save.
  const headBtns = [...document.querySelectorAll('.s-head-action .btn')];
  check(headBtns.length === 2, 'two AI service header buttons');
  const h0 = Math.round(headBtns[0].getBoundingClientRect().height);
  const h1 = Math.round(headBtns[1].getBoundingClientRect().height);
  check(h0 > 0 && h0 === h1, `header buttons height mismatch: ${h0} vs ${h1}`);
  const addProvBtn = headBtns.find(b => b.textContent.includes('添加服务商'));
  check(addProvBtn, 'add AI provider button');
  addProvBtn.click();
  await wait(120);
  check(document.querySelector('.s-modal'), 'AI provider modal opened');
  check(!document.querySelector('.s-modal input[aria-label*="模型"]'), 'AI provider modal has no model field');

  const modalTestBtn = [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '测试连接');
  modalTestBtn.click();
  await wait(150);
  check(calls.some(c => c.cmd === 'ai_models'), 'provider test calls /models');
  check(!calls.some(c => c.cmd === 'ai_test'), 'provider test does not spend chat tokens');
  check(document.querySelector('.s-modal-status.ok')?.textContent.includes('2 个可用模型'), 'modal shows discovered model count');

  const saveProvBtn = [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '保存');
  saveProvBtn.click();
  await wait(150);
  check(config.ai_providers.length === 1 && !document.querySelector('.s-modal'), 'AI provider saved and modal closed');

  // 2. Switch to "翻译与 OCR": clean unified list without flat API key wall.
  [...document.querySelectorAll('.s-nav-list button')].find(b => b.textContent.includes('翻译与 OCR')).click();
  await wait(200);
  check(!document.querySelector('input[placeholder="http://127.0.0.1:1188/translate"]'), 'no flat API key wall on translate page');

  // Test traditional service modal (DeepL).
  const deeplRow = [...document.querySelectorAll('.provider-row')].find(r => r.textContent.includes('DeepL') && !r.textContent.includes('DeepLX'));
  check(deeplRow, 'DeepL row exists');
  deeplRow.querySelector('button').click();
  await wait(120);
  check(document.querySelector('.s-modal-title')?.textContent.includes('配置 DeepL'), 'traditional modal opens on click');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(100);
  check(!document.querySelector('.s-modal'), 'Escape closes modal');

  // Add first AI translation service via HapiGo-style modal.
  const addAiBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('添加 AI 翻译'));
  check(addAiBtn, 'add AI translation button');
  addAiBtn.click();
  await wait(150);

  const nameInput = document.querySelector('.s-modal input[aria-label="AI 翻译名称"]');
  check(nameInput, 'AI translation name input');
  type(nameInput, 'Gemini 快译');
  const modelSelect = document.querySelector('.s-modal select[aria-label="翻译模型"]');
  check(modelSelect, 'model dropdown auto-populated from AI service');
  selectVal(modelSelect, 'gemini-2.5-flash');
  await wait(80);
  [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '保存').click();
  await wait(150);
  check(config.ai_translate_services.length === 1 && config.ai_translate_services[0].name === 'Gemini 快译', 'first AI service saved');

  // Verify every switch in the translation service card aligns along the exact same right edge.
  const switchRights = [...document.querySelectorAll('.svc-list .switch')].map(el => Math.round(el.getBoundingClientRect().right));
  check(switchRights.length >= 2 && switchRights.every(r => Math.abs(r - switchRights[0]) <= 1), `switches misaligned: ${switchRights.join(',')}`);

  // Edit first AI service and verify modal footer buttons align cleanly, then duplicate it.
  const geminiRow = [...document.querySelectorAll('.provider-row')].find(r => r.textContent.includes('Gemini 快译'));
  check([...geminiRow.querySelectorAll('button')].some(b => b.textContent === '删除'), 'AI translation row has direct delete button');
  [...geminiRow.querySelectorAll('button')].find(b => b.textContent === '编辑').click();
  await wait(120);
  const footHeights = [...document.querySelectorAll('.s-modal-foot .btn')].map(b => Math.round(b.getBoundingClientRect().height));
  check(footHeights.length >= 4 && footHeights.every(h => h === footHeights[0]), `modal footer button heights mismatch: ${footHeights.join(',')}`);
  [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '复制').click();
  await wait(150);
  check(config.ai_translate_services.length === 2, 'second AI service duplicated');

  const nameInput2 = document.querySelector('.s-modal input[aria-label="AI 翻译名称"]');
  type(nameInput2, 'Claude 精译');
  selectVal(document.querySelector('.s-modal select[aria-label="翻译模型"]'), 'claude-sonnet-4');
  [...document.querySelectorAll('.s-modal .s-chip')].find(b => b.textContent === '自定义').click();
  await wait(100);
  [...document.querySelectorAll('.s-modal .s-link-btn')].find(b => b.textContent.includes('精准纯译文')).click();
  await wait(80);
  check(document.querySelector('.s-modal textarea[aria-label="Prompt 提示词"]').value.includes('{text}'), 'HapiGo template variables applied');
  [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '保存').click();
  await wait(150);
  check(
    config.ai_translate_services[1].name === 'Claude 精译' &&
    config.ai_translate_services[1].mode === 'custom' &&
    config.ai_translate_services[1].custom_prompt.includes('{toLang}'),
    'second AI service renamed with HapiGo custom prompt',
  );

  // Configure Vision OCR via modal.
  const ocrBtn = [...document.querySelectorAll('button')].find(b => b.textContent === '配置模型');
  check(ocrBtn, 'vision OCR modal button');
  ocrBtn.click();
  await wait(120);
  selectVal(document.querySelector('.s-modal select[aria-label="OCR AI 服务商"]'), config.ai_providers[0].id);
  await wait(120);
  selectVal(document.querySelector('.s-modal select[aria-label="视觉模型"]'), 'gemini-2.5-flash');
  [...document.querySelectorAll('.s-modal button')].find(b => b.textContent === '保存').click();
  await wait(150);
  check(config.ocr_ai_provider === config.ai_providers[0].id && config.vision_api_model === 'gemini-2.5-flash', 'vision OCR saved');

  // 3. Render TranslatePopup and verify both AI translation services run in parallel.
  calls.length = 0;
  root.render(createElement(TranslatePopup));
  await wait(250);
  type(document.querySelector('.trp-input-card textarea'), 'hello world');
  await wait(650);

  const aiCalls = calls.filter(c => c.cmd === 'ai_translate');
  check(aiCalls.length === 2, `expected 2 parallel ai_translate calls, got ${aiCalls.length}`);
  check(
    aiCalls.some(c => c.args.engineId === config.ai_translate_services[0].id && c.args.mode === 'smart') &&
    aiCalls.some(c => c.args.engineId === config.ai_translate_services[1].id && c.args.mode === 'custom'),
    'both AI services invoked in parallel with independent modes',
  );

  const rowTitles = [...document.querySelectorAll('.trp-row-name')].map(el => el.textContent);
  check(rowTitles.includes('Gemini 快译') && rowTitles.includes('Claude 精译'), 'custom names displayed in popup');

  // Temporary mode switch on card 1 only re-runs card 1.
  const modeSelects = [...document.querySelectorAll('select.ai-mode-select')];
  check(modeSelects.length === 2, 'independent temporary mode selects');
  calls.length = 0;
  selectVal(modeSelects[0], 'literal');
  await wait(550);
  const rerunCalls = calls.filter(c => c.cmd === 'ai_translate');
  check(rerunCalls.length === 1 && rerunCalls[0].args.engineId === config.ai_translate_services[0].id, 'only changed AI card reruns');

  // 4. Direct delete on an AI translation row works immediately, and deleting the AI provider unlinks remaining services.
  root.render(createElement(Settings));
  await wait(250);
  [...document.querySelectorAll('.s-nav-list button')].find(b => b.textContent.includes('翻译与 OCR')).click();
  await wait(150);
  const claudeRow = [...document.querySelectorAll('.provider-row')].find(r => r.textContent.includes('Claude 精译'));
  check(claudeRow, 'Claude row visible in translate tab');
  [...claudeRow.querySelectorAll('button.danger')].find(b => b.textContent === '删除').click();
  await wait(150);
  check(config.ai_translate_services.length === 1 && config.ai_translate_services[0].name === 'Gemini 快译', 'direct row delete removed AI translation service');

  [...document.querySelectorAll('.s-nav-list button')].find(b => b.textContent.includes('AI 服务')).click();
  await wait(150);
  [...document.querySelectorAll('.provider-row button.danger')].find(b => b.textContent === '删除').click();
  await wait(150);
  check(config.ai_providers.length === 0, 'AI provider deleted');
  check(
    config.ai_translate_services.length === 1 &&
    config.ai_translate_services[0].provider_id === '' &&
    config.ai_translate_services[0].name === 'Gemini 快译',
    'remaining AI translation service preserved with provider_id cleared',
  );

  root.unmount();
  document.body.textContent = 'PASS';
}

test('HapiGo-style master list and modals manage AI services, custom prompts, OCR and parallel translation', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN to run the browser suite');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-ai-translate-'));
  try {
    const entry = fileURLToPath(new URL('./ai-translate-test-entry.js', import.meta.url)).replaceAll('\\', '/');
    const result = await build({
      configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [{
        name: 'ai-translate-test',
        resolveId: id => id.endsWith('ai-translate-test-entry.js') ? entry : null,
        load: id => id === entry
          ? `import './styles.css'; export {createElement} from 'react'; export {createRoot} from 'react-dom/client'; export {default as Settings} from './Settings'; export {default as TranslatePopup} from './TranslatePopup';`
          : null,
      }],
      build: { write: false, lib: { entry, name: 'App', formats: ['iife'] } },
    });
    await writeFile(join(dir, 'bundle.js'), [result].flat()[0].output.find(item => item.type === 'chunk').code);
    const css = [result].flat()[0].output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css')).map(a => a.source).join('\n');
    await writeFile(join(dir, 'styles.css'), css);
    const page = join(dir, 'test.html');
    await writeFile(page, `<meta charset=utf-8><link rel="stylesheet" href="styles.css"><body><main id="root"></main><script src="bundle.js"></script><script>(${exercise})(App).catch(e => document.body.textContent = e.stack)</script>`);
    const { stdout } = await promisify(execFile)(browser, ['--headless', '--disable-gpu', '--no-first-run',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=12000', '--dump-dom', pathToFileURL(page).href], { timeout: 30000 });
    assert.ok(stdout.includes('<body>PASS</body>'), stdout.slice(stdout.indexOf('<body>'), stdout.indexOf('<body>') + 1200));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
