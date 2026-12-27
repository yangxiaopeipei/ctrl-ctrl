import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { placeFloatingPanel, type Rect } from './geometry';
import { ToolIcon } from './ToolIcon';
import { labels } from './toolbarLayout';
import type { Tool } from './annotation';
import './FloatingProperties.css';

type Props = { toolbar: HTMLElement | null; work: Rect; selection?: Rect | null; drawing: boolean; tool: Tool | null; children: ReactNode };
type Position = { x: number; y: number };

export function FloatingProperties({ toolbar, work, selection, drawing, tool, children }: Props) {
  const visible = tool !== null;
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; origin: Position } | null>(null);
  const [position, setPosition] = useState<Position>({ x: work.x, y: work.y });
  const [pinned, setPinned] = useState(false);
  const positionRef = useRef(position);
  positionRef.current = position;

  const selX = selection?.x;
  const selY = selection?.y;
  const selW = selection?.width;
  const selH = selection?.height;

  const place = useCallback(
    (requested?: Position) => {
      const el = panel.current;
      if (!el || !visible) return;
      const bounds = toolbar?.getBoundingClientRect();
      const width = el.offsetWidth,
        height = el.offsetHeight;
      let next: Position;
      if (requested) {
        next = {
          x: Math.max(work.x, Math.min(requested.x, Math.max(work.x, work.x + work.width - width))),
          y: Math.max(work.y, Math.min(requested.y, Math.max(work.y, work.y + work.height - height))),
        };
      } else {
        const anchor: Rect = bounds
          ? { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height }
          : { x: work.x, y: work.y, width: 0, height: 0 };
        const avoid =
          selX !== undefined && selY !== undefined && selW !== undefined && selH !== undefined
            ? { x: selX, y: selY, width: selW, height: selH }
            : null;
        next = placeFloatingPanel(anchor, avoid, width, height, work);
      }
      setPosition(old => (old.x === next.x && old.y === next.y ? old : next));
    },
    [toolbar, visible, work.x, work.y, work.width, work.height, selX, selY, selW, selH],
  );

  useLayoutEffect(() => {
    const update = () => place(pinned ? positionRef.current : undefined);
    update();
    const resize = new ResizeObserver(update);
    if (panel.current) resize.observe(panel.current);
    if (toolbar) resize.observe(toolbar);
    const mutation = new MutationObserver(update);
    if (toolbar) mutation.observe(toolbar, { attributes: true, attributeFilter: ['style', 'class'] });
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [place, pinned]);

  return createPortal(
    <div
      ref={panel}
      className={`floating-properties${drawing ? ' floating-properties--drawing' : ''}`}
      style={{
        left: position.x,
        top: position.y,
        maxWidth: work.width,
        maxHeight: work.height,
        display: visible ? undefined : 'none',
      }}
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onContextMenu={e => e.stopPropagation()}
    >
      <div
        className="floating-properties__header"
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest('button')) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, origin: positionRef.current };
          setPinned(true);
        }}
        onPointerMove={e => {
          if (!drag.current) return;
          place({ x: drag.current.origin.x + e.clientX - drag.current.x, y: drag.current.origin.y + e.clientY - drag.current.y });
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        {tool && (
          <strong>
            <ToolIcon name={tool} />
            {labels[tool]}
          </strong>
        )}
        <ToolIcon name="grip" />
        <button
          type="button"
          aria-label={pinned ? '取消固定属性面板' : '固定属性面板'}
          aria-pressed={pinned}
          title={pinned ? '取消固定' : '固定位置'}
          onClick={() => setPinned(!pinned)}
        >
          <ToolIcon name="pin" />
        </button>
      </div>
      {children}
    </div>,
    document.body,
  );
}
