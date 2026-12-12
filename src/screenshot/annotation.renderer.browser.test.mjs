import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

const browser = [
  process.env.CHROME_BIN,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find(p => p && existsSync(p));

function exercise(renderAnnotations) {
  const check = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const canvas = () => {
    const c = document.createElement('canvas');
    c.width = c.height = 80;
    return c;
  };
  const rect = { x: 20, y: 20, width: 40, height: 40 };
  const frame = outside => {
    const c = canvas(),
      ctx = c.getContext('2d');
    ctx.fillStyle = outside;
    ctx.fillRect(0, 0, 80, 80);
    for (let x = 20; x < 60; x++) {
      ctx.fillStyle = `rgb(${x * 3},${x},100)`;
      ctx.fillRect(x, 20, 1, 40);
    }
    return c;
  };
  const item = (tool, extra = {}) => ({
    id: 1,
    tool,
    points: [
      { x: 22, y: 30 },
      { x: 58, y: 50 },
    ],
    width: 3,
    color: '#ff0000',
    ...extra,
  });
  const pixels = (f, items) => renderAnnotations(f, items, rect).getContext('2d').getImageData(20, 20, 40, 40).data;
  for (const mode of ['mosaic', 'blur', 'solid'])
    for (const shape of ['rect', 'free']) {
      const effect = item('mosaic', { mosaicMode: mode, mosaicShape: shape, rotation: 37, strength: 8 });
      const a = pixels(frame('#ff0000'), [effect]),
        b = pixels(frame('#00ff00'), [effect]);
      check(
        a.every((v, i) => v === b[i]),
        `${mode} ${shape} sampled outside selection`,
      );
    }
  const lockedPrivacy = [
    item('brush', { locked: true }),
    item('mosaic', { mosaicMode: 'blur', mosaicShape: 'free', rotation: 37, strength: 8 }),
    item('eraser', { rotation: 25, width: 8 }),
  ];
  const privacyA = pixels(frame('#ff0000'), lockedPrivacy),
    privacyB = pixels(frame('#00ff00'), lockedPrivacy);
  check(
    privacyA.every((v, i) => v === privacyB[i]),
    'locked replay sampled outside selection',
  );
  for (const shape of ['rect', 'free'])
    for (const mode of ['mosaic', 'blur']) {
      const opts = {
        mosaicMode: mode,
        mosaicShape: shape,
        strength: 5,
        points: [
          { x: 27, y: 30 },
          { x: 53, y: 50 },
        ],
      };
      const f = frame('#000');
      const a = pixels(f, [item('mosaic', opts)]),
        b = pixels(f, [item('mosaic', { ...opts, rotation: 90 })]);
      const i = ((37 - 20) * 40 + (43 - 20)) * 4;
      check(
        a.slice(i, i + 4).every((v, j) => v === b[i + j]),
        `rotated ${mode} ${shape} moved sampled pixels`,
      );
    }
  const mag = item('magnifier', {
    points: [
      { x: 21, y: 40 },
      { x: 35, y: 40 },
    ],
    magnification: 2,
  });
  const a = pixels(frame('#ff0000'), [mag]),
    b = pixels(frame('#00ff00'), [mag]);
  check(
    a.every((v, i) => v === b[i]),
    'magnifier sampled outside selection',
  );
  const solid = (color, locked) =>
    item('mosaic', {
      color,
      locked,
      mosaicMode: 'solid',
      mosaicShape: 'rect',
      points: [
        { x: 25, y: 25 },
        { x: 55, y: 55 },
      ],
    });
  const erase = item('eraser', {
    width: 8,
    points: [
      { x: 39, y: 38 },
      { x: 41, y: 42 },
    ],
  });
  const result = pixels(frame('#000'), [solid('#0000ff', true), solid('#ff0000', false), erase]);
  const at = (x, y) => [...result.slice(((y - 20) * 40 + x - 20) * 4, ((y - 20) * 40 + x - 20) * 4 + 4)];
  check(at(30, 30).join() === '255,0,0,255', 'eraser changed layer order');
  check(at(40, 40).join() === '0,0,255,255', 'eraser removed locked redaction');
  const lockedTop = pixels(frame('#000'), [solid('#ff0000', false), solid('#0000ff', true), erase]);
  const i = ((40 - 20) * 40 + 40 - 20) * 4;
  check([...lockedTop.slice(i, i + 4)].join() === '0,0,255,255', 'eraser removed locked top layer');
  const original = { ...solid('#0000ff', true), id: 11 };
  const duplicate = { ...solid('#ff0000', false), id: 12 };
  const frozenErase = { ...erase, id: 13, eraserProtectedIds: [11] };
  const frozen = pixels(frame('#000'), [original, duplicate, frozenErase]);
  const toggled = pixels(frame('#000'), [{ ...original, locked: false }, { ...duplicate, locked: true }, frozenErase]);
  check(
    frozen.every((value, index) => value === toggled[index]),
    'lock changes rewrote erase history',
  );
  check(pixelAtSnapshot(frozen, 40, 40) === '0,0,255,255', 'snapshot did not protect the original and erase its duplicate');
  const unlockedErase = { ...erase, id: 14, eraserProtectedIds: [] };
  const beforeLock = pixels(frame('#000'), [{ ...duplicate, locked: false }, unlockedErase]);
  const afterLock = pixels(frame('#000'), [{ ...duplicate, locked: true }, unlockedErase]);
  check(
    beforeLock.every((value, index) => value === afterLock[index]),
    'locking restored previously erased pixels',
  );
  const laterCopy = pixels(frame('#000'), [original, frozenErase, duplicate]);
  check(pixelAtSnapshot(laterCopy, 40, 40) === '255,0,0,255', 'eraser affected a later duplicate');
  function pixelAtSnapshot(data, x, y) {
    return [...data.slice(((y - 20) * 40 + x - 20) * 4, ((y - 20) * 40 + x - 20) * 4 + 4)].join();
  }
  const lens = item('magnifier', {
    locked: true,
    color: '#000000',
    magnification: 2,
    points: [
      { x: 46, y: 40 },
      { x: 54, y: 40 },
    ],
  });
  const early = item('eraser', {
    width: 5,
    points: [
      { x: 29, y: 35 },
      { x: 29, y: 45 },
    ],
  });
  const late = item('eraser', {
    width: 12,
    points: [
      { x: 44, y: 35 },
      { x: 44, y: 45 },
    ],
  });
  const before = pixels(frame('#000'), [solid('#ff0000', false), early, lens]);
  const after = pixels(frame('#000'), [solid('#ff0000', false), early, lens, late]);
  const pixelAt = (data, x, y) => [...data.slice(((y - 20) * 40 + x - 20) * 4, ((y - 20) * 40 + x - 20) * 4 + 4)].join();
  check(pixelAt(before, 44, 40) === '255,0,0,255', 'lens did not sample preceding annotation');
  check(pixelAt(after, 44, 40) === pixelAt(before, 44, 40), 'future erasure changed an earlier sample');
  check(pixelAt(after, 29, 40) !== '255,0,0,255', 'preceding erasure was lost');
  const overGap = {
    ...lens,
    points: [
      { x: 29, y: 40 },
      { x: 34, y: 40 },
    ],
  };
  const withGap = pixels(frame('#000'), [solid('#ff0000', false), early, overGap, late]);
  check(pixelAt(withGap, 29, 40) !== '255,0,0,255', 'lens sampled erased pixels');
  // Keep a single editable layer here: antialiased eraser edges on multiple
  // separate layers blend differently from erasing an already-flattened image.
  const mixed = [solid('#ff0000', false), early, overGap, late, lens];
  const replay = pixels(frame('#000'), mixed);
  const direct = pixels(
    frame('#000'),
    mixed.map(mark => ({ ...mark, locked: false })),
  );
  check(
    replay.every((value, index) => value === direct[index]),
    'non-overlapping locked lens changed the sampled timeline',
  );
  const stacked = pixels(frame('#000'), [solid('#ff0000', false), early, overGap, solid('#0000ff', false), late, lens]);
  check(pixelAt(stacked, 29, 40) === '0,0,255,255', 'later stroke lost its stacking order');
  check(pixelAt(stacked, 46, 40) === pixelAt(direct, 46, 40), 'lens did not sample through both erased layers');

  const bigFrame = document.createElement('canvas');
  bigFrame.width = bigFrame.height = 512;
  bigFrame.getContext('2d').fillRect(0, 0, 512, 512);
  const bigRect = { x: 0, y: 0, width: 512, height: 512 };
  const base = item('mosaic', {
    id: 100,
    mosaicMode: 'solid',
    color: '#ff0000',
    points: [
      { x: 0, y: 0 },
      { x: 512, y: 512 },
    ],
  });
  const protectedMark = item('brush', {
    id: 101,
    color: '#0000ff',
    points: [
      { x: 0, y: 500 },
      { x: 10, y: 500 },
    ],
  });
  const diagonal = item('eraser', {
    id: 102,
    width: 18,
    rotation: 12,
    eraserProtectedIds: [101],
    points: [
      { x: 30, y: 40 },
      { x: 180, y: 120 },
      { x: 300, y: 390 },
      { x: 480, y: 460 },
    ],
  });
  const bigLens = item('magnifier', {
    id: 103,
    width: 1,
    color: '#000000',
    points: [
      { x: 250, y: 250 },
      { x: 400, y: 250 },
    ],
  });
  const bigPixels = marks => renderAnnotations(bigFrame, marks, bigRect).getContext('2d').getImageData(0, 0, 512, 512).data;
  const diagonal2 = {
    ...diagonal,
    id: 104,
    rotation: -8,
    points: [
      { x: 40, y: 470 },
      { x: 230, y: 260 },
      { x: 470, y: 40 },
    ],
  };
  const tiled = bigPixels([base, protectedMark, diagonal, diagonal2, bigLens]);
  const reference = bigPixels([base, diagonal, diagonal2, bigLens]);
  for (let y = 100; y < 400; y++)
    for (let x = 100; x < 400; x++) {
      const p = (y * 512 + x) * 4;
      check(
        [0, 1, 2, 3].every(channel => Math.abs(tiled[p + channel] - reference[p + channel]) <= 2),
        `tiled replay differs at ${x},${y}: ${[...tiled.slice(p, p + 4)]} vs ${[...reference.slice(p, p + 4)]}`,
      );
    }
}

test(
  'real canvas preserves selection privacy, rotated sampling and locked layer order',
  { skip: browser ? false : 'Set CHROME_BIN to a Chromium browser executable' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pipe-annotation-render-'));
    try {
      const source = await readFile(new URL('./annotation.ts', import.meta.url), 'utf8');
      const js = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const page = join(dir, 'test.html');
      await writeFile(
        page,
        `<body><script>var exports = {}; ${js}\ntry { (${exercise})(exports.renderAnnotations); document.body.textContent='PASSED'; } catch (e) { document.body.textContent=e.stack; }</script></body>`,
      );
      const { stdout } = await promisify(execFile)(
        browser,
        [
          '--headless',
          '--disable-gpu',
          '--no-first-run',
          `--user-data-dir=${join(dir, 'profile')}`,
          '--dump-dom',
          pathToFileURL(page).href,
        ],
        { timeout: 30000 },
      );
      assert.match(stdout, /<body>PASSED<\/body>/, stdout.slice(0, 1000));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
