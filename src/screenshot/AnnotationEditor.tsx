import { invoke } from '@tauri-apps/api/core';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { bounds, renderAnnotations, renderCroppedRgba, type Annotation, type AnnotationRect, type Point, type Tool } from './annotation';
import './overlay.css';

export type AnnotationEditorHandle = { exportRgba: () => Uint8Array; hasAnnotations: () => boolean; undo: () => void; redo: () => void };
export type AnnotationEditorProps = { frame: HTMLCanvasElement; rect: AnnotationRect; toolbarHost?: HTMLElement | null; onActiveChange?: (active: boolean) => void };
type Mode = Tool | 'select' | null;
type Drag = { start: Point; original: Annotation[]; id: number; action: 'draw' | 'move' | 'resize' };
type TextDraft = { id: number | null; x: number; y: number; value: string; color: string; width: number };

const PRESET_COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6', '#ffffff', '#18181b'];
const STROKE_SIZES: [number, number, string][] = [[2, 4, '细'], [4, 7, '中'], [7, 10, '粗']];
const BLOCK_SIZES: [number, string][] = [[6, '细'], [12, '中'], [20, '粗']];

const Ico = ({ children }: { children: ReactNode }) => (
  <svg className="ss-ico" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

const TOOLS: { value: Mode; title: string; icon: ReactNode }[] = [
  {
    value: null,
    title: '调整选区',
    icon: (
      <Ico>
        <path d="M6.5 4v11.5a2 2 0 0 0 2 2H20" />
        <path d="M17.5 20V8.5a2 2 0 0 0-2-2H4" />
      </Ico>
    ),
  },
  {
    value: 'select',
    title: '选中标注（拖动 / 缩放 / Delete 删除 / 双击改字）',
    icon: (
      <Ico>
        <path d="M4.6 6.5Q3.6 3.6 6.5 4.6L19.3 9.7Q21.2 10.5 19.3 11.3L14.7 13.1Q13.4 13.4 13.1 14.7L11.3 19.3Q10.5 21.2 9.7 19.3Z" />
      </Ico>
    ),
  },
  {
    value: 'rect',
    title: '矩形（按住 Shift 正方形）',
    icon: (
      <Ico>
        <rect x="4" y="5" width="16" height="14" rx="2.5" />
      </Ico>
    ),
  },
  {
    value: 'ellipse',
    title: '圆形 / 椭圆（按住 Shift 正圆）',
    icon: (
      <Ico>
        <circle cx="12" cy="12" r="8" />
      </Ico>
    ),
  },
  {
    value: 'arrow',
    title: '箭头（按住 Shift 45° 对齐）',
    icon: (
      <Ico>
        <path d="M5 19 19 5" />
        <path d="M10.5 5H19v8.5" />
      </Ico>
    ),
  },
  {
    value: 'brush',
    title: '画笔',
    icon: (
      <Ico>
        <path d="M16.5 4.2a2.2 2.2 0 0 1 3.3 3.1L8.4 18.7 4.2 19.8l1.1-4.2L16.5 4.2Z" />
        <path d="m14.6 6.1 3.3 3.3" />
      </Ico>
    ),
  },
  {
    value: 'text',
    title: '文字（点击原位输入，Ctrl+Enter 确认）',
    icon: (
      <Ico>
        <path d="M5 7V5.5a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1V7" />
        <path d="M12 4.5v15" />
        <path d="M9.5 19.5h5" />
      </Ico>
    ),
  },
  {
    value: 'mosaic',
    title: '马赛克 / 模糊打码',
    icon: (
      <Ico>
        <rect x="4" y="4" width="16" height="16" rx="2.5" />
        <rect x="6.7" y="6.7" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
        <rect x="14.3" y="6.7" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
        <rect x="10.5" y="10.5" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
        <rect x="6.7" y="14.3" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
        <rect x="14.3" y="14.3" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
      </Ico>
    ),
  },
  {
    value: 'step',
    title: '步骤序号',
    icon: (
      <Ico>
        <circle cx="12" cy="12" r="8" />
        <path d="M10.4 10.2 12.25 8.5v7" />
      </Ico>
    ),
  },
];

export const AnnotationEditor = forwardRef<AnnotationEditorHandle, AnnotationEditorProps>(function AnnotationEditor({ frame, rect, toolbarHost, onActiveChange }, ref) {
  const [mode, setMode] = useState<Mode>(null);
  const [items, setItems] = useState<Annotation[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [past, setPast] = useState<Annotation[][]>([]);
  const [future, setFuture] = useState<Annotation[][]>([]);
  const [color, setColor] = useState(() => localStorage.getItem('pipe.annotation.color') || '#ef4444');
  const [width, setWidth] = useState(() => Number(localStorage.getItem('pipe.annotation.width')) || 4);
  const [block, setBlock] = useState(() => Number(localStorage.getItem('pipe.annotation.block')) || 12);
  const [effect, setEffect] = useState<'mosaic' | 'blur'>(() => (localStorage.getItem('pipe.annotation.effect') === 'blur' ? 'blur' : 'mosaic'));
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<Drag | null>(null);
  const id = useRef(1);

  const commit = useCallback((before: Annotation[], after: Annotation[]) => {
    setPast(p => [...p, before]);
    setFuture([]);
    setItems(after);
  }, []);

  const commitDraft = useCallback((d: TextDraft | null) => {
    if (!d) return;
    setDraft(null);
    const value = d.value.replace(/\s+$/, '');
    if (d.id === null) {
      if (!value) return;
      const item: Annotation = { id: id.current++, tool: 'text', points: [{ x: d.x, y: d.y }], color: d.color, width: d.width, text: value };
      commit(items, [...items, item]);
      setSelected(item.id);
    } else {
      const existing = items.find(i => i.id === d.id);
      if (!existing) return;
      if (!value) {
        commit(items, items.filter(i => i.id !== d.id));
        setSelected(null);
      } else if (value !== existing.text) {
        commit(items, items.map(i => (i.id === d.id ? { ...i, text: value } : i)));
      }
    }
  }, [commit, items]);

  const undo = useCallback(() => {
    if (!past.length) return;
    setDraft(null);
    setFuture(f => [...f, items]);
    setItems(past[past.length - 1]);
    setPast(p => p.slice(0, -1));
    setSelected(null);
  }, [items, past]);

  const redo = useCallback(() => {
    if (!future.length) return;
    setDraft(null);
    setPast(p => [...p, items]);
    setItems(future[future.length - 1]);
    setFuture(f => f.slice(0, -1));
    setSelected(null);
  }, [items, future]);

  useImperativeHandle(ref, () => ({
    exportRgba: () => {
      const merged = draft && draft.value.replace(/\s+$/, '')
        ? draft.id === null
          ? [...items, { id: -1, tool: 'text' as const, points: [{ x: draft.x, y: draft.y }], color: draft.color, width: draft.width, text: draft.value.replace(/\s+$/, '') }]
          : items.map(i => (i.id === draft.id ? { ...i, text: draft.value.replace(/\s+$/, '') } : i))
        : items;
      return renderCroppedRgba(frame, rect, merged);
    },
    hasAnnotations: () => items.length > 0 || Boolean(draft && draft.value.replace(/\s+$/, '')),
    undo,
    redo,
  }), [frame, rect, items, draft, undo, redo]);

  useEffect(() => { onActiveChange?.(mode !== null || draft !== null); }, [mode, draft, onActiveChange]);
  useEffect(() => {
    localStorage.setItem('pipe.annotation.color', color);
    localStorage.setItem('pipe.annotation.width', String(width));
    localStorage.setItem('pipe.annotation.block', String(block));
    localStorage.setItem('pipe.annotation.effect', effect);
  }, [color, width, block, effect]);

  useEffect(() => {
    if (!canvas.current) return;
    const visibleItems = draft?.id != null ? items.filter(i => i.id !== draft.id) : items;
    renderAnnotations(frame, visibleItems, rect, canvas.current);
    const item = visibleItems.find(i => i.id === selected);
    if (mode === 'select' && item) {
      const c = canvas.current.getContext('2d')!, b = bounds(item), pad = Math.max(5, item.width);
      c.save();
      c.strokeStyle = '#3b82f6';
      c.lineWidth = 1.5;
      c.setLineDash([4, 3]);
      c.strokeRect(b.x - pad, b.y - pad, b.width + pad * 2, b.height + pad * 2);
      c.setLineDash([]);
      c.fillStyle = '#fff';
      c.fillRect(b.x + b.width + pad - 4, b.y + b.height + pad - 4, 8, 8);
      c.strokeRect(b.x + b.width + pad - 4, b.y + b.height + pad - 4, 8, 8);
      c.restore();
    }
  }, [frame, items, rect, selected, mode, draft]);

  useEffect(() => {
    if (draft) setTimeout(() => textareaRef.current?.focus(), 0);
  }, [draft?.id, draft?.x, draft?.y]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopPropagation(); e.shiftKey ? redo() : undo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); e.stopPropagation(); redo(); }
      else if (mode === 'select' && selected !== null && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault(); e.stopPropagation();
        commit(items, items.filter(i => i.id !== selected));
        setSelected(null);
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [mode, selected, items, undo, redo, commit]);

  const point = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(rect.x, Math.min(rect.x + rect.width, (e.clientX - box.left) * frame.width / Math.max(1, box.width))),
      y: Math.max(rect.y, Math.min(rect.y + rect.height, (e.clientY - box.top) * frame.height / Math.max(1, box.height))),
    };
  };

  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || !mode) return;
    e.preventDefault();
    e.stopPropagation();
    if (draft) {
      commitDraft(draft);
      if (mode === 'text') return;
    }
    const p = point(e);
    if (mode === 'select') {
      const current = items.find(i => i.id === selected);
      const b = current && bounds(current), pad = current ? Math.max(5, current.width) : 5;
      if (current && b && Math.hypot(p.x - (b.x + b.width + pad), p.y - (b.y + b.height + pad)) < 12) {
        drag.current = { start: p, original: items, id: current.id, action: 'resize' };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      const hit = [...items].reverse().find(i => {
        const ib = bounds(i), ipad = Math.max(8, i.width * 4);
        return p.x >= ib.x - ipad && p.x <= ib.x + ib.width + ipad && p.y >= ib.y - ipad && p.y <= ib.y + ib.height + ipad;
      });
      setSelected(hit?.id ?? null);
      if (hit) {
        drag.current = { start: p, original: items, id: hit.id, action: 'move' };
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      return;
    }
    if (mode === 'text') {
      setDraft({ id: null, x: p.x, y: p.y, value: '', color, width });
      return;
    }
    const item: Annotation = {
      id: id.current++,
      tool: mode,
      points: [p, p],
      color,
      width,
      effect,
      blockSize: block,
      number: Math.max(0, ...items.filter(i => i.tool === 'step').map(i => i.number ?? 0)) + 1,
    };
    drag.current = { start: p, original: items, id: item.id, action: 'draw' };
    setItems([...items, item]);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    let p = point(e);
    if (d.action === 'draw') {
      if (e.shiftKey && (mode === 'rect' || mode === 'ellipse')) {
        const dx = p.x - d.start.x, dy = p.y - d.start.y, side = Math.max(Math.abs(dx), Math.abs(dy));
        p = { x: d.start.x + Math.sign(dx || 1) * side, y: d.start.y + Math.sign(dy || 1) * side };
      }
      if (e.shiftKey && mode === 'arrow') {
        const dx = p.x - d.start.x, dy = p.y - d.start.y;
        const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4, len = Math.hypot(dx, dy);
        p = { x: d.start.x + Math.cos(angle) * len, y: d.start.y + Math.sin(angle) * len };
      }
      setItems(old => old.map(i => (i.id !== d.id ? i : { ...i, points: i.tool === 'brush' || i.tool === 'mosaic' ? [...i.points, p] : [d.start, p] })));
    } else {
      const dx = p.x - d.start.x, dy = p.y - d.start.y;
      setItems(d.original.map(i => {
        if (i.id !== d.id) return i;
        const b = bounds(i);
        const sx = Math.max(0.05, (b.width + dx) / Math.max(1, b.width));
        const sy = Math.max(0.05, (b.height + dy) / Math.max(1, b.height));
        return {
          ...i,
          width: d.action === 'resize' && (i.tool === 'text' || i.tool === 'step') ? Math.max(1, i.width * Math.max(sx, sy)) : i.width,
          points: i.points.map(q => (d.action === 'move' ? { x: q.x + dx, y: q.y + dy } : { x: b.x + (q.x - b.x) * sx, y: b.y + (q.y - b.y) * sy })),
        };
      }));
    }
  };

  const end = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    drag.current = null;
    setItems(current => {
      if (JSON.stringify(current) !== JSON.stringify(d.original)) {
        setPast(p => [...p, d.original]);
        setFuture([]);
      }
      return current;
    });
  };

  const editText = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.stopPropagation();
    const item = items.find(i => i.id === selected && i.tool === 'text');
    if (!item || !item.points[0]) return;
    setDraft({ id: item.id, x: item.points[0].x, y: item.points[0].y, value: item.text ?? '', color: item.color, width: item.width });
  };

  const showColor = mode !== null && mode !== 'select' && mode !== 'mosaic';
  const showSize = mode !== null && mode !== 'select';

  const toolbar = (
    <div className="ann-bar" onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      {TOOLS.map(({ value, title, icon }) => (
        <button
          key={title}
          type="button"
          title={title}
          aria-label={title}
          aria-pressed={mode === value}
          className={`ann-btn${mode === value ? ' active' : ''}`}
          onClick={() => { if (draft) commitDraft(draft); setMode(value); setSelected(null); }}
        >
          {icon}
        </button>
      ))}

      {showColor && (
        <>
          <span className="ann-sep" />
          <div className="ann-swatches" role="group" aria-label="标注颜色">
            {PRESET_COLORS.map(c => (
              <button
                key={c}
                type="button"
                title={`颜色 ${c}`}
                aria-label={`颜色 ${c}`}
                className={`ann-swatch${color.toLowerCase() === c ? ' active' : ''}`}
                style={{ background: c }}
                onClick={() => { setColor(c); if (draft) setDraft({ ...draft, color: c }); }}
              />
            ))}
            <label className="ann-color-custom" title="自定义颜色">
              <input aria-label="自定义颜色" type="color" value={color} onChange={e => { setColor(e.target.value); if (draft) setDraft({ ...draft, color: e.target.value }); }} />
            </label>
          </div>
        </>
      )}

      {showSize && (
        <>
          <span className="ann-sep" />
          <div className="ann-sizes" role="group" aria-label="线条粗细">
            {STROKE_SIZES.map(([val, dot, label]) => (
              <button
                key={val}
                type="button"
                title={`粗细：${label}`}
                aria-label={`粗细：${label}`}
                className={`ann-size-btn${Math.abs(width - val) <= 1 ? ' active' : ''}`}
                onClick={() => { setWidth(val); if (draft) setDraft({ ...draft, width: val }); }}
              >
                <span style={{ width: dot, height: dot }} />
              </button>
            ))}
          </div>
        </>
      )}

      {mode === 'mosaic' && (
        <>
          <span className="ann-sep" />
          <div className="ann-seg" role="group" aria-label="打码模式">
            <button type="button" className={effect === 'mosaic' ? 'active' : ''} onClick={() => setEffect('mosaic')}>马赛克</button>
            <button type="button" className={effect === 'blur' ? 'active' : ''} onClick={() => setEffect('blur')}>模糊</button>
          </div>
          <div className="ann-seg" role="group" aria-label="打码粒度">
            {BLOCK_SIZES.map(([val, label]) => (
              <button key={val} type="button" className={block === val ? 'active' : ''} onClick={() => setBlock(val)}>{label}</button>
            ))}
          </div>
        </>
      )}

      <span className="ann-sep" />
      <button type="button" className="ann-btn" title="撤销 (Ctrl+Z)" aria-label="撤销" disabled={!past.length} onClick={undo}>
        <Ico><path d="M8.5 13 4.5 9l4-4" /><path d="M5 9h9a5 5 0 0 1 0 10h-2" /></Ico>
      </button>
      <button type="button" className="ann-btn" title="重做 (Ctrl+Y)" aria-label="重做" disabled={!future.length} onClick={redo}>
        <Ico><path d="m15.5 13 4-4-4-4" /><path d="M19 9h-9a5 5 0 0 0 0 10h2" /></Ico>
      </button>
    </div>
  );

  const canvasEl = canvas.current;
  const displayScaleX = canvasEl && frame.width ? canvasEl.clientWidth / frame.width : 1;
  const displayScaleY = canvasEl && frame.height ? canvasEl.clientHeight / frame.height : 1;
  const draftFontPx = draft ? Math.max(12, draft.width * 6) * displayScaleY : 18;
  const draftLines = draft ? draft.value.split('\n') : [''];
  const draftCols = Math.max(8, ...draftLines.map(l => l.length + 2));

  return (
    <>
      <canvas
        ref={canvas}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={editText}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          touchAction: 'none',
          pointerEvents: mode ? 'auto' : 'none',
          cursor: mode === 'select' ? 'move' : mode === 'text' ? 'text' : 'crosshair',
        }}
      />
      {draft && (
        <textarea
          ref={textareaRef}
          className="ann-text-box"
          aria-label="输入标注文字"
          placeholder="输入文字… (Ctrl+Enter 确认)"
          value={draft.value}
          rows={Math.max(1, draftLines.length)}
          style={{
            left: `${(draft.x / Math.max(1, frame.width)) * 100}%`,
            top: `${(draft.y / Math.max(1, frame.height)) * 100}%`,
            color: draft.color,
            fontSize: `${draftFontPx}px`,
            width: `${Math.max(110, draftCols * draftFontPx * 0.68)}px`,
            maxWidth: `${Math.max(120, (rect.x + rect.width - draft.x) * displayScaleX)}px`,
          }}
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.stopPropagation()}
          onChange={e => setDraft({ ...draft, value: e.target.value })}
          onBlur={() => commitDraft(draft)}
          onKeyDown={e => {
            e.stopPropagation();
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
      {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbarHost === undefined ? <div style={{ position: 'absolute', left: 0, bottom: 0 }}>{toolbar}</div> : null}
    </>
  );
});
