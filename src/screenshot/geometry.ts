export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export interface Monitor extends Rect { work_x: number; work_y: number; work_w: number; work_h: number; scale_factor: number }

export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
export function normalize(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}
export function within(rect: Rect, bounds: Rect): Rect {
  const width = clamp(Math.round(rect.width), 1, bounds.width);
  const height = clamp(Math.round(rect.height), 1, bounds.height);
  return { x: clamp(Math.round(rect.x), bounds.x, bounds.x + bounds.width - width), y: clamp(Math.round(rect.y), bounds.y, bounds.y + bounds.height - height), width, height };
}
// Keep the opposite corner fixed when a locked selection is resized.
export function fitRatio(rect: Rect, ratio: number, handle: string, bounds: Rect): Rect {
  const west = handle.includes('w'), north = handle.includes('n');
  const x = west ? rect.x + rect.width : rect.x, y = north ? rect.y + rect.height : rect.y;
  const maxWidth = west ? x - bounds.x : bounds.x + bounds.width - x;
  const maxHeight = north ? y - bounds.y : bounds.y + bounds.height - y;
  const requested = handle === 'n' || handle === 's' ? rect.height * ratio : rect.width;
  const width = Math.min(requested, maxWidth, maxHeight * ratio), height = width / ratio;
  return within({ x: west ? x - width : x, y: north ? y - height : y, width, height }, bounds);
}
export function intersect(rect: Rect, bounds: Rect): Rect | null {
  const left = Math.max(Math.round(rect.x), bounds.x);
  const top = Math.max(Math.round(rect.y), bounds.y);
  const right = Math.min(Math.round(rect.x + rect.width), bounds.x + bounds.width);
  const bottom = Math.min(Math.round(rect.y + rect.height), bounds.y + bounds.height);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}
export function contains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
}
export function monitorAt(point: Point, monitors: Monitor[]): Monitor | undefined {
  return monitors.find(m => contains(m, point)) ?? monitors[0];
}
export function placeToolbar(rect: Rect, width: number, height: number, work: Rect): Point {
  const x = clamp(rect.x + rect.width - width, work.x, Math.max(work.x, work.x + work.width - width));
  const below = rect.y + rect.height + 8;
  const y = below + height <= work.y + work.height ? below : rect.y - height - 8 >= work.y ? rect.y - height - 8 : clamp(rect.y + rect.height - height - 8, work.y, Math.max(work.y, work.y + work.height - height));
  return { x, y };
}
export function placeMagnifier(point: Point, width: number, height: number, bounds: Rect): Point {
  const x = point.x + 20 + width <= bounds.x + bounds.width ? point.x + 20 : point.x - width - 20;
  const y = point.y + 20 + height <= bounds.y + bounds.height ? point.y + 20 : point.y - height - 20;
  return { x: clamp(x, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - width)), y: clamp(y, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - height)) };
}
export function placeTip(cursorY: number, tipHeight: number, work: Rect): Point {
  const topY = work.y + 12;
  const bottomY = Math.max(topY, work.y + work.height - tipHeight - 14);
  const dodgeZone = Math.min(200, work.height * 0.34);
  return {
    x: work.x + work.width / 2,
    y: cursorY < work.y + dodgeZone ? bottomY : topY,
  };
}
export interface SnapResult { rect: Rect; snapX: number | null; snapY: number | null }

// Snap a single dragged point (e.g. moving corner during new selection) to nearby target edges.
export function snapPoint(point: Point, targets: Rect[], disabled = false, threshold = 10): { point: Point; snapX: number | null; snapY: number | null } {
  if (disabled) return { point, snapX: null, snapY: null };
  let bestX = threshold, snapX: number | null = null;
  let bestY = threshold, snapY: number | null = null;
  for (const r of targets) {
    for (const vx of [r.x, r.x + r.width]) {
      const d = Math.abs(vx - point.x);
      if (d < bestX) { bestX = d; snapX = vx; }
    }
    for (const vy of [r.y, r.y + r.height]) {
      const d = Math.abs(vy - point.y);
      if (d < bestY) { bestY = d; snapY = vy; }
    }
  }
  return { point: { x: snapX ?? point.x, y: snapY ?? point.y }, snapX, snapY };
}

// Align the closest moving edge to a monitor, work area, window, or UI element edge.
export function snapSelection(rect: Rect, targets: Rect[], disabled = false, moving: 'move' | string = 'move', threshold = 10): SnapResult {
  if (disabled) return { rect, snapX: null, snapY: null };
  const out = { ...rect };
  const snap = (edges: number[], values: number[]) => {
    let best = threshold, delta = 0, target: number | null = null;
    for (const edge of edges) for (const value of values) {
      const dist = Math.abs(value - edge);
      if (dist < best) { best = dist; delta = value - edge; target = value; }
    }
    return { delta, target };
  };
  const xs = targets.flatMap(r => [r.x, r.x + r.width]);
  const ys = targets.flatMap(r => [r.y, r.y + r.height]);
  let snapX: number | null = null, snapY: number | null = null;
  if (moving === 'move') {
    const sx = snap([out.x, out.x + out.width], xs);
    const sy = snap([out.y, out.y + out.height], ys);
    out.x += sx.delta; out.y += sy.delta;
    snapX = sx.target; snapY = sy.target;
  } else {
    if (moving.includes('w')) { const s = snap([out.x], xs); out.x += s.delta; out.width -= s.delta; snapX = s.target; }
    if (moving.includes('e')) { const s = snap([out.x + out.width], xs); out.width += s.delta; if (s.target !== null) snapX = s.target; }
    if (moving.includes('n')) { const s = snap([out.y], ys); out.y += s.delta; out.height -= s.delta; snapY = s.target; }
    if (moving.includes('s')) { const s = snap([out.y + out.height], ys); out.height += s.delta; if (s.target !== null) snapY = s.target; }
  }
  return { rect: out, snapX, snapY };
}
export function formatColor(r: number, g: number, b: number, format: number): string {
  if (format === 0) return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  if (format === 1) return `rgb(${r}, ${g}, ${b})`;
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue), min = Math.min(red, green, blue), d = max - min, light = (max + min) / 2;
  let hue = 0;
  if (d) hue = max === red ? ((green - blue) / d) % 6 : max === green ? (blue - red) / d + 2 : (red - green) / d + 4;
  return `hsl(${Math.round((hue * 60 + 360) % 360)}, ${Math.round((d ? d / (1 - Math.abs(2 * light - 1)) : 0) * 100)}%, ${Math.round(light * 100)}%)`;
}
