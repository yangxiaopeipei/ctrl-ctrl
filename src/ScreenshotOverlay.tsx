import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, type Config } from './api';
import { useFonts, useTheme } from './ui';
import { AnnotationEditor, type AnnotationEditorHandle } from './screenshot/AnnotationEditor';
import { clamp, contains, formatColor, intersect, monitorAt, normalize, placeMagnifier, placeTip, placeToolbar, snapPoint, snapSelection, within, type Monitor, type Point, type Rect } from './screenshot/geometry';
import './screenshot/overlay.css';

const ActIco = ({ children }: { children: ReactNode }) => (
  <svg className="ss-act-ico" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

type Intent = 'capture' | 'ocr' | 'translate' | 'scroll' | 'gif' | 'color';
type Finish = 'copy' | 'save' | 'save_as' | 'pin' | 'ocr' | 'translate';
interface Session { id: number; origin_x: number; origin_y: number; width: number; height: number; cursor_x: number; cursor_y: number; monitors: Monitor[]; windows: Rect[]; intent: Intent }
type Drag = { kind: string; start: Point; original: Rect | null; moved: boolean };
interface PixelBuffer { data: Uint8ClampedArray; width: number; height: number }
const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export default function ScreenshotOverlay() {
  const [config, setConfig] = useState<Config | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [cursor, setCursor] = useState<Point>({ x: 0, y: 0 });
  const [hoverIndex, setHoverIndex] = useState(0);
  const [uiaRects, setUiaRects] = useState<Rect[]>([]);
  const [snapGuide, setSnapGuide] = useState<{ x: number | null; y: number | null }>({ x: null, y: null });
  const [guides, setGuides] = useState(false);
  const [colorFormat, setColorFormat] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [annotationActive, setAnnotationActive] = useState(false);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [editingSize, setEditingSize] = useState(false);
  const [sizeText, setSizeText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [toolbarSize, setToolbarSize] = useState({ width: 600, height: 100 });
  const overlayRef = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const visibleCanvas = useRef<HTMLCanvasElement>(null);
  const pixelsRef = useRef<PixelBuffer | null>(null);
  const magnifier = useRef<HTMLCanvasElement>(null);
  const editor = useRef<AnnotationEditorHandle>(null);
  const drag = useRef<Drag | null>(null);
  const generation = useRef(0);
  const sessionRef = useRef<Session | null>(null);
  const selectionRef = useRef<Rect | null>(null);
  const cursorRef = useRef<Point>({ x: 0, y: 0 });
  const busyRef = useRef(false);
  const shiftUsed = useRef(false);
  const hitInFlightRef = useRef(false);
  const pendingHitRef = useRef<{ sid: number; x: number; y: number } | null>(null);
  const warmRetryTimerRef = useRef<number | null>(null);
  const warmedWindowsRef = useRef<Set<string>>(new Set());
  const hierarchyAnchorRef = useRef<Point | null>(null);
  sessionRef.current = session;
  selectionRef.current = selection;
  cursorRef.current = cursor;
  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const clearWarmRetry = useCallback(() => {
    if (warmRetryTimerRef.current !== null) {
      window.clearTimeout(warmRetryTimerRef.current);
      warmRetryTimerRef.current = null;
    }
  }, []);

  const pumpHitTest = useCallback(() => {
    if (hitInFlightRef.current) return;
    const next = pendingHitRef.current;
    if (!next) return;
    pendingHitRef.current = null;
    if (sessionRef.current?.id !== next.sid || selectionRef.current || drag.current) return;
    hitInFlightRef.current = true;
    void invoke<Rect[]>('screenshot_hit_test', { sessionId: next.sid, x: next.x, y: next.y })
      .then(rects => {
        if (sessionRef.current?.id !== next.sid) return;
        setUiaRects(rects);
        // Chromium / Electron activate full accessibility trees asynchronously on the first probe.
        // If only the whole window came back on a newly hovered window, schedule one automatic re-probe.
        if (rects.length === 1 && !selectionRef.current && !drag.current) {
          const w = rects[0];
          const key = `${w.x},${w.y},${w.width},${w.height}`;
          if (!warmedWindowsRef.current.has(key)) {
            warmedWindowsRef.current.add(key);
            clearWarmRetry();
            warmRetryTimerRef.current = window.setTimeout(() => {
              warmRetryTimerRef.current = null;
              if (sessionRef.current?.id !== next.sid || selectionRef.current || drag.current) return;
              const cur = cursorRef.current;
              if (contains(w, cur)) {
                pendingHitRef.current = { sid: next.sid, x: cur.x, y: cur.y };
                pumpHitTest();
              }
            }, 150);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        hitInFlightRef.current = false;
        if (pendingHitRef.current && sessionRef.current?.id === pendingHitRef.current.sid) {
          pumpHitTest();
        }
      });
  }, [clearWarmRetry]);

  const scheduleHitTest = useCallback((sid: number, x: number, y: number) => {
    pendingHitRef.current = { sid, x, y };
    pumpHitTest();
  }, [pumpHitTest]);

  useEffect(() => {
    const loadCfg = () => { api.getConfig().then(setConfig).catch(() => {}); };
    loadCfg();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen('config-changed', loadCfg).then(fn => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let alive = true;
    let eventSerial = 0;
    let latestId = 0;
    const start = async (payload: Session) => {
      if (!alive || payload.id <= latestId) return;
      latestId = payload.id;
      const initCursor = { x: payload.cursor_x, y: payload.cursor_y };
      cursorRef.current = initCursor;
      setCursor(initCursor);
      const token = ++generation.current;
      sessionRef.current = payload;
      selectionRef.current = null;
      pixelsRef.current = null;
      drag.current = null;
      pendingHitRef.current = null;
      warmedWindowsRef.current.clear();
      hierarchyAnchorRef.current = null;
      clearWarmRetry();
      setSession(payload);
      setFrameReady(false);
      setSelection(null);
      setUiaRects([]);
      setSnapGuide({ x: null, y: null });
      setGuides(false);
      setError('');
      setBusy(false);
      busyRef.current = false;
      setAnnotationActive(false);
      setEditingSize(false);
      setHoverIndex(0);
      setViewport({ width: window.innerWidth, height: window.innerHeight });

      // Start probing the element under the initial cursor in parallel with frame transfer.
      if (payload.intent !== 'color') {
        scheduleHitTest(payload.id, payload.cursor_x, payload.cursor_y);
      }

      const fail = () => {
        if (token === generation.current) {
          generation.current++;
          sessionRef.current = null;
          pixelsRef.current = null;
          setSession(null);
          setFrameReady(false);
          setSelection(null);
          void invoke('screenshot_cancel', { sessionId: payload.id }).catch(() => {});
        }
      };

      try {
        const bytes = await invoke<ArrayBuffer>('screenshot_frame', { sessionId: payload.id });
        if (!alive || token !== generation.current) return;
        const pixels = new Uint8ClampedArray(bytes);
        if (pixels.length !== payload.width * payload.height * 4) throw new Error('Invalid screenshot frame');
        const canvas = visibleCanvas.current;
        if (!canvas) throw new Error('Canvas unavailable');
        if (canvas.width !== payload.width) canvas.width = payload.width;
        if (canvas.height !== payload.height) canvas.height = payload.height;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) throw new Error('Canvas unavailable');
        ctx.putImageData(new ImageData(pixels, payload.width, payload.height), 0, 0);
        pixelsRef.current = { data: pixels, width: payload.width, height: payload.height };
        setViewport({ width: window.innerWidth, height: window.innerHeight });
        setFrameReady(true);

        // Wait two animation frames while the overlay HWND is DWM-cloaked so React commits
        // frameReady=true and WebView2's GPU compositor presents the fresh frame before uncloak.
        await new Promise<void>(resolve => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(done, 80);
          requestAnimationFrame(() => requestAnimationFrame(done));
        });
        if (!alive || token !== generation.current) return;
        await invoke('screenshot_ready', { sessionId: payload.id });
        if (!alive || token !== generation.current) return;
        setViewport({ width: window.innerWidth, height: window.innerHeight });
        overlayRef.current?.focus();
      } catch {
        fail();
      }
    };
    let disposeAbort: (() => void) | undefined;
    void listen<number | null>('screenshot-abort', ({ payload }) => {
      if (!alive) return;
      if (payload != null && sessionRef.current && sessionRef.current.id !== payload) return;
      generation.current++;
      sessionRef.current = null;
      pixelsRef.current = null;
      drag.current = null;
      busyRef.current = false;
      clearWarmRetry();
      setSession(null);
      setFrameReady(false);
      setSelection(null);
      setDragging(false);
      setAnnotationActive(false);
      setEditingSize(false);
      setBusy(false);
    }).then(unlisten => {
      if (!alive) unlisten();
      else disposeAbort = unlisten;
    }).catch(() => {});
    void listen<Session>('screenshot-start', ({ payload }) => { eventSerial++; void start(payload); }).then(async unlisten => {
      if (!alive) { unlisten(); return; }
      dispose = unlisten;
      const serial = eventSerial;
      try {
        const pending = await invoke<Session | null>('screenshot_pending');
        if (alive && pending && serial === eventSerial) void start(pending);
      } catch (e) { if (alive) setError(String(e)); }
    }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; generation.current++; clearWarmRetry(); dispose?.(); disposeAbort?.(); };
  }, [clearWarmRetry, scheduleHitTest]);

  useEffect(() => {
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!element) return;
    const measure = () => setToolbarSize({ width: element.offsetWidth, height: element.offsetHeight });
    measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [selection, dragging, toolbarHost]);

  const finish = useCallback(async (mode: Finish, rect: Rect, composite = true) => {
    const current = sessionRef.current;
    if (!current || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const rgba = composite && editor.current?.hasAnnotations() ? editor.current.exportRgba() : undefined;
      if (rgba) await invoke('screenshot_stage', rgba, { headers: { 'x-session-id': String(current.id) } });
      const result = await invoke<string | null>('screenshot_finish', { sessionId: current.id, rect, mode });
      if (sessionRef.current?.id !== current.id) return;
      if (mode === 'save_as' && result === null) return;
      generation.current++; sessionRef.current = null; pixelsRef.current = null; clearWarmRetry();
      setSession(null); setFrameReady(false); setSelection(null);
    } catch (e) { if (sessionRef.current?.id === current.id) setError(String(e)); }
    finally { if (sessionRef.current?.id === current.id || !sessionRef.current) { busyRef.current = false; setBusy(false); } }
  }, [clearWarmRetry]);

  const startLive = useCallback(async (kind: 'scroll' | 'gif', rect: Rect) => {
    const current = sessionRef.current;
    if (!current || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const cmd = kind === 'scroll' ? 'screenshot_start_scroll' : 'screenshot_start_gif';
      await invoke(cmd, kind === 'gif' ? { sessionId: current.id, rect, fps: 12 } : { sessionId: current.id, rect });
      if (sessionRef.current?.id !== current.id) return;
      generation.current++; sessionRef.current = null; pixelsRef.current = null; clearWarmRetry();
      setSession(null); setFrameReady(false); setSelection(null);
    } catch (e) { if (sessionRef.current?.id === current.id) setError(String(e)); }
    finally { if (sessionRef.current?.id === current.id || !sessionRef.current) { busyRef.current = false; setBusy(false); } }
  }, [clearWarmRetry]);

  const pickColor = useCallback((text: string) => {
    const current = sessionRef.current;
    if (!current || !text || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    void invoke('screenshot_copy_color', { sessionId: current.id, color: text })
      .then(() => {
        if (sessionRef.current?.id === current.id) {
          generation.current++;
          sessionRef.current = null;
          pixelsRef.current = null;
          clearWarmRetry();
          setSession(null);
          setFrameReady(false);
          setSelection(null);
        }
      })
      .catch(err => {
        if (sessionRef.current?.id === current.id) setError(String(err));
      })
      .finally(() => {
        if (sessionRef.current?.id === current.id || !sessionRef.current) {
          busyRef.current = false;
          setBusy(false);
        }
      });
  }, [clearWarmRetry]);

  const cancel = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || busyRef.current) return;
    try {
      await invoke('screenshot_cancel', { sessionId: current.id });
    } catch {
      // Backend already hides stale/expired sessions; always release local overlay state.
    }
    if (sessionRef.current?.id === current.id) {
      generation.current++; sessionRef.current = null; pixelsRef.current = null; clearWarmRetry();
      setSession(null); setFrameReady(false); setSelection(null);
    }
  }, [clearWarmRetry]);

  const relative = useCallback((x: number, y: number): Point => ({ x: clamp(Math.floor(x * (session?.width ?? 1) / Math.max(1, viewport.width)), 0, (session?.width ?? 1) - 1), y: clamp(Math.floor(y * (session?.height ?? 1) / Math.max(1, viewport.height)), 0, (session?.height ?? 1) - 1) }), [session, viewport]);
  const dragPoint = useCallback((x: number, y: number): Point => ({ x: clamp(Math.round(x * (session?.width ?? 1) / Math.max(1, viewport.width)), 0, session?.width ?? 1), y: clamp(Math.round(y * (session?.height ?? 1) / Math.max(1, viewport.height)), 0, session?.height ?? 1) }), [session, viewport]);
  const bounds: Rect = { x: 0, y: 0, width: session?.width ?? 1, height: session?.height ?? 1 };
  const monitors = (session?.monitors ?? []).map(m => ({ ...m, x: m.x - (session?.origin_x ?? 0), y: m.y - (session?.origin_y ?? 0), work_x: m.work_x - (session?.origin_x ?? 0), work_y: m.work_y - (session?.origin_y ?? 0) }));
  const windows = (session?.windows ?? []).map(w => intersect({ ...w, x: w.x - (session?.origin_x ?? 0), y: w.y - (session?.origin_y ?? 0) }, bounds)).filter((w): w is Rect => w !== null);
  const snapTargets = [...monitors.flatMap(m => [m, { x: m.work_x, y: m.work_y, width: m.work_w, height: m.work_h }]), ...windows, ...uiaRects];
  const rawCandidates = [
    ...uiaRects.filter(r => contains(r, cursor)),
    ...windows.filter(w => contains(w, cursor)),
    monitorAt(cursor, monitors) ?? bounds,
  ];
  const candidates: Rect[] = [];
  for (const r of rawCandidates) {
    const clipped = intersect(r, bounds);
    if (!clipped) continue;
    if (!candidates.some(c => Math.abs(c.x - clipped.x) <= 2 && Math.abs(c.y - clipped.y) <= 2 && Math.abs(c.width - clipped.width) <= 4 && Math.abs(c.height - clipped.height) <= 4)) {
      candidates.push(clipped);
    }
  }
  const safeCandidates = candidates.length ? candidates : [bounds];
  const candidateIdx = ((hoverIndex % safeCandidates.length) + safeCandidates.length) % safeCandidates.length;
  const hovered = safeCandidates[candidateIdx];
  const sx = viewport.width / bounds.width, sy = viewport.height / bounds.height;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const activeMonitor = monitorAt(selection ? { x: selection.x + selection.width / 2, y: selection.y + selection.height / 2 } : cursor, monitors);
  const work = activeMonitor ? { x: activeMonitor.work_x * sx, y: activeMonitor.work_y * sy, width: activeMonitor.work_w * sx, height: activeMonitor.work_h * sy } : { x: 0, y: 0, width: viewport.width, height: viewport.height };
  // CSS pixels already account for the WebView's DPI. Keep controls readable on every monitor.
  const selectLast = () => {
    const id = session?.id;
    void invoke<Rect | null>('screenshot_last_rect').then(r => {
      if (sessionRef.current?.id !== id || selectionRef.current || drag.current) return;
      if (r) { setError(''); setSelection(within(r, bounds)); setAnnotationActive(false); }
      else setError('暂无上次截图区域');
    }).catch(err => { if (sessionRef.current?.id === id) setError(String(err)); });
  };
  const isColorPick = session?.intent === 'color';
  const displayRect = selection ?? hovered;
  const magMonitor = monitorAt(cursor, monitors);
  const magScale = clamp((magMonitor?.scale_factor ?? dpr) / dpr, 1, 1.5);
  const magBounds = magMonitor ? { x: magMonitor.x * sx, y: magMonitor.y * sy, width: magMonitor.width * sx, height: magMonitor.height * sy } : { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const magPos = placeMagnifier(
    { x: cursor.x * sx, y: cursor.y * sy },
    (isColorPick ? 214 : 192) * magScale,
    (isColorPick ? 344 : 260) * magScale,
    magBounds,
  );

  // O(1) pixel lookup directly from the decoded RGBA buffer (no GPU canvas readback stall).
  const pxBuf = frameReady ? pixelsRef.current : null;
  let color: [number, number, number] | null = null;
  if (pxBuf && cursor.x >= 0 && cursor.y >= 0 && cursor.x < pxBuf.width && cursor.y < pxBuf.height) {
    const off = (cursor.y * pxBuf.width + cursor.x) * 4;
    color = [pxBuf.data[off], pxBuf.data[off + 1], pxBuf.data[off + 2]];
  }
  const colorFormats: [string, string][] = color
    ? [
        ['HEX', formatColor(color[0], color[1], color[2], 0)],
        ['RGB', formatColor(color[0], color[1], color[2], 1)],
        ['HSL', formatColor(color[0], color[1], color[2], 2)],
      ]
    : [];
  const colorText = colorFormats[colorFormat]?.[1] ?? '';
  const colorCss = color ? `rgb(${color[0]},${color[1]},${color[2]})` : 'transparent';

  useEffect(() => {
    const canvas = magnifier.current;
    const src = visibleCanvas.current;
    if (!canvas || !src || !frameReady) return;
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.clearRect(0, 0, 132, 132); ctx.imageSmoothingEnabled = false;
    const x = cursor.x - 5, y = cursor.y - 5;
    const left = Math.max(0, x), top = Math.max(0, y), right = Math.min(src.width, x + 11), bottom = Math.min(src.height, y + 11);
    if (right > left && bottom > top) ctx.drawImage(src, left, top, right - left, bottom - top, (left - x) * 12, (top - y) * 12, (right - left) * 12, (bottom - top) * 12);
    ctx.strokeStyle = 'rgba(0,0,0,.28)'; ctx.lineWidth = 1;
    for (let i = 0; i <= 11; i++) { ctx.beginPath(); ctx.moveTo(i * 12 + .5, 0); ctx.lineTo(i * 12 + .5, 132); ctx.moveTo(0, i * 12 + .5); ctx.lineTo(132, i * 12 + .5); ctx.stroke(); }
    ctx.strokeStyle = '#ff4c55'; ctx.lineWidth = 2; ctx.strokeRect(60, 60, 12, 12);
  }, [frameReady, cursor, dragging, selection]);

  useEffect(() => {
    if (!session || session.intent === 'color' || selection || dragging) return;
    scheduleHitTest(session.id, cursor.x, cursor.y);
  }, [session, selection, dragging, cursor.x, cursor.y, scheduleHitTest]);

  const keyHandlersRef = useRef<{ down: (e: KeyboardEvent) => void; up: (e: KeyboardEvent) => void }>({ down: () => {}, up: () => {} });
  keyHandlersRef.current = {
    down: (e: KeyboardEvent) => {
      if (!session || !frameReady) return;
      if (editingSize || (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(e.target.tagName))) return;
      if (e.key === 'Shift') { shiftUsed.current = false; return; }
      if (e.shiftKey) shiftUsed.current = true;
      const key = e.key.toLowerCase();
      if (key === 'escape') {
        e.preventDefault();
        if (selection) {
          void invoke('screenshot_ack_escape').catch(() => {});
          setSelection(null);
          setAnnotationActive(false);
        } else {
          void cancel();
        }
        return;
      }
      if (session.intent === 'color') {
        if (key === 'enter' || key === 'c' || key === ' ') {
          e.preventDefault();
          if (colorText) pickColor(colorText);
          return;
        }
        if (key === 'tab') {
          e.preventDefault();
          setColorFormat(v => (v + (e.shiftKey ? 2 : 1)) % 3);
          return;
        }
        if (key === '1' || key === '2' || key === '3') {
          e.preventDefault();
          setColorFormat(Number(key) - 1);
          return;
        }
        if (key === 'g') { setGuides(v => !v); return; }
        const step = e.shiftKey ? 5 : 1;
        if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
          e.preventDefault();
          const dx = key === 'a' || key === 'arrowleft' ? -step : key === 'd' || key === 'arrowright' ? step : 0;
          const dy = key === 'w' || key === 'arrowup' ? -step : key === 's' || key === 'arrowdown' ? step : 0;
          void invoke('screenshot_nudge_cursor', { sessionId: session.id, dx, dy });
        }
        return;
      }
      if (key === 'tab' && !selection) { e.preventDefault(); hierarchyAnchorRef.current = cursorRef.current; setHoverIndex(i => i + (e.shiftKey ? -1 : 1)); return; }
      if (e.target instanceof HTMLButtonElement && (key === 'enter' || key === ' ')) return;
      if (key === 'g') { setGuides(v => !v); return; }
      if (!selection && key === ',' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); selectLast(); return; }
      if (!selection && key === 'f' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); setSelection(within(monitorAt(cursor, monitors) ?? bounds, bounds)); return; }
      if (!selection && ['w', 'a', 's', 'd'].includes(key)) { e.preventDefault(); void invoke('screenshot_nudge_cursor', { sessionId: session.id, dx: key === 'a' ? -1 : key === 'd' ? 1 : 0, dy: key === 'w' ? -1 : key === 's' ? 1 : 0 }); return; }
      if (!selection && key === 'c' && colorText) { e.preventDefault(); pickColor(colorText); return; }
      if (!selection) return;
      if ((e.ctrlKey || e.metaKey) && key === 'z') { e.preventDefault(); if (e.shiftKey) editor.current?.redo(); else editor.current?.undo(); return; }
      if ((e.ctrlKey || e.metaKey) && key === 'y') { e.preventDefault(); editor.current?.redo(); return; }
      if ((e.ctrlKey || e.metaKey) && key === 's') { e.preventDefault(); void finish(e.shiftKey ? 'save_as' : 'save', selection); return; }
      if (key === 'enter') {
        e.preventDefault();
        if (session.intent === 'gif') void startLive('gif', selection);
        else if (session.intent === 'scroll') void startLive('scroll', selection);
        else void finish('copy', selection);
        return;
      }
      if (!e.ctrlKey && !e.metaKey && ['p', 'o', 't'].includes(key)) { e.preventDefault(); void finish(key === 'p' ? 'pin' : key === 'o' ? 'ocr' : 'translate', selection); return; }
      if (!key.startsWith('arrow')) return;
      e.preventDefault();
      const dx = key === 'arrowleft' ? -1 : key === 'arrowright' ? 1 : 0, dy = key === 'arrowup' ? -1 : key === 'arrowdown' ? 1 : 0;
      setSelection(r => {
        if (!r) return r;
        const next = { ...r };
        if (e.ctrlKey || e.shiftKey) {
          const expand = e.ctrlKey ? 1 : -1;
          if (dx < 0) { next.x -= expand; next.width += expand; } else if (dx > 0) next.width += expand;
          if (dy < 0) { next.y -= expand; next.height += expand; } else if (dy > 0) next.height += expand;
          if (next.width < 1 || next.height < 1 || next.x < 0 || next.y < 0 || next.x + next.width > bounds.width || next.y + next.height > bounds.height) return r;
          return next;
        }
        next.x += dx * (e.altKey ? 10 : 1); next.y += dy * (e.altKey ? 10 : 1); return within(next, bounds);
      });
    },
    up: (e: KeyboardEvent) => { if (e.key === 'Shift' && !shiftUsed.current && !selection) setColorFormat(v => (v + 1) % 3); },
  };
  const activeOverlay = Boolean(session && frameReady);
  useEffect(() => {
    if (!activeOverlay) return;
    const keydown = (e: KeyboardEvent) => keyHandlersRef.current.down(e);
    const keyup = (e: KeyboardEvent) => keyHandlersRef.current.up(e);
    window.addEventListener('keydown', keydown); window.addEventListener('keyup', keyup);
    return () => { window.removeEventListener('keydown', keydown); window.removeEventListener('keyup', keyup); };
  }, [activeOverlay]);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeOverlay || e.button !== 0 || annotationActive || busy) return;
    const sample = relative(e.clientX, e.clientY);
    if (isColorPick) {
      e.preventDefault();
      const buf = pixelsRef.current;
      let picked = colorText;
      if (buf && sample.x >= 0 && sample.y >= 0 && sample.x < buf.width && sample.y < buf.height) {
        const off = (sample.y * buf.width + sample.x) * 4;
        picked = formatColor(buf.data[off], buf.data[off + 1], buf.data[off + 2], colorFormat);
      }
      if (picked) pickColor(picked);
      return;
    }
    const point = dragPoint(e.clientX, e.clientY);
    const handle = (e.target as HTMLElement).dataset.handle;
    const kind = handle ?? (selection && contains(selection, sample) ? 'move' : 'new');
    drag.current = { kind, start: point, original: selection, moved: false }; setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault();
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeOverlay) return;
    const nextCursor = relative(e.clientX, e.clientY);
    setCursor(nextCursor);
    const d = drag.current;
    if (!d) {
      const anchor = hierarchyAnchorRef.current;
      if (!anchor || Math.hypot(nextCursor.x - anchor.x, nextCursor.y - anchor.y) >= 4) {
        hierarchyAnchorRef.current = null;
        setHoverIndex(0);
      }
      return;
    }
    const point = dragPoint(e.clientX, e.clientY);
    const dx = point.x - d.start.x, dy = point.y - d.start.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
    if (!d.moved) return;
    let next: Rect;
    const snapDist = Math.max(8, Math.round(10 / Math.max(0.25, sx)));
    let nextGuide: { x: number | null; y: number | null } = { x: null, y: null };
    if (d.kind === 'new') {
      let end = point;
      if (e.shiftKey) {
        const size = Math.max(Math.abs(dx), Math.abs(dy));
        end = { x: clamp(d.start.x + Math.sign(dx || 1) * size, 0, bounds.width), y: clamp(d.start.y + Math.sign(dy || 1) * size, 0, bounds.height) };
      } else {
        const snapped = snapPoint(end, snapTargets, e.altKey, snapDist);
        end = snapped.point;
        nextGuide = { x: snapped.snapX, y: snapped.snapY };
      }
      next = normalize(d.start, end);
    } else if (d.original && d.kind === 'move') next = { ...d.original, x: d.original.x + dx, y: d.original.y + dy };
    else if (d.original) {
      const r = d.original, left = d.kind.includes('w') ? Math.min(r.x + r.width - 1, r.x + dx) : r.x, right = d.kind.includes('e') ? Math.max(r.x + 1, r.x + r.width + dx) : r.x + r.width;
      const top = d.kind.includes('n') ? Math.min(r.y + r.height - 1, r.y + dy) : r.y, bottom = d.kind.includes('s') ? Math.max(r.y + 1, r.y + r.height + dy) : r.y + r.height;
      next = { x: left, y: top, width: right - left, height: bottom - top };
    } else return;
    if (d.kind !== 'new') {
      const snapped = snapSelection(next, snapTargets, e.altKey, d.kind, snapDist);
      next = snapped.rect;
      nextGuide = { x: snapped.snapX, y: snapped.snapY };
    }
    setSnapGuide(nextGuide);
    setSelection(within(next, bounds));
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current; if (!d || !session) return;
    drag.current = null; setDragging(false); setSnapGuide({ x: null, y: null });
    const immediateIntent = session.intent === 'ocr' || session.intent === 'translate';
    if (!d.moved && d.kind === 'new') { setSelection(hovered); if (immediateIntent) void finish(session.intent as Finish, hovered, false); }
    else if (d.moved && d.kind === 'new' && immediateIntent) {
      let end = dragPoint(e.clientX, e.clientY);
      const snapDist = Math.max(8, Math.round(10 / Math.max(0.25, sx)));
      if (e.shiftKey) { const dx = end.x - d.start.x, dy = end.y - d.start.y, size = Math.max(Math.abs(dx), Math.abs(dy)); end = { x: clamp(d.start.x + Math.sign(dx || 1) * size, 0, bounds.width), y: clamp(d.start.y + Math.sign(dy || 1) * size, 0, bounds.height) }; }
      else end = snapPoint(end, snapTargets, e.altKey, snapDist).point;
      void finish(session.intent as Finish, within(normalize(d.start, end), bounds), false);
    }
  };
  const toolbarPos = selection ? placeToolbar({ x: selection.x * sx, y: selection.y * sy, width: selection.width * sx, height: selection.height * sy }, toolbarSize.width, toolbarSize.height, work) : { x: 0, y: 0 };
  const tipPos = placeTip(cursor.y * sy, 34, work);
  const sizeTopRaw = displayRect.y * sy - 27;
  const sizeInside = sizeTopRaw < 4;
  const sizePos = {
    left: clamp(displayRect.x * sx + (sizeInside ? 6 : 0), 0, Math.max(0, viewport.width - 170)),
    top: sizeInside ? displayRect.y * sy + 6 : sizeTopRaw,
  };
  const sizePassive = !selection || dragging;
  return <div
    ref={overlayRef}
    tabIndex={-1}
    className="ss-overlay"
    style={activeOverlay ? undefined : { visibility: 'hidden', pointerEvents: 'none' }}
    onContextMenu={e => { e.preventDefault(); if (!activeOverlay) return; if (selection) { setSelection(null); setAnnotationActive(false); } else void cancel(); }}
  >
    <canvas className="ss-frame" ref={visibleCanvas} />
    {activeOverlay && session && <>
      <div className="ss-input" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; setDragging(false); setSnapGuide({ x: null, y: null }); }} onAuxClick={e => { if (!isColorPick && e.button === 1 && e.target === e.currentTarget && selection && !annotationActive && !busy && contains(selection, relative(e.clientX, e.clientY))) { e.preventDefault(); void finish('pin', selection); } }} onDoubleClick={() => { if (!isColorPick && selection && !annotationActive) { if (session.intent === 'gif') void startLive('gif', selection); else if (session.intent === 'scroll') void startLive('scroll', selection); else void finish('copy', selection); } }} onWheel={e => { if (annotationActive) return; e.preventDefault(); if (isColorPick) { setColorFormat(v => (v + (e.deltaY > 0 ? 1 : 2)) % 3); return; } if (!selection) { hierarchyAnchorRef.current = cursorRef.current; setHoverIndex(i => i + (e.deltaY > 0 ? 1 : -1)); return; } const factor = e.deltaY < 0 ? 1.05 : 1 / 1.05, w = clamp(Math.round(selection.width * factor), 1, bounds.width), h = clamp(Math.round(selection.height * factor), 1, bounds.height); setSelection(within({ x: selection.x + (selection.width - w) / 2, y: selection.y + (selection.height - h) / 2, width: w, height: h }, bounds)); }}>
        <svg className="ss-shapes" viewBox={`0 0 ${bounds.width} ${bounds.height}`} preserveAspectRatio="none">
          {!isColorPick && <>
            <defs><mask id="ss-mask"><rect width="100%" height="100%" fill="white"/><rect x={displayRect.x} y={displayRect.y} width={displayRect.width} height={displayRect.height} fill="black"/></mask></defs>
            <rect width="100%" height="100%" fill="rgba(0,0,0,.5)" mask="url(#ss-mask)" />
            <rect x={displayRect.x} y={displayRect.y} width={displayRect.width} height={displayRect.height} fill="none" stroke="var(--accent, #3b82f6)" strokeWidth={Math.max(1, 1.5 / sx)} vectorEffect="non-scaling-stroke" />
            {dragging && snapGuide.x !== null && <line x1={snapGuide.x} y1={0} x2={snapGuide.x} y2={bounds.height} stroke="#38bdf8" strokeWidth="1" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
            {dragging && snapGuide.y !== null && <line x1={0} y1={snapGuide.y} x2={bounds.width} y2={snapGuide.y} stroke="#38bdf8" strokeWidth="1" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
          </>}
          {guides && (selection && !isColorPick ? <g stroke="rgba(255,255,255,.65)" strokeWidth="1" vectorEffect="non-scaling-stroke"><path d={`M ${selection.x + selection.width / 3} ${selection.y} v ${selection.height} M ${selection.x + selection.width * 2 / 3} ${selection.y} v ${selection.height} M ${selection.x} ${selection.y + selection.height / 3} h ${selection.width} M ${selection.x} ${selection.y + selection.height * 2 / 3} h ${selection.width} M ${selection.x + selection.width / 2} ${selection.y} v ${selection.height} M ${selection.x} ${selection.y + selection.height / 2} h ${selection.width}`} /></g> : <path d={`M ${cursor.x} 0 v ${bounds.height} M 0 ${cursor.y} h ${bounds.width}`} stroke="rgba(255,255,255,.65)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
        </svg>
        {!isColorPick && selection && !annotationActive && handles.map(h => <div key={h} data-handle={h} className={`ss-handle ss-${h}`} style={{ left: (selection.x + (h.includes('w') ? 0 : h.includes('e') ? selection.width : selection.width / 2)) * sx, top: (selection.y + (h.includes('n') ? 0 : h.includes('s') ? selection.height : selection.height / 2)) * sy }} />)}
      </div>
      {!isColorPick && selection && visibleCanvas.current && <AnnotationEditor key={session.id} ref={editor} frame={visibleCanvas.current} rect={selection} toolbarHost={toolbarHost} onActiveChange={setAnnotationActive} />}
      {!isColorPick && <div className={`ss-size${sizePassive ? ' ss-size-passive' : ''}`} style={sizePos} title={selection ? '双击输入精确尺寸（如 1280x720）' : undefined} onDoubleClick={e => { e.stopPropagation(); if (selection) { setSizeText(`${selection.width}x${selection.height}`); setEditingSize(true); } }}>
        {editingSize && selection ? <input autoFocus value={sizeText} onChange={e => setSizeText(e.target.value)} onBlur={() => setEditingSize(false)} onKeyDown={e => { if (e.key === 'Enter') { const match = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(sizeText); if (match && +match[1] > 0 && +match[2] > 0) setSelection(within({ ...selection, width: +match[1], height: +match[2] }, bounds)); setEditingSize(false); } else if (e.key === 'Escape') { void invoke('screenshot_ack_escape').catch(() => {}); setEditingSize(false); } e.stopPropagation(); }} /> : <span className="tabular">{displayRect.width} × {displayRect.height}{!selection && safeCandidates.length > 1 ? ` · 层级 ${candidateIdx + 1}/${safeCandidates.length}` : ''}{guides ? ' · 网格' : ''}</span>}
      </div>}
      {!selection && !dragging && <div className={`ss-discovery${session.intent !== 'capture' ? ` ss-intent-${session.intent}` : ''}`} style={{ left: tipPos.x, top: tipPos.y, maxWidth: Math.max(0, work.width - 32) }}>
        <strong>
          {session.intent === 'color'
            ? '屏幕取色器'
            : session.intent === 'ocr'
              ? (config?.ocr_silent ? '静默 OCR' : '截图 OCR')
              : session.intent === 'translate'
                ? '截图翻译'
                : session.intent === 'scroll'
                  ? '长截图'
                  : session.intent === 'gif'
                    ? 'GIF 录屏'
                    : '区域截图'}
        </strong>
        <span className="ss-disc-sep" aria-hidden="true" />
        <span className="ss-disc-text">
          {session.intent === 'color'
            ? '左键/Enter 取色复制 · 滚轮/Shift/1-3 切格式 · 方向键/WASD 1px微调 · Esc 退出'
            : session.intent === 'ocr'
              ? (config?.ocr_silent ? '框选松手即识别并复制 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出' : '框选松手即识别 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出')
              : session.intent === 'translate'
                ? '框选松手即翻译 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出'
                : session.intent === 'scroll'
                  ? '框选滚动区后 Enter 开始 · 上下滚轮均可拼接 · Esc 退出'
                  : session.intent === 'gif'
                    ? `框选录制区后 Enter 进入控制条${config?.screenshot_gif_hotkey ? ` · ${config.screenshot_gif_hotkey} 启停` : ''} · Esc 退出`
                    : '拖拽框选或点击窗口 · 滚轮/Tab 切层级 · F 全屏 · , 上次 · Alt 取消磁吸 · Esc 退出'}
        </span>
      </div>}
      {(isColorPick || !selection || dragging) && <div className={`ss-magnifier${isColorPick ? ' ss-color-loupe' : ''}`} style={{ left: magPos.x, top: magPos.y, transform: `scale(${magScale})` }}>
        <canvas ref={magnifier} width={132} height={132}/>
        {isColorPick ? <>
          <div className="ss-loupe-swatch">
            <span className="ss-loupe-chip" style={{ background: colorCss }} />
            <div className="ss-loupe-main">
              <strong className="mono">{colorText}</strong>
              <span className="tabular">{cursor.x + session.origin_x}, {cursor.y + session.origin_y}</span>
            </div>
          </div>
          <div className="ss-loupe-list">
            {colorFormats.map(([label, val], idx) => (
              <div key={label} className={`ss-loupe-item${idx === colorFormat ? ' active' : ''}`}>
                <span>{label}</span>
                <span className="mono">{val}</span>
              </div>
            ))}
          </div>
          <div className="ss-mag-hint">左键复制 · 滚轮/Shift 切格式 · 方向键微调</div>
        </> : <>
          <div className="ss-mag-row tabular"><span>{cursor.x + session.origin_x}, {cursor.y + session.origin_y}</span><span>{displayRect.width} × {displayRect.height}</span></div>
          <div className="ss-mag-color mono"><i style={{ background: colorCss }} />{colorText}</div>
          {!selection && <div className="ss-mag-hint">C 取色 · Shift 格式 · 滚轮/Tab 切层级</div>}
        </>}
      </div>}
      {!isColorPick && selection && !dragging && <div ref={toolbar} className="ss-toolbar" style={{ left: toolbarPos.x, top: toolbarPos.y, maxWidth: Math.max(1, work.width), maxHeight: Math.max(1, work.height) }} onPointerDown={e => e.stopPropagation()}>
        {(session.intent === 'gif' || session.intent === 'scroll') && (
          <div className={`ss-intent-banner ss-intent-${session.intent}`}>
            <span>
              {session.intent === 'scroll'
                ? '选区已就绪 · 开始后在绿框内上下滚轮或点自动滚动，滚完点「完成并预览」'
                : '录制区已就绪 · 下一步进入顶部控制条点「开始录制」，录完点「结束录制」'}
            </span>
            <button
              type="button"
              disabled={busy}
              className={session.intent === 'gif' ? 'ss-rec-pill' : 'ss-scroll-pill'}
              onClick={() => void startLive(session.intent === 'gif' ? 'gif' : 'scroll', selection)}
            >
              {session.intent === 'scroll' ? '开始长截图' : '进入录制准备'} <kbd>↵</kbd>
            </button>
          </div>
        )}
        <div ref={setToolbarHost} className="ss-annotation-toolbar"/>
        <div className="ss-actions">
          <button type="button" disabled={busy} title="贴图到桌面 (P / 选区内中键)" aria-label="贴图到桌面" onClick={() => void finish('pin', selection)}>
            <ActIco><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></ActIco>
          </button>
          <button type="button" disabled={busy} title="提取图片文字 (O)" aria-label="OCR 提取文字" onClick={() => void finish('ocr', selection)}>
            <ActIco><path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2" /><path d="M8 9h8M8 12h8M8 15h5" /></ActIco>
          </button>
          <button type="button" disabled={busy} title="原位截图翻译 (T)" aria-label="原位截图翻译" onClick={() => void finish('translate', selection)}>
            <ActIco><path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6" /></ActIco>
          </button>
          <span className="ss-sep" />
          <button type="button" disabled={busy} className={session.intent === 'scroll' ? 'ss-scroll-primary' : undefined} title="长截图：开始后在绿框内上下滚轮或点自动滚动，滚完点「完成并预览」" aria-label="长截图" onClick={() => void startLive('scroll', selection)}>
            <ActIco><rect x="5" y="3.5" width="14" height="17" rx="2.5" /><path d="M12 7.5v9m0 0-2.8-2.8M12 16.5l2.8-2.8" /></ActIco>
          </button>
          <button type="button" disabled={busy} className={session.intent === 'gif' ? 'ss-rec-primary' : undefined} title="GIF 录屏：进入控制条设置帧率/光标后点「开始录制」，录完点「结束录制」" aria-label="录制 GIF" onClick={() => void startLive('gif', selection)}>
            <ActIco><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.4" fill="currentColor" stroke="none" /></ActIco>
          </button>
          <span className="ss-sep" />
          <button type="button" disabled={busy} title="一键快速保存 (Ctrl+S)" aria-label="一键快速保存" onClick={() => void finish('save', selection)}>
            <ActIco><path d="M12 4v11m0 0-4-4m4 4 4-4" /><path d="M4 17v2a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-2" /></ActIco>
          </button>
          <button type="button" disabled={busy} title="另存为… (Ctrl+Shift+S)" aria-label="另存为" onClick={() => void finish('save_as', selection)}>
            <ActIco><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /><path d="M12 10.5v5.5m0 0-2.5-2.5M12 16l2.5-2.5" /></ActIco>
          </button>
          <span className="ss-sep" />
          <button type="button" disabled={busy} title="重新选择区域 (Esc)" aria-label="重新选择区域" onClick={() => { setSelection(null); setAnnotationActive(false); }}>
            <ActIco><path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5M20 4v4.5h-4.5" /></ActIco>
          </button>
          <button type="button" disabled={busy} className="ss-danger" title="退出截图" aria-label="退出截图" onClick={() => void cancel()}>
            <ActIco><path d="M18 6 6 18M6 6l12 12" /></ActIco>
          </button>
          {session.intent === 'gif' ? (
            <button type="button" disabled={busy} className="ss-rec-primary" title="进入 GIF 录制准备 (Enter)" aria-label="进入 GIF 录制准备" onClick={() => void startLive('gif', selection)}>
              <ActIco><path d="M5 12.5 9.5 17 19 7.5" strokeWidth={2.2} /></ActIco>
            </button>
          ) : session.intent === 'scroll' ? (
            <button type="button" disabled={busy} className="ss-scroll-primary" title="开始长截图滚动拼接 (Enter)" aria-label="开始长截图" onClick={() => void startLive('scroll', selection)}>
              <ActIco><path d="M5 12.5 9.5 17 19 7.5" strokeWidth={2.2} /></ActIco>
            </button>
          ) : (
            <button type="button" disabled={busy} className="ss-primary" title="复制到剪贴板 (Enter / 双击)" aria-label="复制到剪贴板" onClick={() => void finish('copy', selection)}>
              <ActIco><path d="M5 12.5 9.5 17 19 7.5" strokeWidth={2.2} /></ActIco>
            </button>
          )}
        </div>
      </div>}
      {error && <div className="ss-error" title="点击关闭提示" onClick={() => setError('')}>{error}</div>}
    </>}
  </div>;
}
