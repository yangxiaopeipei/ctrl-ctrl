import { ToolIcon } from './ToolIcon';
import { invoke } from '@tauri-apps/api/core';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  annotationFontSize,
  bounds,
  renderAnnotations,
  renderCroppedRgba,
  type Annotation,
  type AnnotationRect,
  type AnnotationRenderWorkspace,
  type Point,
  type Tool,
} from './annotation';
import { AnnotationProperties } from './AnnotationProperties';
import { FloatingProperties } from './FloatingProperties';
import { HybridTools } from './HybridTools';
import type { Rect } from './geometry';
import type { Slot } from './toolbarLayout';
import {
  ANNOTATION_PREFERENCES_KEY,
  defaultAnnotationPreferences,
  getToolDefaults,
  loadAnnotationPreferences,
  saveAnnotationPreferences,
} from './annotationPreferences';
import {
  availableStepNumber,
  centerOf,
  clampValue,
  clampPointToRect,
  clipSegmentToRect,
  controlPoint,
  handles,
  hitAnnotation,
  nextStepAfterPlacement,
  pointInRect,
  renumberSteps,
  resizeBounds,
  rotatePoint,
  scaleItem,
  translate,
  unionBounds,
  type Handle,
} from './annotationInteraction';
import './overlay.css';

export type AnnotationEditorHandle = {
  exportRgba: () => Uint8Array;
  getAnnotations: () => Annotation[];
  getNextStep: () => number | null;
  hasAnnotations: () => boolean;
  undo: () => void;
  redo: () => void;
};
export type AnnotationEditorProps = {
  frame: HTMLCanvasElement;
  rect: AnnotationRect;
  initialAnnotations?: Annotation[];
  initialNextStep?: number | null;
  toolbarHost?: HTMLElement | null;
  pinWidth?: number;
  hybrid?: {
    work: Rect;
    selection?: Rect | null;
    onLive: (kind: 'gif' | 'scroll') => void;
    onCustomize: () => void;
    busy: boolean;
    toolbar: HTMLElement | null;
  };
  onActiveChange?: (active: boolean) => void;
  onToolChange?: () => void;
};
type Mode = Tool | 'select' | null;
type Draft = {
  id: number | null;
  x: number;
  y: number;
  value: string;
  color: string;
  width: number;
  fontSize: number;
  tool: 'text' | 'callout';
  properties?: Partial<Annotation>;
};
type Drag = {
  action: 'draw' | 'move' | 'resize' | 'rotate' | 'marquee' | 'erase' | 'control';
  start: Point;
  original: Annotation[];
  ids: number[];
  id?: number;
  handle?: Handle;
  box?: AnnotationRect;
  additive?: boolean;
  last?: Point;
};
type Menu = { x: number; y: number };
const toolLabels: [Mode, string][] = [
  [null, '调整选区'],
  ['select', '选择标注'],
  ['arrow', '箭头'],
  ['rect', '矩形'],
  ['text', '文字'],
  ['mosaic', '马赛克'],
  ['ellipse', '椭圆'],
  ['line', '直线'],
  ['brush', '画笔'],
  ['highlighter', '荧光笔'],
  ['eraser', '橡皮擦'],
  ['step', '步骤序号'],
  ['magnifier', '放大镜'],
  ['spotlight', '聚光灯'],
  ['callout', '标注气泡'],
  ['watermark', '水印'],
];
const primary: Mode[] = ['select', 'arrow', 'rect', 'text', 'mosaic'];
const equal = (a: Annotation[], b: Annotation[]) => JSON.stringify(a) === JSON.stringify(b);
const clone = (items: Annotation[]) =>
  items.map(item => ({
    ...item,
    points: item.points.map(p => ({ ...p })),
    ...(item.eraserProtectedIds && { eraserProtectedIds: [...item.eraserProtectedIds] }),
  }));

export const AnnotationEditor = forwardRef<AnnotationEditorHandle, AnnotationEditorProps>(function AnnotationEditor(
  { frame, rect, initialAnnotations, initialNextStep, toolbarHost, pinWidth, hybrid, onActiveChange, onToolChange },
  ref,
) {
  const [mode, setMode] = useState<Mode>(null);
  const [drawing, setDrawing] = useState(false);
  const [items, setItems] = useState<Annotation[]>(() => {
    const restored = clone(initialAnnotations ?? []);
    // Older edits lack per-stroke protection. Freeze their visible state before the first unlock.
    for (const item of restored) {
      if (item.tool === 'eraser' && !item.eraserProtectedIds) {
        item.eraserProtectedIds = restored.filter(mark => mark.locked).map(mark => mark.id);
      }
    }
    return restored;
  });
  const [selected, setSelected] = useState<number[]>([]);
  const [past, setPast] = useState<{ items: Annotation[]; nextStep: number | null }[]>([]);
  const [future, setFuture] = useState<{ items: Annotation[]; nextStep: number | null }[]>([]);
  const [preferences, setPreferences] = useState(loadAnnotationPreferences);
  const [sessionDefaults, setSessionDefaults] = useState(() => defaultAnnotationPreferences());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [marquee, setMarquee] = useState<AnnotationRect | null>(null);
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});
  const canvas = useRef<HTMLCanvasElement>(null),
    textarea = useRef<HTMLTextAreaElement>(null);
  const renderWorkspace = useRef<AnnotationRenderWorkspace>({});
  const drag = useRef<Drag | null>(null),
    nextId = useRef(Math.max(0, ...(initialAnnotations ?? []).map(item => item.id)) + 1),
    clipboard = useRef<Annotation[]>([]),
    nextStep = useRef<number | null>(initialNextStep ?? null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeItems = items.filter(i => selected.includes(i.id));
  const editable = activeItems.filter(i => !i.locked);
  const selectedItem = activeItems.length === 1 ? activeItems[0] : undefined;
  const contextTool = draft?.tool ?? selectedItem?.tool ?? (mode !== 'select' ? mode : null);
  const defaultsFor = (tool: Tool): Partial<Annotation> => ({
    ...getToolDefaults(tool),
    ...(preferences.remember ? preferences.tools[tool] : sessionDefaults.tools[tool]),
  });
  const commit = useCallback((before: Annotation[], after: Annotation[]) => {
    if (equal(before, after)) return;
    const snapshot = { items: clone(before), nextStep: nextStep.current };
    setPast(p => [...p.slice(-99), snapshot]);
    setFuture([]);
    setItems(after);
  }, []);
  const undo = useCallback(() => {
    if (!past.length) return;
    setDraft(null);
    const snapshot = { items: clone(items), nextStep: nextStep.current };
    const previous = past[past.length - 1];
    setFuture(f => [...f, snapshot]);
    nextStep.current = previous.nextStep;
    setItems(previous.items);
    setPast(p => p.slice(0, -1));
    setSelected([]);
  }, [past, items]);
  const redo = useCallback(() => {
    if (!future.length) return;
    setDraft(null);
    const snapshot = { items: clone(items), nextStep: nextStep.current };
    const next = future[future.length - 1];
    setPast(p => [...p, snapshot]);
    nextStep.current = next.nextStep;
    setItems(next.items);
    setFuture(f => f.slice(0, -1));
    setSelected([]);
  }, [future, items]);
  const commitDraft = useCallback(
    (d: Draft | null) => {
      if (!d) return;
      setDraft(null);
      const value = d.value.replace(/\s+$/, '');
      if (d.id === null) {
        if (!value) return;
        const item = {
          ...defaultsFor(d.tool),
          ...d.properties,
          id: nextId.current++,
          tool: d.tool,
          points: [{ x: d.x, y: d.y }, ...(d.tool === 'callout' ? [{ x: d.x + 160, y: d.y + 80 }] : [])],
          color: d.color,
          width: d.width,
          fontSize: d.fontSize,
          text: value,
        } as Annotation;
        commit(items, [...items, item]);
        setSelected([item.id]);
      } else {
        const existing = items.find(i => i.id === d.id);
        if (!existing) return;
        commit(
          items,
          value
            ? items.map(i => (i.id === d.id ? { ...i, ...d.properties, text: value, color: d.color, fontSize: d.fontSize } : i))
            : items.filter(i => i.id !== d.id),
        );
        if (!value) setSelected([]);
      }
    },
    [items, preferences, sessionDefaults, commit],
  );
  useImperativeHandle(
    ref,
    () => ({
      getAnnotations: () => clone(mergedAnnotations()),
      getNextStep: () => nextStep.current,
      exportRgba: () => renderCroppedRgba(frame, rect, mergedAnnotations()),
      hasAnnotations: () => mergedAnnotations().length > 0,
      undo,
      redo,
    }),
    [frame, rect, items, draft, undo, redo, preferences, sessionDefaults],
  );
  function mergedAnnotations(): Annotation[] {
    const value = draft?.value.replace(/\s+$/, '');
    return draft && value
      ? draft.id === null
        ? [
            ...items,
            {
              ...defaultsFor(draft.tool),
              ...draft.properties,
              id: nextId.current,
              tool: draft.tool,
              points: [{ x: draft.x, y: draft.y }, ...(draft.tool === 'callout' ? [{ x: draft.x + 160, y: draft.y + 80 }] : [])],
              color: draft.color,
              width: draft.width,
              fontSize: draft.fontSize,
              text: value,
            } as Annotation,
          ]
        : items.map(i =>
            i.id === draft.id ? { ...i, ...draft.properties, color: draft.color, fontSize: draft.fontSize, text: value } : i,
          )
      : draft?.id != null
        ? items.filter(i => i.id !== draft.id)
        : items;
  }
  useEffect(() => {
    onActiveChange?.(mode !== null || draft !== null);
  }, [mode, draft, onActiveChange]);
  useEffect(() => {
    saveAnnotationPreferences(preferences);
  }, [preferences]);
  useEffect(() => {
    const syncPreferences = (event: StorageEvent) => {
      if (event.key === ANNOTATION_PREFERENCES_KEY || event.key === null) setPreferences(loadAnnotationPreferences());
    };
    window.addEventListener('storage', syncPreferences);
    return () => window.removeEventListener('storage', syncPreferences);
  }, []);
  useEffect(() => {
    if (draft) {
      const timer = setTimeout(() => textarea.current?.focus(), 0);
      return () => clearTimeout(timer);
    }
  }, [draft?.id, draft?.x, draft?.y]);

  const afterDeletion = (before: Annotation[], after: Annotation[]) => {
    const settings = defaultsFor('step');
    if (!settings.stepAutoRenumber || !before.some(i => i.tool === 'step' && !after.some(a => a.id === i.id)))
      return { items: after, next: nextStep.current };
    return renumberSteps(after, settings.stepStart ?? 1);
  };
  const deleteSelected = () => {
    const ids = new Set(editable.map(i => i.id));
    const result = afterDeletion(
      items,
      items.filter(i => !ids.has(i.id)),
    );
    commit(items, result.items);
    nextStep.current = result.next;
    setSelected(selected.filter(id => !ids.has(id)));
  };
  const copy = () => {
    if (activeItems.length) clipboard.current = clone(activeItems);
  };
  const copyWithNewIds = (source: Annotation[]) => {
    const ids = new Map(source.map(i => [i.id, nextId.current++]));
    return source.map(i => ({
      ...translate(i, 12, 12),
      id: ids.get(i.id)!,
      locked: false,
      ...(i.eraserProtectedIds ? { eraserProtectedIds: i.eraserProtectedIds.map(id => ids.get(id) ?? id) } : {}),
    }));
  };
  const paste = () => {
    if (!clipboard.current.length) return;
    const copies = copyWithNewIds(clipboard.current);
    clipboard.current = clone(copies);
    commit(items, [...items, ...copies]);
    setSelected(copies.map(i => i.id));
    setMode('select');
  };
  const duplicate = () => {
    copy();
    if (activeItems.length) {
      const copies = copyWithNewIds(activeItems);
      commit(items, [...items, ...copies]);
      setSelected(copies.map(i => i.id));
    }
  };
  const arrange = (op: 'front' | 'back' | 'up' | 'down') => {
    const ids = new Set(editable.map(i => i.id));
    if (!ids.size) return;
    let result = [...items];
    if (op === 'front' || op === 'back') {
      const chosen = result.filter(i => ids.has(i.id)),
        rest = result.filter(i => !ids.has(i.id));
      result = op === 'front' ? [...rest, ...chosen] : [...chosen, ...rest];
    } else if (op === 'up') {
      for (let n = result.length - 2; n >= 0; n--)
        if (ids.has(result[n].id) && !ids.has(result[n + 1].id)) [result[n], result[n + 1]] = [result[n + 1], result[n]];
    } else {
      for (let n = 1; n < result.length; n++)
        if (ids.has(result[n].id) && !ids.has(result[n - 1].id)) [result[n], result[n - 1]] = [result[n - 1], result[n]];
    }
    commit(items, result);
  };
  const align = (axis: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom') => {
    if (editable.length < 2) return;
    const group = unionBounds(editable);
    commit(
      items,
      items.map(i => {
        if (!editable.some(a => a.id === i.id)) return i;
        const b = unionBounds([i]);
        const dx =
          axis === 'left'
            ? group.x - b.x
            : axis === 'center'
              ? group.x + group.width / 2 - b.x - b.width / 2
              : axis === 'right'
                ? group.x + group.width - b.x - b.width
                : 0;
        const dy =
          axis === 'top'
            ? group.y - b.y
            : axis === 'middle'
              ? group.y + group.height / 2 - b.y - b.height / 2
              : axis === 'bottom'
                ? group.y + group.height - b.y - b.height
                : 0;
        return translate(i, dx, dy);
      }),
    );
  };
  const patch = (tool: Tool, update: Partial<Annotation>) => {
    const safe = { ...update };
    delete safe.id;
    delete safe.tool;
    delete safe.points;
    if (preferences.remember) setPreferences(p => ({ ...p, tools: { ...p.tools, [tool]: { ...p.tools[tool], ...safe } } }));
    else setSessionDefaults(p => ({ ...p, tools: { ...p.tools, [tool]: { ...p.tools[tool], ...safe } } }));
    if (draft)
      setDraft(d =>
        d
          ? {
              ...d,
              properties: { ...d.properties, ...safe },
              ...(safe.color !== undefined ? { color: safe.color } : {}),
              ...(safe.fontSize !== undefined ? { fontSize: safe.fontSize } : {}),
            }
          : d,
      );
    else if (editable.length)
      commit(
        items,
        items.map(i => (selected.includes(i.id) && !i.locked ? { ...i, ...safe } : i)),
      );
    if (tool === 'step' && safe.stepStart !== undefined) nextStep.current = safe.stepStart;
  };
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !contextTool) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const value = { ...defaultsFor(contextTool), ...(selectedItem ?? {}), ...(draft ? { fontSize: draft.fontSize } : {}) };
      const delta = e.deltaY < 0 ? 1 : -1;
      if (contextTool === 'text' || contextTool === 'callout' || contextTool === 'watermark')
        patch(contextTool, { fontSize: clampValue((value.fontSize ?? 24) + delta, 8, 200) });
      else if (contextTool === 'step') patch(contextTool, { stepSize: clampValue((value.stepSize ?? 28) + delta * 2, 16, 160) });
      else if (contextTool === 'rect' || contextTool === 'ellipse')
        patch(contextTool, { borderWidth: clampValue((value.borderWidth ?? 4) + delta, 0, 100) });
      else if (contextTool === 'magnifier')
        patch(contextTool, { magnification: clampValue((value.magnification ?? 2) + delta * 0.25, 1, 10) });
      else if (contextTool === 'spotlight')
        patch(contextTool, { spotlightOpacity: clampValue((value.spotlightOpacity ?? 0.6) + delta * 0.05, 0, 1) });
      else if (contextTool === 'mosaic' && value.mosaicShape === 'rect')
        patch(contextTool, { strength: clampValue((value.strength ?? 12) + delta, 2, 100) });
      else patch(contextTool, { width: clampValue((value.width ?? 4) + delta, 1, 100) });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  });
  const choose = (slot: Slot) => {
    if (slot === 'gif' || slot === 'scroll') {
      hybrid?.onLive(slot);
      return;
    }
    const target: Mode = slot === 'blur' || slot === 'solid' ? 'mosaic' : slot;
    const mosaicMode = slot === 'blur' || slot === 'solid' ? slot : slot === 'mosaic' ? 'mosaic' : undefined;
    const currentMosaicMode = defaultsFor('mosaic').mosaicMode ?? 'mosaic';
    if (draft) commitDraft(draft);
    if (mosaicMode) {
      const update = { mosaicMode } as const;
      if (preferences.remember) setPreferences(p => ({ ...p, tools: { ...p.tools, mosaic: { ...p.tools.mosaic, ...update } } }));
      else setSessionDefaults(p => ({ ...p, tools: { ...p.tools, mosaic: { ...p.tools.mosaic, ...update } } }));
    }
    setMode(mode === target && (!mosaicMode || currentMosaicMode === mosaicMode) ? null : target);
    setSelected([]);
    setMenu(null);
    onToolChange?.();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.isComposing || e.keyCode === 229) return;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      const mod = e.ctrlKey || e.metaKey,
        k = e.key.toLowerCase();
      let action: (() => void) | undefined;
      if (document.querySelector('[data-hybrid-popup], .ss-precision, .ann-more-panel')) return;
      if (e.key === 'Escape' && (menu || drag.current || selected.length || mode !== null))
        action = () => {
          void invoke('screenshot_ack_escape').catch(() => {});
          if (menu) setMenu(null);
          else if (drag.current) {
            setItems(drag.current.original);
            drag.current = null;
            setDrawing(false);
            setMarquee(null);
            setGuides({});
          } else if (selected.length) setSelected([]);
          else setMode(null);
        };
      else if (mod && k === 'z') action = e.shiftKey ? redo : undo;
      else if (mod && k === 'y') action = redo;
      else if (mode && mod && k === 'a')
        action = () => {
          setSelected(items.map(i => i.id));
          setMode('select');
        };
      else if (mode && mod && k === 'c' && selected.length) action = copy;
      else if (mode && mod && k === 'v' && clipboard.current.length) action = paste;
      else if (mode && mod && k === 'd' && selected.length) action = duplicate;
      else if (mode === 'select' && selected.length && (e.key === 'Delete' || e.key === 'Backspace')) action = deleteSelected;
      else if (mode === 'select' && editable.length && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key))
        action = () => {
          const n = e.shiftKey ? 10 : 1,
            dx = e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0,
            dy = e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0;
          commit(
            items,
            items.map(i => (selected.includes(i.id) && !i.locked ? translate(i, dx, dy) : i)),
          );
        };
      if (!action && hybrid && !hybrid.busy && !mod && !e.altKey && !e.shiftKey && !e.repeat) {
        const shortcuts: Record<string, Slot> = {
          v: 'select',
          r: 'rect',
          e: 'ellipse',
          a: 'arrow',
          b: 'brush',
          h: 'highlighter',
          n: 'step',
          m: 'mosaic',
          l: 'line',
        };
        if (shortcuts[k]) action = () => choose(shortcuts[k]);
      }
      if (action) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        action();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });

  useEffect(() => {
    if (!canvas.current) return;
    const visible = draft?.id != null ? items.filter(i => i.id !== draft.id) : items;
    renderAnnotations(frame, visible, rect, canvas.current, renderWorkspace.current);
    const c = canvas.current.getContext('2d')!;
    const scale = frame.width / Math.max(1, canvas.current.clientWidth),
      selection = visible.filter(i => selected.includes(i.id));
    c.save();
    c.lineWidth = 1.5 * scale;
    c.strokeStyle = '#3b82f6';
    c.fillStyle = '#fff';
    c.setLineDash([4 * scale, 3 * scale]);
    if (mode === 'select' && selection.length) {
      const box = unionBounds(selection),
        h = handles(box, 24 * scale);
      c.strokeRect(box.x, box.y, box.width, box.height);
      c.setLineDash([]);
      if (selection.some(i => !i.locked)) {
        c.beginPath();
        c.moveTo(h.n.x, h.n.y);
        c.lineTo(h.rotate.x, h.rotate.y);
        c.stroke();
        Object.entries(h).forEach(([name, p]) => {
          c.beginPath();
          if (name === 'rotate') c.arc(p.x, p.y, 4 * scale, 0, Math.PI * 2);
          else c.rect(p.x - 4 * scale, p.y - 4 * scale, 8 * scale, 8 * scale);
          c.fill();
          c.stroke();
        });
      }
      if (selection.length === 1 && !selection[0].locked) {
        const control = controlPoint(selection[0]);
        if (control) {
          const q = rotatePoint(control, centerOf(bounds(selection[0])), selection[0].rotation ?? 0);
          c.fillStyle = '#f59e0b';
          c.beginPath();
          c.arc(q.x, q.y, 5 * scale, 0, Math.PI * 2);
          c.fill();
          c.stroke();
        }
      }
    }
    if (marquee) {
      c.setLineDash([4 * scale, 3 * scale]);
      c.strokeRect(marquee.x, marquee.y, marquee.width, marquee.height);
    }
    c.setLineDash([3 * scale, 3 * scale]);
    c.strokeStyle = '#f43f5e';
    if (guides.x !== undefined) {
      c.beginPath();
      c.moveTo(guides.x, rect.y);
      c.lineTo(guides.x, rect.y + rect.height);
      c.stroke();
    }
    if (guides.y !== undefined) {
      c.beginPath();
      c.moveTo(rect.x, guides.y);
      c.lineTo(rect.x + rect.width, guides.y);
      c.stroke();
    }
    c.restore();
  }, [frame, items, rect, selected, mode, draft?.id, marquee, guides]);

  const point = (e: { clientX: number; clientY: number; currentTarget: HTMLCanvasElement }): Point => {
    const b = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - b.left) * frame.width) / Math.max(1, b.width),
      y: ((e.clientY - b.top) * frame.height) / Math.max(1, b.height),
    };
  };
  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || !mode) return;
    e.preventDefault();
    e.stopPropagation();
    const p = point(e),
      inside = pointInRect(p, rect),
      scale = frame.width / Math.max(1, e.currentTarget.clientWidth);
    if (draft) {
      if (inside) commitDraft(draft);
      return;
    }
    if (inside) setMenu(null);
    if (mode === 'select') {
      const box = unionBounds(activeItems),
        hs = handles(box, 24 * scale);
      const control = selectedItem && !selectedItem.locked ? controlPoint(selectedItem) : null;
      const controlOnScreen =
        control && selectedItem ? rotatePoint(control, centerOf(bounds(selectedItem)), selectedItem.rotation ?? 0) : null;
      if (controlOnScreen && selectedItem && Math.hypot(p.x - controlOnScreen.x, p.y - controlOnScreen.y) <= 9 * scale) {
        drag.current = { action: 'control', start: p, original: clone(items), ids: [selectedItem.id], id: selectedItem.id };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      const handle = editable.length
        ? (Object.entries(hs) as [Handle, Point][]).find(([, q]) => Math.hypot(p.x - q.x, p.y - q.y) <= 9 * scale)?.[0]
        : undefined;
      if (handle)
        drag.current = {
          action: handle === 'rotate' ? 'rotate' : 'resize',
          start: p,
          original: clone(items),
          ids: editable.map(i => i.id),
          box: unionBounds(editable),
          handle,
        };
      else {
        if (!inside) return;
        const hit = [...items].reverse().find(i => hitAnnotation(i, p, rect));
        if (hit) {
          const ids =
            e.shiftKey || e.ctrlKey || e.metaKey
              ? selected.includes(hit.id)
                ? selected.filter(id => id !== hit.id)
                : [...selected, hit.id]
              : selected.includes(hit.id)
                ? selected
                : [hit.id];
          setSelected(ids);
          if (ids.includes(hit.id) && !hit.locked)
            drag.current = {
              action: 'move',
              start: p,
              original: clone(items),
              ids: ids.filter(id => !items.find(i => i.id === id)?.locked),
              box: unionBounds(items.filter(i => ids.includes(i.id) && !i.locked)),
            };
        } else {
          if (!e.shiftKey && !e.ctrlKey && !e.metaKey) setSelected([]);
          drag.current = {
            action: 'marquee',
            start: p,
            original: clone(items),
            ids: selected,
            additive: e.shiftKey || e.ctrlKey || e.metaKey,
          };
          setMarquee({ x: p.x, y: p.y, width: 0, height: 0 });
        }
      }
      if (drag.current) e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (!inside) return;
    const defaults = defaultsFor(mode);
    if (mode === 'text') {
      setDraft({
        id: null,
        x: p.x,
        y: p.y,
        value: '',
        color: defaults.color ?? '#ef4444',
        width: defaults.width ?? 4,
        fontSize: defaults.fontSize ?? 24,
        tool: 'text',
      });
      return;
    }
    if (mode === 'eraser' && defaults.eraserMode === 'whole') {
      drag.current = { action: 'erase', start: p, original: clone(items), ids: [] };
      const hit = [...items].reverse().find(i => !i.locked && hitAnnotation(i, p, rect));
      if (hit) setItems(items.filter(i => i.id !== hit.id));
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    const item = {
      ...defaults,
      id: nextId.current++,
      tool: mode,
      points: [p, p],
      color: defaults.color ?? '#ef4444',
      width: defaults.width ?? 4,
      ...(mode === 'step' ? { number: availableStepNumber(items, nextStep.current ?? defaults.stepStart ?? 1) } : {}),
      ...(mode === 'eraser' ? { eraserProtectedIds: items.filter(i => i.locked).map(i => i.id), smoothing: false } : {}),
    } as Annotation;
    drag.current = { action: 'draw', start: p, original: clone(items), ids: [item.id], id: item.id };
    setDrawing(true);
    setItems([...items, item]);
    setSelected([]);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    const raw = point(e);
    let p =
      (d.action === 'draw' && mode !== 'eraser') || d.action === 'marquee' || d.action === 'move' ? clampPointToRect(raw, rect) : raw;
    if (d.action === 'control') {
      setItems(
        d.original.map(i => {
          if (i.id !== d.id) return i;
          const q = rotatePoint(p, centerOf(bounds(i)), -(i.rotation ?? 0)),
            points = [...i.points];
          points[i.tool === 'step' ? 1 : 2] = q;
          return { ...i, points };
        }),
      );
      return;
    }
    if (d.action === 'erase') {
      const previous = d.last ?? d.start;
      const segment = clipSegmentToRect(previous, raw, rect);
      d.last = raw;
      if (!segment) return;
      const [from, to] = segment;
      const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 4));
      setItems(old => {
        let remaining = old;
        for (let n = pointInRect(previous, rect) ? 1 : 0; n <= steps; n++) {
          const sample = { x: from.x + ((to.x - from.x) * n) / steps, y: from.y + ((to.y - from.y) * n) / steps };
          const hit = [...remaining].reverse().find(i => !i.locked && hitAnnotation(i, sample, rect));
          if (hit) remaining = remaining.filter(i => i.id !== hit.id);
        }
        return remaining;
      });
      return;
    }
    if (d.action === 'marquee') {
      const b = {
        x: Math.min(p.x, d.start.x),
        y: Math.min(p.y, d.start.y),
        width: Math.abs(p.x - d.start.x),
        height: Math.abs(p.y - d.start.y),
      };
      setMarquee(b);
      const found = items
        .filter(i => {
          const q = unionBounds([i]);
          return q.x <= b.x + b.width && q.x + q.width >= b.x && q.y <= b.y + b.height && q.y + q.height >= b.y;
        })
        .map(i => i.id);
      setSelected([...new Set([...(d.additive ? d.ids : []), ...found])]);
      return;
    }
    if (d.action === 'draw') {
      if (mode === 'eraser') d.last = raw;
      if (e.shiftKey && (mode === 'rect' || mode === 'ellipse')) {
        const dx = p.x - d.start.x,
          dy = p.y - d.start.y,
          side = Math.max(Math.abs(dx), Math.abs(dy));
        p = { x: d.start.x + Math.sign(dx || 1) * side, y: d.start.y + Math.sign(dy || 1) * side };
      }
      if (e.shiftKey && (mode === 'arrow' || mode === 'line')) {
        const dx = p.x - d.start.x,
          dy = p.y - d.start.y,
          angle = (Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI) / 4,
          len = Math.hypot(dx, dy);
        p = { x: d.start.x + Math.cos(angle) * len, y: d.start.y + Math.sin(angle) * len };
      }
      setItems(old =>
        old.map(i =>
          i.id !== d.id
            ? i
            : {
                ...i,
                points:
                  ['brush', 'highlighter', 'eraser'].includes(i.tool) || (i.tool === 'mosaic' && i.mosaicShape !== 'rect')
                    ? [...i.points, p]
                    : [d.start, p],
              },
        ),
      );
      return;
    }
    if (!d.box) return;
    let dx = p.x - d.start.x,
      dy = p.y - d.start.y;
    if (d.action === 'move') {
      const threshold = (5 * frame.width) / Math.max(1, e.currentTarget.clientWidth),
        b = d.box,
        others = d.original.filter(i => !d.ids.includes(i.id)).map(i => unionBounds([i]));
      const targetsX = [
          rect.x,
          rect.x + rect.width / 2,
          rect.x + rect.width,
          ...others.flatMap(q => [q.x, q.x + q.width / 2, q.x + q.width]),
        ],
        targetsY = [
          rect.y,
          rect.y + rect.height / 2,
          rect.y + rect.height,
          ...others.flatMap(q => [q.y, q.y + q.height / 2, q.y + q.height]),
        ];
      let bestX = threshold,
        bestY = threshold,
        gx: number | undefined,
        gy: number | undefined,
        adjustX = 0,
        adjustY = 0;
      for (const a of [b.x + dx, b.x + b.width / 2 + dx, b.x + b.width + dx])
        for (const t of targetsX)
          if (Math.abs(t - a) < bestX) {
            bestX = Math.abs(t - a);
            adjustX = t - a;
            gx = t;
          }
      for (const a of [b.y + dy, b.y + b.height / 2 + dy, b.y + b.height + dy])
        for (const t of targetsY)
          if (Math.abs(t - a) < bestY) {
            bestY = Math.abs(t - a);
            adjustY = t - a;
            gy = t;
          }
      dx += adjustX;
      dy += adjustY;
      setGuides({ x: gx, y: gy });
      setItems(d.original.map(i => (d.ids.includes(i.id) ? translate(i, dx, dy) : i)));
    } else if (d.action === 'resize') {
      const target = resizeBounds(d.box, d.handle!, dx, dy, e.shiftKey);
      setItems(d.original.map(i => (d.ids.includes(i.id) ? scaleItem(i, d.box!, target) : i)));
    } else {
      const center = centerOf(d.box),
        angle =
          ((Math.atan2(p.y - center.y, p.x - center.x) - Math.atan2(d.start.y - center.y, d.start.x - center.x)) * 180) / Math.PI,
        degrees = e.shiftKey ? Math.round(angle / 15) * 15 : angle;
      setItems(
        d.original.map(i => {
          if (!d.ids.includes(i.id)) return i;
          const oldCenter = centerOf(bounds(i)),
            newCenter = rotatePoint(oldCenter, center, degrees);
          return { ...translate(i, newCenter.x - oldCenter.x, newCenter.y - oldCenter.y), rotation: (i.rotation ?? 0) + degrees };
        }),
      );
    }
  };
  const end = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    if (e.type !== 'pointercancel' && (d.action === 'erase' || (d.action === 'draw' && mode === 'eraser'))) {
      const raw = point(e),
        last = d.last ?? d.start;
      if (raw.x !== last.x || raw.y !== last.y) flushSync(() => move(e));
    }
    const finalItems = itemsRef.current;
    drag.current = null;
    setDrawing(false);
    setMarquee(null);
    setGuides({});
    if (e.type === 'pointercancel') {
      setItems(d.original);
      return;
    }
    if (d.action === 'draw' && mode === 'callout') {
      const item = items.find(i => i.id === d.id);
      if (item?.points[0])
        setDraft({
          id: item.id,
          x: item.points[0].x,
          y: item.points[0].y,
          value: item.text ?? '',
          color: item.color,
          width: item.width,
          fontSize: annotationFontSize(item),
          tool: 'callout',
        });
    }
    if (d.action !== 'marquee') {
      const deletion = d.action === 'erase' ? afterDeletion(d.original, finalItems) : null;
      const result = deletion?.items ?? finalItems;
      if (!equal(result, d.original)) {
        const snapshot = { items: d.original, nextStep: nextStep.current };
        setPast(p => [...p.slice(-99), snapshot]);
        setFuture([]);
        if (d.action === 'draw') {
          const step = result.find(i => i.id === d.id && i.tool === 'step');
          if (step) nextStep.current = nextStepAfterPlacement(step);
        }
        if (deletion) nextStep.current = deletion.next;
      }
      if (result !== finalItems) setItems(result);
    }
  };
  const editText = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (mode !== 'select') return;
    e.stopPropagation();
    const p = point(e);
    if (!pointInRect(p, rect)) return;
    const item = [...items].reverse().find(i => (i.tool === 'text' || i.tool === 'callout') && !i.locked && hitAnnotation(i, p, rect));
    if (item?.points[0]) {
      setSelected([item.id]);
      setDraft({
        id: item.id,
        x: item.points[0].x,
        y: item.points[0].y,
        value: item.text ?? '',
        color: item.color,
        width: item.width,
        fontSize: annotationFontSize(item),
        tool: item.tool as 'text' | 'callout',
      });
    }
  };
  const openMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!mode) return;
    e.preventDefault();
    e.stopPropagation();
    const p = point(e);
    if (!pointInRect(p, rect)) return;
    document.dispatchEvent(new CustomEvent('hybrid-popup-open'));
    const hit = [...items].reverse().find(i => hitAnnotation(i, p, rect));
    if (hit && !selected.includes(hit.id)) setSelected([hit.id]);
    if (hit) setMode('select');
    const parent = e.currentTarget.parentElement?.getBoundingClientRect();
    setMenu({ x: e.clientX - (parent?.left ?? 0), y: e.clientY - (parent?.top ?? 0) });
  };
  const menuAction = (fn: () => void) => {
    fn();
    setMenu(null);
  };
  const toolButton = ([value, label]: (typeof toolLabels)[number]) => (
    <button
      key={label}
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={mode === value}
      className={`ann-btn${mode === value ? ' active' : ''}`}
      onClick={() => {
        if (draft) commitDraft(draft);
        setMode(mode === value && value !== null ? null : value);
        setSelected([]);
        setMenu(null);
        onToolChange?.();
      }}
    >
      <ToolIcon name={value ?? 'crop'} />
    </button>
  );
  const propValue = contextTool
    ? {
        ...defaultsFor(contextTool),
        ...(selectedItem ?? {}),
        ...(draft ? { ...draft.properties, color: draft.color, fontSize: draft.fontSize } : {}),
      }
    : {};
  const properties = contextTool && (
    <AnnotationProperties
      key={pinWidth !== undefined ? contextTool : undefined}
      tool={contextTool}
      floating={Boolean(hybrid)}
      pinWidth={pinWidth}
      value={propValue}
      onChange={value => patch(contextTool, value)}
      remember={preferences.remember}
      onRememberChange={remember => {
        if (remember) setPreferences({ remember: true, tools: sessionDefaults.tools });
        else {
          setSessionDefaults(p => ({ ...p, tools: preferences.tools }));
          setPreferences({ remember: false, tools: {} });
        }
      }}
      onReset={() => {
        const value = getToolDefaults(contextTool);
        patch(contextTool, value);
      }}
      onStepReset={() => {
        nextStep.current = defaultsFor('step').stepStart ?? 1;
      }}
      onStepRenumber={() => {
        const result = renumberSteps(items, defaultsFor('step').stepStart ?? 1);
        commit(items, result.items);
        nextStep.current = result.next;
      }}
    />
  );
  const toolbar = (
    <div
      className="ann-bar"
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      {toolLabels.filter(t => primary.includes(t[0])).map(toolButton)}
      <div className="ann-options">
        {properties || (pinWidth !== undefined && <span className="ann-options-hint">选择上方工具开始标注</span>)}
      </div>
    </div>
  );
  const historyButtons = (
    <>
      <span className="ann-sep" />
      <button type="button" className="ann-btn" aria-label="撤销" title="撤销 (Ctrl+Z)" disabled={!past.length} onClick={undo}>
        <ToolIcon name="undo" />
      </button>
      <button type="button" className="ann-btn" aria-label="重做" title="重做 (Ctrl+Y)" disabled={!future.length} onClick={redo}>
        <ToolIcon name="redo" />
      </button>
      <button
        type="button"
        className="ann-btn"
        aria-label="清除所有标注"
        title="清除所有标注"
        disabled={!items.length}
        onClick={() => {
          commit(items, []);
          setSelected([]);
        }}
      >
        <ToolIcon name="clear" />
      </button>
    </>
  );
  const moreTools = (
    <div className="ann-more-tools" role="group" aria-label="更多标注工具" onPointerDown={e => e.stopPropagation()}>
      {toolLabels.filter(t => !primary.includes(t[0])).map(toolButton)}
      {historyButtons}
    </div>
  );
  const hybridToolbar = hybrid && (
    <div
      className={`ann-bar${drawing ? ' ann-bar--drawing' : ''}`}
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <HybridTools
        mode={mode}
        mosaicMode={defaultsFor('mosaic').mosaicMode}
        onChoose={choose}
        onLive={hybrid.onLive}
        onCustomize={hybrid.onCustomize}
        busy={hybrid.busy}
        work={hybrid.work}
      />
      {historyButtons}
    </div>
  );
  const canvasEl = canvas.current,
    sx = canvasEl && frame.width ? canvasEl.clientWidth / frame.width : 1,
    sy = canvasEl && frame.height ? canvasEl.clientHeight / frame.height : 1;
  const fontPx = (draft?.fontSize ?? 18) * sy,
    lines = draft?.value.split('\n') ?? [''];
  return (
    <>
      <canvas
        ref={canvas}
        tabIndex={-1}
        onPointerDownCapture={e => {
          if (e.button !== 0 || !mode || document.activeElement === textarea.current) return;
          const target = e.currentTarget;
          // Commit pending numeric fields before the drawing handler reads the tool defaults.
          if (document.activeElement?.closest('.ann-properties')) flushSync(() => target.focus({ preventScroll: true }));
          else target.focus({ preventScroll: true });
        }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={editText}
        onContextMenu={openMenu}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          touchAction: 'none',
          pointerEvents: mode ? 'auto' : 'none',
          cursor: mode === 'select' ? 'default' : mode === 'text' ? 'text' : 'crosshair',
        }}
      />
      {draft && (
        <textarea
          ref={textarea}
          className="ann-text-box"
          aria-label="输入标注文字"
          placeholder="输入文字… (Ctrl+Enter 确认)"
          value={draft.value}
          rows={Math.max(1, lines.length)}
          style={{
            left: `${(draft.x / Math.max(1, frame.width)) * 100}%`,
            top: `${(draft.y / Math.max(1, frame.height)) * 100}%`,
            color: draft.color,
            fontSize: `${fontPx}px`,
            width: `${Math.max(110, Math.max(8, ...lines.map(l => l.length + 2)) * fontPx * 0.68)}px`,
            maxWidth: `${Math.max(120, (rect.x + rect.width - draft.x) * sx)}px`,
          }}
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.stopPropagation()}
          onChange={e => setDraft({ ...draft, value: e.target.value })}
          onBlur={e => {
            if (
              e.relatedTarget instanceof Element &&
              e.relatedTarget.closest('.ann-bar, .ann-more-tools, .ann-properties, .floating-properties, [data-hybrid-popup]')
            )
              return;
            commitDraft(draft);
          }}
          onKeyDown={e => {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              void invoke('screenshot_ack_escape').catch(() => {});
              setDraft(null);
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              commitDraft(draft);
            }
          }}
        />
      )}
      {menu && (
        <div
          role="menu"
          onContextMenu={e => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          style={{
            position: 'absolute',
            left: Math.max(0, Math.min(menu.x, (canvasEl?.clientWidth ?? 300) - 170)),
            top: Math.max(0, Math.min(menu.y, (canvasEl?.clientHeight ?? 400) - 300)),
            zIndex: 20,
          }}
          className="annotation-menu"
        >
          {(
            [
              ['复制', copy, !activeItems.length],
              ['粘贴', paste, !clipboard.current.length],
              ['复制并偏移', duplicate, !activeItems.length],
              ['删除', deleteSelected, !editable.length],
              ['置顶', () => arrange('front'), !editable.length],
              ['上移一层', () => arrange('up'), !editable.length],
              ['下移一层', () => arrange('down'), !editable.length],
              ['置底', () => arrange('back'), !editable.length],
              ['左对齐', () => align('left'), editable.length < 2],
              ['水平居中', () => align('center'), editable.length < 2],
              ['右对齐', () => align('right'), editable.length < 2],
              ['顶部对齐', () => align('top'), editable.length < 2],
              ['垂直居中', () => align('middle'), editable.length < 2],
              ['底部对齐', () => align('bottom'), editable.length < 2],
              [
                activeItems.every(i => i.locked) ? '解锁' : '锁定',
                () =>
                  commit(
                    items,
                    items.map(i => (selected.includes(i.id) ? { ...i, locked: !activeItems.every(a => a.locked) } : i)),
                  ),
                !activeItems.length,
              ],
              [
                '清除全部',
                () => {
                  commit(items, []);
                  setSelected([]);
                },
                !items.length,
              ],
            ] as [string, () => void, boolean][]
          ).map(([label, action, disabled]) => (
            <button role="menuitem" type="button" key={label} disabled={disabled} onClick={() => menuAction(action)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {hybrid ? (
        <>
          {toolbarHost && createPortal(hybridToolbar, toolbarHost)}
          <FloatingProperties toolbar={hybrid.toolbar} work={hybrid.work} selection={hybrid.selection} drawing={drawing} tool={contextTool}>
            {properties}
          </FloatingProperties>
        </>
      ) : toolbarHost ? (
        createPortal(
          <div className="ann-standalone">
            {toolbar}
            {moreTools}
          </div>,
          toolbarHost,
        )
      ) : toolbarHost === undefined ? (
        <div className="ann-standalone" style={{ position: 'absolute', left: 0, bottom: 0 }}>
          {toolbar}
          {moreTools}
        </div>
      ) : null}
    </>
  );
});
