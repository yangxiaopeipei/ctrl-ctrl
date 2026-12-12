import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('./toolbarLayout.ts', import.meta.url), 'utf8');
const js = ts
  .transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  .outputText.replace(
    "import { useSyncExternalStore } from 'react';",
    'const useSyncExternalStore = (_subscribe, snapshot) => snapshot();',
  );
const values = new Map();
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
globalThis.window = new EventTarget();
const api = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const hook = () => api.useToolbarLayout();

test('presets and custom layout survive switching and ordering', () => {
  hook().reset();
  assert.deepEqual(hook().layout.slots, ['select', 'rect', 'arrow', 'brush', 'text', 'step', 'mosaic', 'magnifier']);
  hook().pin('line');
  hook().reorder('line', 'rect');
  hook().setDefault('ellipse');
  const custom = hook().layout;
  hook().update({ preset: 'professional' });
  assert.equal(hook().layout.slots.length, 19);
  hook().update({ preset: 'compact' });
  assert.deepEqual(hook().layout.slots, ['select', 'rect', 'arrow', 'brush', 'text', 'step', 'mosaic', 'magnifier']);
  assert.ok(hook().layout.slots.length < 9);
  hook().update({ preset: 'custom' });
  assert.deepEqual(hook().layout, custom);
});

test('saved standard layouts group all shapes without changing custom pins', () => {
  hook().reset();
  const slots = ['select', 'rect', 'ellipse', 'arrow', 'brush', 'text', 'step', 'mosaic', 'magnifier'];
  const layout = { ...hook().layout, slots, defaults: { rect: 'ellipse' } };
  values.set('pipe.screenshot.toolbarLayout', JSON.stringify({ layout, custom: { ...layout, preset: 'custom' } }));
  window.dispatchEvent(new Event('pipe:screenshot-toolbar-layout'));
  assert.deepEqual(api.visibleGroups(hook().layout).filter(g => api.groupFor(g.slot)[0] === 'rect'), [
    { slot: 'rect', current: 'ellipse', choices: ['rect', 'ellipse', 'line'] },
  ]);
  hook().update({ preset: 'custom' });
  assert.deepEqual(hook().layout.slots, slots);
});

test('groups preserve independent pinned tools and expose remaining siblings once', () => {
  hook().reset();
  assert.deepEqual(api.groupFor('ellipse'), ['rect', 'ellipse', 'line']);
  hook().pin('ellipse');
  hook().setDefault('ellipse');
  let shapes = api.visibleGroups(hook().layout).filter(item => api.groupFor(item.slot)[0] === 'rect');
  assert.deepEqual(shapes, [
    { slot: 'rect', current: 'rect', choices: ['rect', 'line'] },
    { slot: 'ellipse', current: 'ellipse', choices: ['ellipse'] },
  ]);
  hook().unpin('ellipse');
  shapes = api.visibleGroups(hook().layout).filter(item => api.groupFor(item.slot)[0] === 'rect');
  assert.deepEqual(shapes, [{ slot: 'rect', current: 'ellipse', choices: ['rect', 'ellipse', 'line'] }]);
  hook().unpin('rect');
  assert.equal(
    api.visibleGroups(hook().layout).some(item => api.groupFor(item.slot)[0] === 'rect'),
    false,
  );
  hook().pin('line');
  assert.deepEqual(api.visibleGroups(hook().layout).at(-1), {
    slot: 'line',
    current: 'ellipse',
    choices: ['rect', 'ellipse', 'line'],
  });
});

test('group owner remains stable when pinned siblings are reordered', () => {
  hook().reset();
  hook().pin('ellipse');
  hook().setDefault('line');
  hook().reorder('ellipse', 'rect');
  const shapes = api.visibleGroups(hook().layout).filter(item => api.groupFor(item.slot)[0] === 'rect');
  assert.deepEqual(shapes, [
    { slot: 'ellipse', current: 'ellipse', choices: ['ellipse'] },
    { slot: 'rect', current: 'line', choices: ['rect', 'line'] },
  ]);
  hook().unpin('rect');
  assert.deepEqual(
    api.visibleGroups(hook().layout).find(item => item.slot === 'ellipse'),
    {
      slot: 'ellipse',
      current: 'line',
      choices: ['rect', 'ellipse', 'line'],
    },
  );
});

test('previous custom layout can be recovered after editing a preset and reloading', async () => {
  hook().reset();
  hook().unpin('ellipse');
  hook().pin('line');
  hook().reorder('line', 'rect');
  hook().setDefault('ellipse');
  const previous = hook().layout;
  hook().update({ preset: 'professional' });
  hook().unpin('gif');
  hook().reorder('scroll', 'select');
  hook().update({ remember: false });
  const reloaded = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}#reload`);
  const reloadHook = () => reloaded.useToolbarLayout();
  assert.equal(reloadHook().canRecoverPreviousCustom, true);
  reloadHook().recoverPreviousCustom();
  assert.deepEqual(reloadHook().layout, { ...previous, remember: false });
  assert.equal(reloadHook().canRecoverPreviousCustom, false);
  assert.equal(JSON.parse(values.get('pipe.screenshot.toolbarLayout')).previousCustom, null);
});

test('updates are visible to subscribers and persist remember preference', () => {
  hook().reset();
  hook().update({ remember: false });
  assert.equal(hook().layout.remember, false);
  const stored = JSON.parse(values.get('pipe.screenshot.toolbarLayout'));
  assert.equal(stored.layout.remember, false);
});
