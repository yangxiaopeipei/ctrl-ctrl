import { useRef, useState } from 'react';
import { labels, useToolbarLayout, visibleGroups, type Slot } from './toolbarLayout';
import './ToolbarSettings.css';

const presets = [
  ['compact', '精简'],
  ['standard', '标准'],
  ['professional', '专业'],
  ['custom', '自定义'],
] as const;

export function ToolbarSettings() {
  const { layout, update, reset, pin, unpin, setDefault, reorder, recoverPreviousCustom, canRecoverPreviousCustom } =
    useToolbarLayout();
  const [dragging, setDragging] = useState<Slot | null>(null);
  const dragTarget = useRef<Slot | null>(null);
  const groups = visibleGroups(layout);
  const available = (Object.keys(labels) as Slot[]).filter(slot => !layout.slots.includes(slot));
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target >= 0 && target < groups.length) reorder(groups[index].slot, groups[target].slot);
  };
  const targetAt = (x: number, y: number): Slot | null => {
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-toolbar-slot]');
    const slot = row?.dataset.toolbarSlot;
    return groups.find(group => group.slot === slot)?.slot ?? null;
  };

  return (
    <div className="toolbar-settings">
      <div className="toolbar-settings__presets" aria-label="工具栏预设">
        <span>预设</span>
        {presets.map(([value, label]) => (
          <button
            type="button"
            className="btn"
            key={value}
            aria-pressed={layout.preset === value}
            onClick={() => update({ preset: value })}
          >
            {label}
          </button>
        ))}
      </div>
      <p>拖动左侧手柄或用箭头排序。点工具旁的小三角可切换同组工具，右键可单独固定。</p>
      <ol className="toolbar-settings__list" aria-label="已固定工具顺序">
        {groups.map(({ slot, current, choices }, index) => (
          <li
            className={`toolbar-settings__item${dragging === slot ? ' toolbar-settings__item--dragging' : ''}`}
            data-toolbar-slot={slot}
            key={slot}
          >
            <span
              className="toolbar-settings__handle"
              aria-hidden="true"
              onPointerDown={event => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                dragTarget.current = slot;
                setDragging(slot);
              }}
              onPointerMove={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  dragTarget.current = targetAt(event.clientX, event.clientY);
              }}
              onPointerUp={event => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const target = targetAt(event.clientX, event.clientY) ?? dragTarget.current;
                if (target && target !== slot) reorder(slot, target);
                dragTarget.current = null;
                setDragging(null);
                event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => {
                dragTarget.current = null;
                setDragging(null);
              }}
              onLostPointerCapture={() => {
                dragTarget.current = null;
                setDragging(null);
              }}
            >
              ⋮⋮
            </span>
            <span className="toolbar-settings__name">{labels[slot]}</span>
            {choices.length > 1 && (
              <select
                aria-label={`${labels[slot]}默认工具`}
                value={current}
                onChange={event => setDefault(event.target.value as Slot)}
              >
                {choices.map(choice => (
                  <option value={choice} key={choice}>
                    {labels[choice]}
                  </option>
                ))}
              </select>
            )}
            <div className="toolbar-settings__actions">
              <button
                type="button"
                className="btn"
                aria-label={`上移${labels[slot]}`}
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn"
                aria-label={`下移${labels[slot]}`}
                disabled={index === groups.length - 1}
                onClick={() => move(index, 1)}
              >
                ↓
              </button>
              <button type="button" className="btn" aria-label={`移除${labels[slot]}`} onClick={() => unpin(slot)}>
                移除
              </button>
            </div>
          </li>
        ))}
      </ol>
      {available.length > 0 && (
        <div>
          <p>添加工具</p>
          <div className="toolbar-settings__presets">
            {available.map(slot => (
              <button type="button" className="btn" key={slot} onClick={() => pin(slot)}>
                固定{labels[slot]}
              </button>
            ))}
          </div>
        </div>
      )}
      <label className="toolbar-settings__remember">
        <input type="checkbox" checked={layout.remember} onChange={event => update({ remember: event.target.checked })} />
        记住组内上次使用的工具
      </label>
      <div>
        <button type="button" className="btn" onClick={recoverPreviousCustom} disabled={!canRecoverPreviousCustom}>
          恢复上一个自定义布局
        </button>
        <button type="button" className="btn" onClick={reset}>
          恢复默认布局
        </button>
      </div>
    </div>
  );
}
