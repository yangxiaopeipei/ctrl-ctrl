import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const browser = [process.env.CHROME_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));

function checkStyles() {
  const el = selector => document.querySelector(selector);
  const css = selector => getComputedStyle(el(selector));
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const stage = el('.sp-stage');
  const image = el('.sp-img-wrap');
  const bounds = () => image.getBoundingClientRect();
  check(bounds().left >= 8, 'left crop handle is clipped at 100%');
  stage.scrollLeft = stage.scrollWidth;
  check(bounds().right <= stage.clientWidth - 8, 'right crop handle is clipped at 100%');
  for (const skin of ['hardware', 'light', 'pro-dark', 'dark', 'glass-light', 'glass-dark']) {
    Object.assign(document.documentElement.dataset, {
      skin,
      theme: skin === 'dark' || skin.endsWith('-dark') ? 'dark' : 'light',
      hardware: String(skin === 'hardware' || skin === 'dark'),
      glass: String(skin.startsWith('glass-')),
    });
    const search = el('.s-search-box input');
    search.focus();
    check(search.offsetHeight <= search.parentElement.clientHeight && css('input').borderStyle === 'none'
      && css('input').boxShadow === 'none', `${skin}: nested search field`);
    el('textarea').focus();
    check(document.hasFocus() && el('textarea').matches(':focus'), `${skin}: prompt did not receive focus`);
    check(css('textarea').borderColor === css('.ss-apply').backgroundColor && css('textarea').boxShadow !== 'none',
      `${skin} prompt focus ${document.hasFocus()} ${el('textarea').matches(':focus')} ${css('textarea').borderColor} ${css('.ss-apply').backgroundColor} ${css('textarea').boxShadow}`);
    const primary = css('.dock-btn.primary');
    check(primary.backgroundImage !== 'none' || primary.backgroundColor === css('.ss-apply').backgroundColor,
      `${skin}: clipboard overrides primary background`);
    for (const selector of ['kbd', '.ss-apply', '.ss-precision [aria-pressed]', '.ann-btn.active']) {
      check(css(selector).color === primary.color, `${skin}: ${selector} primary text`);
    }
  }
}

async function checkPage(page, profile, scale) {
  const process = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run',
    '--force-device-scale-factor=' + scale, '--user-data-dir=' + profile,
    '--remote-debugging-pipe', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const exited = once(process, 'exit');
  const pending = new Map();
  let nextId = 0;
  let buffer = '';
  let loaded;
  const load = new Promise(resolve => { loaded = resolve; });
  process.stdio[4].setEncoding('utf8');
  process.stdio[4].on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === 'Page.loadEventFired') loaded();
      const request = pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        if (message.error) request.reject(new Error(message.error.message));
        else request.resolve(message.result);
      }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    process.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const timeout = setTimeout(() => process.kill(), 30000);
  process.on('error', error => { for (const request of pending.values()) request.reject(error); });
  process.on('exit', () => { for (const request of pending.values()) request.reject(new Error('Browser exited')); });
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    // Headless browser windows compete for OS focus when tests run in parallel.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await send('Page.enable', {}, sessionId);
    const navigation = await send('Page.navigate', { url: pathToFileURL(page).href }, sessionId);
    assert.ok(!navigation.errorText, navigation.errorText);
    await Promise.race([load, exited.then(() => { throw new Error('Browser exited before page loaded'); })]);
    const result = await send('Runtime.evaluate', { expression: `(${checkStyles})(); devicePixelRatio`, returnByValue: true }, sessionId);
    assert.ifError(result.exceptionDetails && new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
    assert.equal(result.result.value, scale);
  } finally {
    clearTimeout(timeout);
    process.kill();
    await exited.catch(() => {});
  }
}

test('theme controls and wide screenshot bounds', { skip: !browser && !process.env.CI }, async () => {
  assert.ok(browser, 'Install Edge or set CHROME_BIN');
  const dir = await mkdtemp(join(tmpdir(), 'ctrl-theme-'));
  try {
    const files = ['styles.css', 'ScrollPreview.css', 'screenshot/overlay.css', 'PinWindow.css'];
    const styles = await Promise.all(files.map(file => readFile(new URL(file, import.meta.url), 'utf8')));
    const page = join(dir, 'test.html');
    await writeFile(page, `<!doctype html><style>${styles.join('\n')} * { transition: none !important; }</style>
      <div class="sp-stage zoom-actual" style="width:560px;height:220px"><div class="sp-img-wrap" style="width:1440px;height:2400px"></div></div>
      <div class="settings"><div class="s-search-box"><input></div><textarea class="wide"></textarea></div>
      <div class="cb-view"><button class="dock-btn primary"><kbd>Enter</kbd></button></div>
      <div class="ss-precision"><button class="ss-apply"></button><button aria-pressed="true"></button></div>
      <div class="pin-toolbar"><button class="ann-btn active"></button></div>`);
    for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
      await checkPage(page, join(dir, 'profile-' + scale), scale);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
