import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ToolIcon } from './screenshot/ToolIcon';
import { api, type Config } from './api';
import { useFonts, useTheme } from './ui';
import { AnnotationEditor, type AnnotationEditorHandle } from './screenshot/AnnotationEditor';
import { clamp, contains, fitRatio, formatColor, intersect, monitorAt, normalize, placeFloatingPanel, placeMagnifier, placeTip, placeToolbar, snapPoint, snapSelection, within, type Monitor, type Point, type Rect } from './screenshot/geometry';
import './screenshot/overlay.css';
import { SelectionSize } from './screenshot/SelectionSize';
import { ToolbarSettings } from './screenshot/ToolbarSettings';

type Intent = 'capture' | 'ocr' | 'translate' | 'scroll' | 'gif' | 'color';
type Finish = 'copy' | 'save' | 'save_as' | 'pin' | 'ocr' | 'translate';
interface Session { id: number; origin_x: number; origin_y: number; width: number; height: number; cursor_x: number; cursor_y: number; monitors: Monitor[]; windows: Rect[]; intent: Intent }
type Drag = { kind: string; start: Point; original: Rect | null; preview?: Rect };
interface PixelBuffer { data: Uint8ClampedArray; width: number; height: number }
const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export default function ScreenshotOverlay() {
  const [config, setConfig] = useState<Config | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [frameVersion, setFrameVersion] = useState(0);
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
  const [panel, setPanel] = useState<'actions' | 'customize' | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [manualPosition, setManualPosition] = useState<Point | null>(null);
  const grip = useRef<Point | null>(null);
  const [editingSize, setEditingSize] = useState(false);
  const [ratio, setRatio] = useState(0);
  const [history, setHistory] = useState<string[]>(() => (localStorage.getItem('pipe.pickedColors') || '').split('|').filter(Boolean));
  const configRef = useRef(config);
  configRef.current = config;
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
      setGuides(configRef.current?.screenshot_guides ?? false);
      setRatio(0);
      setColorFormat(Math.max(0, ['hex', 'rgb', 'hsl'].indexOf(configRef.current?.screenshot_color_format ?? 'hex')));
      setError('');
      setBusy(false);
      busyRef.current = false;
      setAnnotationActive(false);
      setEditingSize(false);
      setHoverIndex(0);
      setViewport({ width: window.innerWidth, height: window.innerHeight });

      // Start probing the element under the initial cursor in parallel with frame transfer.
      if (payload.intent !== 'color' && configRef.current?.screenshot_smart_select !== false) {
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

  useLayoutEffect(() => {
    if (!session && !sessionRef.current && visibleCanvas.current) {
      visibleCanvas.current.width = 0;
      visibleCanvas.current.height = 0;
    }
  }, [session]);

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
  }, [selection, dragging, toolbarHost, editingSize]);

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

  const [liveWarning, setLiveWarning] = useState<'scroll' | 'gif' | null>(null);
  const warningDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (liveWarning) warningDialog.current?.showModal();
  }, [liveWarning]);
  useEffect(() => { setLiveWarning(null); }, [session]);

  const startLive = useCallback(async (kind: 'scroll' | 'gif', rect: Rect, confirmed = false) => {
    const current = sessionRef.current;
    if (!current || busyRef.current) return;
    setPanel(null);
    if (!confirmed && editor.current?.hasAnnotations()) {
      setLiveWarning(kind);
      return;
    }
    busyRef.current = true; setBusy(true); setError('');
    try {
      const cmd = kind === 'scroll' ? 'screenshot_start_scroll' : 'screenshot_start_gif';
      await invoke(cmd, kind === 'gif' ? { sessionId: current.id, rect, fps: configRef.current?.gif_default_fps ?? 12 } : { sessionId: current.id, rect });
      if (sessionRef.current?.id !== current.id) return;
      generation.current++; sessionRef.current = null; pixelsRef.current = null; clearWarmRetry();
      setSession(null); setFrameReady(false); setSelection(null);
    } catch (e) { if (sessionRef.current?.id === current.id) setError(String(e)); }
    finally { if (sessionRef.current?.id === current.id || !sessionRef.current) { busyRef.current = false; setBusy(false); } }
  }, [clearWarmRetry]);

  const intent = session?.intent;
  const preferred = config?.screenshot_default_action;
  const primaryAction = !intent || intent === 'capture' || intent === 'color'
    ? preferred === 'save' || preferred === 'pin' ? preferred : 'copy'
    : intent;
  const primaryLabel = { copy: '复制', save: '保存', pin: '贴图', ocr: '识别文字', translate: '翻译选区', scroll: '开始长截图', gif: '进入录制准备' }[primaryAction];
  const confirmSelection = (rect: Rect) => {
    if (primaryAction === 'scroll' || primaryAction === 'gif') return startLive(primaryAction, rect);
    return finish(primaryAction, rect);
  };

  const pickColor = useCallback((text: string) => {
    const current = sessionRef.current;
    if (!current || !text || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    void invoke<boolean>('screenshot_copy_color', { sessionId: current.id, color: text })
      .then(keepOpen => {
        if (sessionRef.current?.id === current.id) {
          const recent = [text, ...history.filter(value => value !== text)].slice(0, 8);
          localStorage.setItem('pipe.pickedColors', recent.join('|'));
          setHistory(recent);
          if (keepOpen) return;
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
  }, [clearWarmRetry, history]);

  const refreshColor = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || current.intent !== 'color' || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      await invoke('screenshot_refresh_color', { sessionId: current.id });
      const bytes = await invoke<ArrayBuffer>('screenshot_frame', { sessionId: current.id });
      if (sessionRef.current?.id !== current.id) return;
      const pixels = new Uint8ClampedArray(bytes);
      const canvas = visibleCanvas.current;
      const ctx = canvas?.getContext('2d', { alpha: false });
      if (!canvas || !ctx || pixels.length !== current.width * current.height * 4) throw new Error('Invalid screenshot frame');
      ctx.putImageData(new ImageData(pixels, current.width, current.height), 0, 0);
      pixelsRef.current = { data: pixels, width: current.width, height: current.height };
      setFrameVersion(v => v + 1);
    } catch (e) { if (sessionRef.current?.id === current.id) setError(String(e)); }
    finally { if (sessionRef.current?.id === current.id) { busyRef.current = false; setBusy(false); } }
  }, []);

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
  // Both drag points and snap targets are already in captured-image pixels.
  const snapDist = config?.screenshot_snap_distance ?? 10;
  const smartSelect = config?.screenshot_smart_select !== false;
  const rawCandidates = !smartSelect ? [] : [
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
  const viewportBounds = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const work = activeMonitor
    ? intersect({ x: activeMonitor.work_x * sx, y: activeMonitor.work_y * sy, width: activeMonitor.work_w * sx, height: activeMonitor.work_h * sy }, viewportBounds) ?? viewportBounds
    : viewportBounds;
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
  const magScale = Math.min(clamp((magMonitor?.scale_factor ?? dpr) / dpr, 1, 1.5) * (config?.screenshot_loupe_scale ?? 1), work.width / 214, work.height / (isColorPick ? 344 : 260));
  const zoom = clamp(config?.screenshot_loupe_zoom ?? 12, 6, 22);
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
    const half = Math.floor(66 / zoom);
    const x = cursor.x - half, y = cursor.y - half;
    const offset = 66 - (half + .5) * zoom;
    const left = Math.max(0, x), top = Math.max(0, y), right = Math.min(src.width, x + 2 * half + 1), bottom = Math.min(src.height, y + 2 * half + 1);
    if (right > left && bottom > top) ctx.drawImage(src, left, top, right - left, bottom - top, offset + (left - x) * zoom, offset + (top - y) * zoom, (right - left) * zoom, (bottom - top) * zoom);
    ctx.strokeStyle = 'rgba(0,0,0,.28)'; ctx.lineWidth = 1;
    for (let i = offset + .5; i <= 132; i += zoom) { ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 132); ctx.moveTo(0, i); ctx.lineTo(132, i); ctx.stroke(); }
    ctx.strokeStyle = '#ff4c55'; ctx.lineWidth = 2; ctx.strokeRect(66 - zoom / 2, 66 - zoom / 2, zoom, zoom);
  }, [frameReady, frameVersion, cursor, dragging, selection, zoom, config?.screenshot_loupe_enabled]);

  useEffect(() => {
    if (!session || !smartSelect || session.intent === 'color' || selection || dragging) return;
    scheduleHitTest(session.id, cursor.x, cursor.y);
  }, [session, smartSelect, selection, dragging, cursor.x, cursor.y, scheduleHitTest]);

  useEffect(() => {
    if (!selection || !session) {
      setPanel(null);
      setManualPosition(null);
      setEditingSize(false);
      setRatio(0);
    }
  }, [selection, session]);

  useEffect(() => {
    if (!panel) return;
    const close = () => setPanel(null);
    const dismiss = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || panelRef.current?.contains(e.target) || e.target.closest('[data-ss-toggle]')) return;
      close();
      if (e.target.closest('.ss-input, canvas')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void invoke('screenshot_ack_escape').catch(() => {});
      close();
      overlayRef.current?.focus();
    };
    document.addEventListener('hybrid-popup-open', close);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('hybrid-popup-open', close);
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [panel]);

  const keyHandlersRef = useRef<{ down: (e: KeyboardEvent) => void; up: (e: KeyboardEvent) => void }>({ down: () => {}, up: () => {} });
  keyHandlersRef.current = {
    down: (e: KeyboardEvent) => {
      if (!session || !frameReady || e.isComposing || e.keyCode === 229) return;
      if (panel || document.querySelector('[data-hybrid-popup]') || editingSize || (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName))) return;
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
        if (key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); void refreshColor(); return; }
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
      if (key === 'tab' && !selection && smartSelect) { e.preventDefault(); hierarchyAnchorRef.current = cursorRef.current; setHoverIndex(i => i + (e.shiftKey ? -1 : 1)); return; }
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
        void confirmSelection(selection);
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
          return ratio ? fitRatio(next, ratio, dx < 0 ? 'w' : dx > 0 ? 'e' : dy < 0 ? 'n' : 's', bounds) : next;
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
    if (editingSize) { setEditingSize(false); return; }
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
    drag.current = { kind, start: point, original: selection }; setDragging(true);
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
    if (!d.preview && Math.abs(dx) + Math.abs(dy) <= 2) return;
    let next: Rect;
    let nextGuide: { x: number | null; y: number | null } = { x: null, y: null };
    if (d.kind === 'new') {
      let end = point;
      if (e.shiftKey) {
        const size = Math.max(Math.abs(dx), Math.abs(dy));
        end = { x: clamp(d.start.x + Math.sign(dx || 1) * size, 0, bounds.width), y: clamp(d.start.y + Math.sign(dy || 1) * size, 0, bounds.height) };
      } else {
        const snapped = snapPoint(end, snapTargets, e.altKey || config?.screenshot_snap_enabled === false, snapDist);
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
      const snapped = snapSelection(next, snapTargets, e.altKey || config?.screenshot_snap_enabled === false, d.kind, snapDist);
      next = snapped.rect;
      nextGuide = { x: snapped.snapX, y: snapped.snapY };
    }
    setSnapGuide(nextGuide);
    const handle = d.kind === 'new' ? `${dy < 0 ? 'n' : 's'}${dx < 0 ? 'w' : 'e'}` : d.kind;
    d.preview = ratio && d.kind !== 'move' && !(d.kind === 'new' && e.shiftKey) ? fitRatio(next, ratio, handle, bounds) : within(next, bounds);
    setSelection(d.preview);
  };
  const onUp = () => {
    const d = drag.current; if (!d || !session) return;
    drag.current = null; setDragging(false); setSnapGuide({ x: null, y: null });
    const { intent } = session;
    const immediateIntent = !config?.screenshot_ocr_review && (intent === 'ocr' || intent === 'translate');
    if (d.kind !== 'new' || (!d.preview && !smartSelect)) return;
    // Use the exact preview, including its ratio, snapping and modifier keys.
    const region = d.preview ?? hovered;
    if (!d.preview) setSelection(region);
    if (immediateIntent) void finish(intent, region, false);
  };
  const selectionCss = selection ? { x: selection.x * sx, y: selection.y * sy, width: selection.width * sx, height: selection.height * sy } : null;
  const toolbarPos = manualPosition ? {
    x: clamp(manualPosition.x, work.x, Math.max(work.x, work.x + work.width - toolbarSize.width)),
    y: clamp(manualPosition.y, work.y, Math.max(work.y, work.y + work.height - toolbarSize.height)),
  } : selectionCss ? placeToolbar(selectionCss, toolbarSize.width, toolbarSize.height, work) : { x: 0, y: 0 };
  const panelWidth = Math.min(panel === 'customize' ? 480 : 190, work.width);
  const panelHeight = Math.min(panel === 'customize' ? 460 : 278, work.height);
  const panelPosition = panel === 'customize'
    ? { x: work.x + (work.width - panelWidth) / 2, y: work.y + (work.height - panelHeight) / 2 }
    : placeFloatingPanel({ ...toolbarPos, ...toolbarSize }, selectionCss, panelWidth, panelHeight, work);
  const customize = () => setPanel('customize');
  const tipPos = placeTip(cursor.y * sy, 34, work);
  const sizeTopRaw = displayRect.y * sy - 27;
  const sizeInside = sizeTopRaw < 4;
  const sizePos = {
    left: clamp(displayRect.x * sx + (sizeInside ? 6 : 0), 0, Math.max(0, viewport.width - 170)),
    top: sizeInside ? displayRect.y * sy + 6 : sizeTopRaw,
  };
  const sizePassive = !selection || dragging;
  const copyButton = selection && <button type="button" title="复制图片" aria-label="复制图片" disabled={busy} onClick={() => void finish('copy', selection)}><ToolIcon name="copy" />{primaryAction !== 'pin' && primaryAction !== 'save' && '复制图片'}</button>;
  return <div
    ref={overlayRef}
    tabIndex={-1}
    className="ss-overlay"
    style={activeOverlay ? undefined : { visibility: 'hidden', pointerEvents: 'none' }}
    onContextMenu={e => { e.preventDefault(); if (!activeOverlay) return; if (e.target instanceof Element && e.target.closest('.ss-toolbar, .ss-size, [data-hybrid-popup], .floating-properties')) return; if (selection) { setSelection(null); setAnnotationActive(false); } else void cancel(); }}
  >
    <canvas className="ss-frame" ref={visibleCanvas} />
    {activeOverlay && session && <>
      <div className="ss-input" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; setDragging(false); setSnapGuide({ x: null, y: null }); }} onAuxClick={e => { if (!isColorPick && e.button === 1 && e.target === e.currentTarget && selection && !annotationActive && !busy && contains(selection, relative(e.clientX, e.clientY))) { e.preventDefault(); void finish('pin', selection); } }} onDoubleClick={() => { if (!isColorPick && selection && !annotationActive) void confirmSelection(selection); }} onWheel={e => { if (annotationActive) return; e.preventDefault(); if (isColorPick) { setColorFormat(v => (v + (e.deltaY > 0 ? 1 : 2)) % 3); return; } if (!selection) { hierarchyAnchorRef.current = cursorRef.current; setHoverIndex(i => i + (e.deltaY > 0 ? 1 : -1)); return; } const factor = e.deltaY < 0 ? 1.05 : 1 / 1.05, w = clamp(Math.round(selection.width * factor), 1, bounds.width), h = clamp(Math.round(selection.height * factor), 1, bounds.height); const scaled = within({ x: selection.x + (selection.width - w) / 2, y: selection.y + (selection.height - h) / 2, width: w, height: h }, bounds); setSelection(ratio ? fitRatio(scaled, ratio, 'se', bounds) : scaled); }}>
        <svg className="ss-shapes" viewBox={`0 0 ${bounds.width} ${bounds.height}`} preserveAspectRatio="none">
          {!isColorPick && (selection || smartSelect) && <>
            <defs><mask id="ss-mask"><rect width="100%" height="100%" fill="white"/><rect x={displayRect.x} y={displayRect.y} width={displayRect.width} height={displayRect.height} fill="black"/></mask></defs>
            <rect width="100%" height="100%" fill={config?.screenshot_mask_color ?? '#000000'} fillOpacity={(config?.screenshot_mask_opacity ?? 50) / 100} mask="url(#ss-mask)" />
            <rect x={displayRect.x} y={displayRect.y} width={displayRect.width} height={displayRect.height} fill="none" stroke="var(--accent, #3b82f6)" strokeWidth={Math.max(1, 1.5 / sx)} vectorEffect="non-scaling-stroke" />
            {dragging && snapGuide.x !== null && <line x1={snapGuide.x} y1={0} x2={snapGuide.x} y2={bounds.height} stroke="#38bdf8" strokeWidth="1" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
            {dragging && snapGuide.y !== null && <line x1={0} y1={snapGuide.y} x2={bounds.width} y2={snapGuide.y} stroke="#38bdf8" strokeWidth="1" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
          </>}
          {guides && (selection && !isColorPick ? <g stroke={config?.screenshot_guide_color ?? '#ffffff'} strokeOpacity={.75} strokeWidth="1" vectorEffect="non-scaling-stroke">
            {(config?.screenshot_guide_mode === 'center' ? [.5] : config?.screenshot_guide_mode === 'thirds' ? [1/3, 2/3] : [1/3, .5, 2/3]).map(f => <path key={f} d={`M ${selection.x + selection.width*f} ${selection.y} v ${selection.height} M ${selection.x} ${selection.y + selection.height*f} h ${selection.width}`} />)}
          </g> : <path d={`M ${cursor.x} 0 v ${bounds.height} M 0 ${cursor.y} h ${bounds.width}`} stroke={config?.screenshot_guide_color ?? '#ffffff'} strokeOpacity={.75} strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
        </svg>
        {!isColorPick && selection && !annotationActive && handles.map(h => <div key={h} data-handle={h} className={`ss-handle ss-${h}`} style={{ left: (selection.x + (h.includes('w') ? 0 : h.includes('e') ? selection.width : selection.width / 2)) * sx, top: (selection.y + (h.includes('n') ? 0 : h.includes('s') ? selection.height : selection.height / 2)) * sy }} />)}
      </div>
      {!isColorPick && selection && visibleCanvas.current && <AnnotationEditor
        key={session.id} ref={editor} frame={visibleCanvas.current} rect={selection} toolbarHost={toolbarHost}
        hybrid={{ work, selection: selectionCss, toolbar: toolbar.current, busy, onLive: kind => void startLive(kind, selection), onCustomize: customize }}
        onToolChange={() => { setPanel(null); overlayRef.current?.focus(); }} onActiveChange={setAnnotationActive}
      />}
      {!isColorPick && (selection || smartSelect) && <div className={`ss-size${sizePassive ? ' ss-size-passive' : ''}`} style={editingSize ? { left: clamp(sizePos.left, work.x, work.x + work.width - 316), top: clamp(sizePos.top, work.y, work.y + work.height - 244) } : sizePos}>
        {editingSize && selection ? <SelectionSize rect={selection} bounds={bounds} ratio={ratio} apply={(r, lock) => { setSelection(r); setRatio(lock); setEditingSize(false); overlayRef.current?.focus(); }} close={() => { void invoke('screenshot_ack_escape').catch(() => {}); setEditingSize(false); overlayRef.current?.focus(); }} /> :
          <button className="ss-size-label tabular" title="设置位置、尺寸和比例" onClick={() => setEditingSize(true)}>{displayRect.width} × {displayRect.height}{!selection && safeCandidates.length > 1 ? ` · 层级 ${candidateIdx + 1}/${safeCandidates.length}` : ''}{guides ? ' · 网格' : ''}{selection && ' ▾'}</button>}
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
            ? '左键/Enter 取色复制 · R 刷新画面 · 滚轮/Shift/1-3 切格式 · 方向键/WASD 1px微调 · Esc 退出'
            : session.intent === 'ocr'
              ? config?.screenshot_ocr_review ? '框选后按 Enter 识别 · F 全屏 · Esc 退出' : (config?.ocr_silent ? '框选松手即识别并复制 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出' : '框选松手即识别 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出')
              : session.intent === 'translate'
                ? config?.screenshot_ocr_review ? '框选后按 Enter 翻译 · F 全屏 · Esc 退出' : '框选松手即翻译 · 滚轮/Tab 切层级 · F 全屏 · Esc 退出'
                : session.intent === 'scroll'
                  ? '框选滚动区后 Enter 开始 · 上下滚轮均可拼接 · Esc 退出'
                  : session.intent === 'gif'
                    ? `框选录制区后 Enter 进入控制条${config?.screenshot_gif_hotkey ? ` · ${config.screenshot_gif_hotkey} 启停` : ''} · Esc 退出`
                    : !smartSelect ? '拖拽框选 · F 全屏 · , 上次 · Esc 退出' : '拖拽框选或点击窗口 · 滚轮/Tab 切层级 · F 全屏 · , 上次 · Alt 取消磁吸 · Esc 退出'}
        </span>
      </div>}
      {(isColorPick || (config?.screenshot_loupe_enabled !== false && (!selection || dragging))) && <div className={`ss-magnifier${isColorPick ? ' ss-color-loupe' : ''}`} style={{ left: magPos.x, top: magPos.y, transform: `scale(${magScale})` }}>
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
      {!isColorPick && selection && !dragging && !editingSize && <div ref={toolbar} className="ss-toolbar" style={{ left: toolbarPos.x, top: toolbarPos.y, maxWidth: Math.max(1, work.width), maxHeight: Math.max(1, work.height) }}
        onPointerDown={e => {
          e.stopPropagation();
          if (e.button !== 0) return;
          if ((e.target as Element).closest('button:not(.ss-grip), input, select, textarea, label, [data-hybrid-slot]')) return;
          grip.current = { x: e.clientX - toolbarPos.x, y: e.clientY - toolbarPos.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => { if (grip.current) setManualPosition({ x: e.clientX - grip.current.x, y: e.clientY - grip.current.y }); }}
        onLostPointerCapture={() => { grip.current = null; }}>
        <div className="ss-toolbar-row">
          <button type="button" className="ss-grip" title="拖动工具栏，双击恢复自动定位" aria-label="移动工具栏"
            onDoubleClick={() => setManualPosition(null)}>
            <ToolIcon name="grip" />
          </button>
          <div ref={setToolbarHost} className="ss-annotation-toolbar"/>
          <span className="ss-sep" />
          <div className="ss-actions">
          {primaryAction !== 'ocr' && <button type="button" disabled={busy} title="提取文字 (O)" aria-label="提取文字" onClick={() => void finish('ocr', selection)}>
            <ToolIcon name="ocr" />
          </button>}
          {primaryAction !== 'translate' && <button type="button" disabled={busy} title="翻译 (T)" aria-label="翻译" onClick={() => void finish('translate', selection)}>
            <ToolIcon name="translate" />
          </button>}
          <button type="button" data-ss-toggle aria-expanded={!!panel} title="截图操作与工具栏设置" aria-label="截图操作与工具栏设置" onClick={() => { document.dispatchEvent(new CustomEvent('hybrid-popup-open')); setPanel(panel ? null : 'actions'); }}>
            <ToolIcon name="settings" />
          </button>
          <span className="ss-sep" />
          {primaryAction === 'pin' ? copyButton : <button type="button" disabled={busy} title="贴图到桌面 (P / 选区内中键)" aria-label="贴图到桌面" onClick={() => void finish('pin', selection)}>
            <ToolIcon name="pin" />
          </button>}
          {primaryAction === 'save' ? copyButton : <button type="button" disabled={busy} title="一键快速保存 (Ctrl+S)" aria-label="一键快速保存" onClick={() => void finish('save', selection)}>
            <ToolIcon name="save" />
          </button>}
          <button type="button" disabled={busy} className="ss-primary" title={`${primaryLabel} (Enter / 双击)`} onClick={() => void confirmSelection(selection)}>
            <span>{primaryLabel}</span><ToolIcon name="enter" />
          </button>
          </div>
        </div>
      </div>}
      {panel && selection && !dragging && !editingSize && <div ref={panelRef} data-hybrid-popup className="ss-operation-panel"
        style={{ left: panelPosition.x, top: panelPosition.y, width: panelWidth, maxHeight: panelHeight }}
        onContextMenu={e => { e.stopPropagation(); e.preventDefault(); }} onKeyDown={e => e.stopPropagation()}>
        {panel === 'customize' ? <>
          <div className="ss-custom-heading"><strong>自定义工具栏</strong><button type="button" onClick={() => { setPanel(null); overlayRef.current?.focus(); }}>完成</button></div>
          <ToolbarSettings />
        </> : <div className="ss-operation-list">
          <button type="button" onClick={customize}>自定义工具栏</button>
          {primaryAction !== 'copy' && primaryAction !== 'pin' && primaryAction !== 'save' && copyButton}
          <button type="button" disabled={busy} onClick={() => void startLive('scroll', selection)}>长截图</button>
          <button type="button" disabled={busy} onClick={() => void startLive('gif', selection)}>录制 GIF</button>
          <button type="button" disabled={busy} onClick={() => void finish('save_as', selection)}>另存为… <kbd>Ctrl+Shift+S</kbd></button>
          <button type="button" disabled={busy} onClick={() => { setSelection(null); setAnnotationActive(false); }}>重新选择</button>
          <button type="button" disabled={busy} className="ss-danger" onClick={() => void cancel()}>退出截图</button>
        </div>}
      </div>}
      {isColorPick && history.length > 0 && <div className="ss-history" style={{ left: work.x + 12, top: work.y + 54 }}>
        最近取色{history.map(value => <button key={value} title={`复制 ${value}`} aria-label={`复制 ${value}`} style={{ backgroundColor: value }} onClick={() => pickColor(value)} />)}
      </div>}
      {liveWarning && selection && <dialog ref={warningDialog} data-hybrid-popup className="ss-live-warning"
        aria-labelledby="ss-live-title" aria-describedby="ss-live-detail"
        style={{ left: work.x + work.width / 2, top: work.y + work.height / 2, maxWidth: work.width - 24 }}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }}
        onCancel={e => { e.preventDefault(); void invoke('screenshot_ack_escape').catch(() => {}); setLiveWarning(null); overlayRef.current?.focus(); }}>
        <strong id="ss-live-title">{liveWarning === 'gif' ? 'GIF 录制' : '长截图'}不会保留当前打码和标注</strong>
        <p id="ss-live-detail">继续后会重新捕获屏幕原始内容，已遮挡的信息将重新可见。请先在原窗口隐藏敏感内容。</p>
        <div>
          <button className="btn" type="button" autoFocus onClick={() => { setLiveWarning(null); overlayRef.current?.focus(); }}>返回编辑</button>
          <button className="btn danger" type="button" onClick={() => { setLiveWarning(null); void startLive(liveWarning, selection, true); }}>
            {liveWarning === 'gif' ? '继续录制准备' : '继续长截图'}
          </button>
        </div>
      </dialog>}
      {error && <div className="ss-error" title="点击关闭提示" onClick={() => setError('')}>{error}</div>}
    </>}
  </div>;
}
