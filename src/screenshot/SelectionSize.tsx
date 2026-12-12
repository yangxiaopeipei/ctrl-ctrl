import { useState } from 'react';
import { within, type Rect } from './geometry';

type Props = {
  rect: Rect;
  bounds: Rect;
  ratio: number;
  apply: (rect: Rect, ratio: number) => void;
  close: () => void;
};

export function SelectionSize({ rect, bounds, ratio, apply, close }: Props) {
  const [size, setSize] = useState(rect);
  const [lock, setLock] = useState(ratio);
  const update = (field: keyof Rect, value: number) => {
    const next = { ...size, [field]: value };
    if (lock && field === 'width') next.height = Math.round(value / lock);
    if (lock && field === 'height') next.width = Math.round(value * lock);
    setSize(next);
  };
  const fit = (width: number, height: number, aspect: number) => {
    const scale = Math.min(1, bounds.width / width, bounds.height / height);
    setSize(within({ ...size, width: width * scale, height: height * scale }, bounds));
    setLock(aspect);
  };
  return (
    <form
      className="ss-precision"
      onSubmit={e => {
        e.preventDefault();
        apply(within(size, bounds), lock);
      }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') close();
      }}
    >
      <strong>精确选区 · 像素</strong>
      <div className="ss-coordinates">
        {(['x', 'y', 'width', 'height'] as const).map((field, i) => (
          <label key={field}>
            {['X', 'Y', '宽', '高'][i]}
            <input
              type="number"
              autoFocus={field === 'width'}
              required
              min={i < 2 ? 0 : 1}
              max={[bounds.width - 1, bounds.height - 1, bounds.width, bounds.height][i]}
              value={Number.isFinite(size[field]) ? size[field] : ''}
              onFocus={e => e.target.select()}
              onChange={e => update(field, e.target.valueAsNumber)}
            />
          </label>
        ))}
      </div>
      <div>
        {[
          [640, 480],
          [1280, 720],
          [1920, 1080],
        ].map(([w, h]) => (
          <button key={w} type="button" disabled={w > bounds.width || h > bounds.height} onClick={() => fit(w, h, 0)}>
            {w}×{h}
          </button>
        ))}
      </div>
      <div>
        {[
          [0, 1],
          [1, 1],
          [4, 3],
          [16, 9],
          [9, 16],
        ].map(([w, h]) => (
          <button
            key={w / h}
            type="button"
            aria-pressed={lock === w / h}
            onClick={() => (w ? fit(size.width || rect.width, ((size.width || rect.width) * h) / w, w / h) : setLock(0))}
          >
            {w ? `${w}:${h}` : '自由'}
          </button>
        ))}
      </div>
      <div>
        <button type="button" onClick={close}>
          取消
        </button>
        <button className="ss-apply" type="submit">
          应用
        </button>
      </div>
    </form>
  );
}
