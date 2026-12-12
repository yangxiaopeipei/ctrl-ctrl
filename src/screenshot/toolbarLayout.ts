import { useSyncExternalStore } from 'react';
import type { Tool } from './annotation';

export type Slot = Tool | 'select' | 'blur' | 'solid' | 'gif' | 'scroll';
export type Layout = {
  preset: 'compact' | 'standard' | 'professional' | 'custom';
  slots: Slot[];
  defaults: Partial<Record<Slot, Slot>>;
  remember: boolean;
};

export const labels: Record<Slot, string> = {
  select: '选择',
  rect: '矩形',
  ellipse: '椭圆',
  line: '直线',
  arrow: '箭头',
  brush: '画笔',
  highlighter: '荧光笔',
  eraser: '橡皮擦',
  text: '文字',
  callout: '标注气泡',
  watermark: '水印',
  step: '步骤序号',
  mosaic: '马赛克',
  blur: '模糊',
  solid: '纯色遮挡',
  magnifier: '放大镜',
  spotlight: '聚光灯',
  gif: 'GIF',
  scroll: '滚动截图',
};

const groups: Slot[][] = [
  ['select'],
  ['rect', 'ellipse', 'line'],
  ['arrow'],
  ['brush', 'highlighter', 'eraser'],
  ['text', 'callout', 'watermark'],
  ['step'],
  ['mosaic', 'blur', 'solid'],
  ['magnifier', 'spotlight'],
  ['gif'],
  ['scroll'],
];
const allSlots = groups.flat();
const presets: Record<Exclude<Layout['preset'], 'custom'>, Slot[]> = {
  compact: ['select', 'rect', 'arrow', 'brush', 'text', 'step', 'mosaic', 'magnifier'],
  standard: ['select', 'rect', 'arrow', 'brush', 'text', 'step', 'mosaic', 'magnifier'],
  professional: allSlots,
};
const storageKey = 'pipe.screenshot.toolbarLayout';
const changeEvent = 'pipe:screenshot-toolbar-layout';

export function groupFor(slot: Slot): Slot[] {
  return [...(groups.find(group => group.includes(slot)) ?? [slot])];
}

export function visibleGroups(layout: Layout): { slot: Slot; current: Slot; choices: Slot[] }[] {
  const pinned = new Set(layout.slots);
  return layout.slots.map(slot => {
    const group = groupFor(slot);
    const key = group[0];
    const owner = group.find(item => pinned.has(item));
    const choices = owner === slot ? group.filter(item => item === slot || !pinned.has(item)) : [slot];
    const preferred = layout.defaults[key];
    return { slot, choices, current: preferred && choices.includes(preferred) ? preferred : slot };
  });
}

function standard(): Layout {
  return { preset: 'standard', slots: [...presets.standard], defaults: {}, remember: true };
}
function isSlot(value: unknown): value is Slot {
  return typeof value === 'string' && allSlots.includes(value as Slot);
}
function cleanLayout(value: unknown, fallback: Layout): Layout {
  if (!value || typeof value !== 'object') return fallback;
  const input = value as Record<string, unknown>;
  const preset =
    input.preset === 'compact' || input.preset === 'standard' || input.preset === 'professional' || input.preset === 'custom'
      ? input.preset
      : fallback.preset;
  // Older standard layouts pinned ellipse separately. Explicit pins use the custom preset.
  const slots = preset === 'standard' ? [...presets.standard]
    : Array.isArray(input.slots) ? [...new Set(input.slots.filter(isSlot))] : [...fallback.slots];
  const defaults: Layout['defaults'] = {};
  if (input.defaults && typeof input.defaults === 'object' && !Array.isArray(input.defaults)) {
    for (const [key, item] of Object.entries(input.defaults)) {
      if (isSlot(key) && isSlot(item) && groupFor(key)[0] === key && groupFor(key).includes(item)) defaults[key] = item;
    }
  }
  return { preset, slots, defaults, remember: typeof input.remember === 'boolean' ? input.remember : fallback.remember };
}

type Stored = { layout: Layout; custom: Layout; previousCustom: Layout | null };
function initial(): Stored {
  const layout = standard();
  return { layout, custom: { ...layout, preset: 'custom', slots: [...layout.slots], defaults: {} }, previousCustom: null };
}
function read(): Stored {
  const fallback = initial();
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return fallback;
    const stored = parsed as Record<string, unknown>;
    const layout = cleanLayout(stored.layout, fallback.layout);
    const custom = cleanLayout(stored.custom, fallback.custom);
    const previousCustom =
      stored.previousCustom && typeof stored.previousCustom === 'object' && !Array.isArray(stored.previousCustom)
        ? { ...cleanLayout(stored.previousCustom, fallback.custom), preset: 'custom' as const }
        : null;
    return { layout, custom: { ...custom, preset: 'custom' }, previousCustom };
  } catch {
    return fallback;
  }
}
let state = read();
const listeners = new Set<() => void>();
function notify() {
  listeners.forEach(listener => listener());
}
function refresh() {
  state = read();
  notify();
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) refresh();
  });
  window.addEventListener(changeEvent, refresh);
}
function save(next: Stored) {
  state = next;
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(changeEvent));
      return;
    }
  } catch {
    // Keep changes in memory if storage is unavailable.
  }
  notify();
}
function change(layout: Layout, editedPreset = false) {
  save({
    layout,
    custom: layout.preset === 'custom' ? { ...layout, slots: [...layout.slots], defaults: { ...layout.defaults } } : state.custom,
    previousCustom: editedPreset && state.layout.preset !== 'custom' ? state.custom : state.previousCustom,
  });
}
function update(patch: Partial<Layout>) {
  let next = { ...state.layout, ...patch };
  if (patch.preset && patch.preset !== state.layout.preset) {
    if (patch.preset === 'custom') next = { ...state.custom, remember: patch.remember ?? state.layout.remember, ...patch };
    else next = { ...next, slots: [...presets[patch.preset]], defaults: { ...state.layout.defaults } };
  }
  next = cleanLayout(next, state.layout);
  change(next);
}
function reset() {
  save(initial());
}
function pin(slot: Slot) {
  if (!isSlot(slot) || state.layout.slots.includes(slot)) return;
  change({ ...state.layout, preset: 'custom', slots: [...state.layout.slots, slot] }, true);
}
function unpin(slot: Slot) {
  if (!state.layout.slots.includes(slot)) return;
  change({ ...state.layout, preset: 'custom', slots: state.layout.slots.filter(item => item !== slot) }, true);
}
function setDefault(slot: Slot) {
  if (!isSlot(slot)) return;
  const key = groupFor(slot)[0];
  change({ ...state.layout, defaults: { ...state.layout.defaults, [key]: slot } });
}
function reorder(from: Slot, to: Slot) {
  const slots = [...state.layout.slots];
  const start = slots.indexOf(from),
    end = slots.indexOf(to);
  if (start < 0 || end < 0 || start === end) return;
  slots.splice(start, 1);
  slots.splice(end, 0, from);
  change({ ...state.layout, preset: 'custom', slots }, true);
}
function recoverPreviousCustom() {
  if (!state.previousCustom) return;
  const layout = { ...state.previousCustom, remember: state.layout.remember };
  save({ layout, custom: layout, previousCustom: null });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function snapshot() {
  return state;
}
export function useToolbarLayout() {
  const { layout, previousCustom } = useSyncExternalStore(subscribe, snapshot, snapshot);
  return {
    layout,
    update,
    reset,
    pin,
    unpin,
    setDefault,
    reorder,
    recoverPreviousCustom,
    canRecoverPreviousCustom: previousCustom !== null,
  };
}
