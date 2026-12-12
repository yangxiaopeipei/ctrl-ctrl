import { ToolIcon } from './ToolIcon';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import type { Tool } from './annotation';
import type { Rect } from './geometry';
import { labels, useToolbarLayout, visibleGroups, type Slot } from './toolbarLayout';
import './hybridTools.css';

type Props = {
  mode: Tool | 'select' | null;
  mosaicMode?: string;
  onChoose: (slot: Slot) => void;
  onLive: (kind: 'gif' | 'scroll') => void;
  onCustomize: () => void;
  busy: boolean;
  work: Rect;
};

type Popup =
  | { kind: 'choices'; slot: Slot; choices: Slot[]; x: number; y: number; above: number }
  | { kind: 'context'; slot: Slot; x: number; y: number };

const shortcuts: Partial<Record<Slot, string>> = {
  select: 'V',
  rect: 'R',
  ellipse: 'E',
  arrow: 'A',
  brush: 'B',
  highlighter: 'H',
  step: 'N',
  mosaic: 'M',
  line: 'L',
};

function title(slot: Slot) {
  return `${labels[slot]}${shortcuts[slot] ? ` (${shortcuts[slot]})` : ''}`;
}

export function HybridTools({ mode, mosaicMode, onChoose, onLive, onCustomize, busy, work }: Props) {
  const { layout, pin, unpin, setDefault, reorder, reset } = useToolbarLayout();
  const [popup, setPopup] = useState<Popup | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const popupRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ slot: Slot; x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const instance = useRef({});
  const groups = visibleGroups(layout);
  const active: Slot | null = mode === 'mosaic' && (mosaicMode === 'blur' || mosaicMode === 'solid') ? mosaicMode : mode;

  const open = (next: Popup) => {
    document.dispatchEvent(new CustomEvent('hybrid-popup-open', { detail: instance.current }));
    setPopup(next);
  };
  useEffect(() => {
    const other = (event: Event) => {
      if ((event as CustomEvent).detail !== instance.current) setPopup(null);
    };
    document.addEventListener('hybrid-popup-open', other);
    return () => document.removeEventListener('hybrid-popup-open', other);
  }, []);
  useEffect(() => {
    if (!popup) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || popupRef.current?.contains(target) || rootRef.current?.contains(target)) return;
      setPopup(null);
      if (target.closest('.ss-input, canvas')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        if (
          popup.kind !== 'choices' ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.repeat ||
          event.isComposing
        )
          return;
        if (event.target instanceof HTMLElement && event.target.matches('input, textarea, select, [contenteditable=true]')) return;
        const slot = popup.choices.find(choice => shortcuts[choice] === event.key.toUpperCase());
        if (!slot) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        choose(slot);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      setPopup(null);
      void invoke('screenshot_ack_escape').catch(() => {});
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [popup]);
  useLayoutEffect(() => {
    if (!popup || !popupRef.current) return;
    const box = popupRef.current.getBoundingClientRect();
    const left = Math.max(work.x, Math.min(popup.x, work.x + work.width - box.width));
    const preferredTop = popup.kind === 'choices' && popup.y + box.height > work.y + work.height ? popup.above - box.height : popup.y;
    const top = Math.max(work.y, Math.min(preferredTop, work.y + work.height - box.height));
    setPosition({ left, top });
  }, [popup, work.x, work.y, work.width, work.height]);

  const choose = (slot: Slot) => {
    if (busy) return;
    if (layout.remember && groups.some(g => g.choices.length > 1 && g.choices.includes(slot) && g.current !== slot)) setDefault(slot);
    setPopup(null);
    if (slot === 'gif' || slot === 'scroll') onLive(slot);
    else onChoose(slot);
  };
  const context = (event: ReactMouseEvent, slot: Slot) => {
    event.preventDefault();
    event.stopPropagation();
    open({ kind: 'context', slot, x: event.clientX, y: event.clientY });
  };
  const groupIsPinned = (slot: Slot) => layout.slots.includes(slot);
  return (
    <>
      <div
        className="hybrid-tools"
        ref={rootRef}
        role="toolbar"
        aria-label="标注工具"
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {groups.map(({ slot, current, choices }) => {
          const selected = active !== null && choices.includes(active);
          const shown = selected ? active : current;
          return (
            <div
              className={`hybrid-tool-group${selected ? ' is-active' : ''}`}
              key={slot}
              data-hybrid-slot={slot}
              onPointerDown={event => {
                if (event.button !== 0) return;
                (event.target as Element).closest('button')?.setPointerCapture(event.pointerId);
                suppressClick.current = false;
                drag.current = { slot, x: event.clientX, y: event.clientY, moved: false };
              }}
              onPointerMove={event => {
                const state = drag.current;
                if (state && !state.moved && Math.hypot(event.clientX - state.x, event.clientY - state.y) > 5) {
                  state.moved = true;
                  setPopup(null);
                }
              }}
              onPointerUp={event => {
                const state = drag.current;
                drag.current = null;
                if (!state?.moved) return;
                suppressClick.current = true;
                const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-hybrid-slot]');
                const to = target?.dataset.hybridSlot as Slot | undefined;
                if (to && to !== state.slot) reorder(state.slot, to);
              }}
              onPointerCancel={() => {
                drag.current = null;
              }}
              onClickCapture={event => {
                if (suppressClick.current) {
                  suppressClick.current = false;
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
            >
              <button
                type="button"
                className="hybrid-tool-button"
                title={title(shown)}
                aria-label={title(shown)}
                aria-pressed={selected}
                aria-disabled={busy}
                onClick={() => choose(shown)}
                onContextMenu={event => context(event, shown)}
              >
                <ToolIcon name={shown} />
              </button>
              {choices.length > 1 && (
                <button
                  type="button"
                  className="hybrid-tool-expand"
                  title={`${labels[slot]}选项`}
                  aria-label={`${labels[slot]}选项`}
                  aria-expanded={popup?.kind === 'choices' && popup.slot === slot}
                  onClick={event => {
                    if (popup?.kind === 'choices' && popup.slot === slot) {
                      setPopup(null);
                      return;
                    }
                    const box = event.currentTarget.parentElement!.getBoundingClientRect();
                    open({ kind: 'choices', slot, choices, x: box.left, y: box.bottom + 5, above: box.top - 5 });
                  }}
                  onContextMenu={event => context(event, shown)}
                >
                  <svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
                    <path d="m2 4 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </button>
              )}
            </div>
          );
        })}
      </div>
      {popup &&
        createPortal(
          <div
            ref={popupRef}
            data-hybrid-popup
            className="hybrid-popup"
            role="menu"
            style={{ left: position.left, top: position.top, maxWidth: Math.max(0, work.width), maxHeight: Math.max(0, work.height) }}
            onContextMenu={event => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            {popup.kind === 'choices' ? (
              popup.choices.map(choice => (
                <button
                  key={choice}
                  type="button"
                  role="menuitem"
                  className={`hybrid-menu-item${active === choice ? ' is-active' : ''}`}
                  aria-disabled={busy}
                  onClick={() => choose(choice)}
                  onContextMenu={event => context(event, choice)}
                >
                  <ToolIcon name={choice} />
                  <span>{labels[choice]}</span>
                  {shortcuts[choice] && <kbd>{shortcuts[choice]}</kbd>}
                  {active === choice && (
                    <span className="hybrid-check">
                      <ToolIcon name="confirm" />
                    </span>
                  )}
                </button>
              ))
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="hybrid-menu-item"
                  onClick={() => {
                    if (groupIsPinned(popup.slot)) unpin(popup.slot);
                    else pin(popup.slot);
                    setPopup(null);
                  }}
                >
                  {groupIsPinned(popup.slot) ? '从工具栏取消固定' : '固定到工具栏'}
                </button>
                {groups.some(g => g.choices.length > 1 && g.choices.includes(popup.slot)) && (
                  <button
                    type="button"
                    role="menuitem"
                    className="hybrid-menu-item"
                    onClick={() => {
                      setDefault(popup.slot);
                      setPopup(null);
                    }}
                  >
                    设为组默认工具
                  </button>
                )}
                <div className="hybrid-menu-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="hybrid-menu-item"
                  onClick={() => {
                    setPopup(null);
                    onCustomize();
                  }}
                >
                  自定义工具栏…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="hybrid-menu-item"
                  onClick={() => {
                    reset();
                    setPopup(null);
                  }}
                >
                  恢复默认布局
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
