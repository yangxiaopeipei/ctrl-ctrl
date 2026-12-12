import { annotationFontSize, annotationStepSize, bounds, type Annotation, type AnnotationRect, type Point } from './annotation';

export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate';
export const clampValue = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
export const centerOf = (r: AnnotationRect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
export const pointInRect = (p: Point, r: AnnotationRect): boolean =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
export const clampPointToRect = (p: Point, r: AnnotationRect): Point => ({
  x: clampValue(p.x, r.x, r.x + r.width),
  y: clampValue(p.y, r.y, r.y + r.height),
});
export function clipSegmentToRect(a: Point, b: Point, rect: AnnotationRect): [Point, Point] | null {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  let start = 0,
    end = 1;
  for (const [p, q] of [
    [-dx, a.x - rect.x],
    [dx, rect.x + rect.width - a.x],
    [-dy, a.y - rect.y],
    [dy, rect.y + rect.height - a.y],
  ]) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) start = Math.max(start, t);
      else end = Math.min(end, t);
      if (start > end) return null;
    }
  }
  return [
    { x: a.x + start * dx, y: a.y + start * dy },
    { x: a.x + end * dx, y: a.y + end * dy },
  ];
}
export const nextStepAfterPlacement = (step: Annotation): number => (step.number ?? 1) + (step.stepAutoIncrement === false ? 0 : 1);
export function rotatePoint(p: Point, center: Point, degrees: number): Point {
  const a = (degrees * Math.PI) / 180,
    x = p.x - center.x,
    y = p.y - center.y;
  return { x: center.x + x * Math.cos(a) - y * Math.sin(a), y: center.y + x * Math.sin(a) + y * Math.cos(a) };
}
export function visualBounds(item: Annotation): AnnotationRect {
  const b = bounds(item),
    c = centerOf(b);
  const points = [
    { x: b.x, y: b.y },
    { x: b.x + b.width, y: b.y },
    { x: b.x + b.width, y: b.y + b.height },
    { x: b.x, y: b.y + b.height },
  ].map(p => rotatePoint(p, c, item.rotation ?? 0));
  const xs = points.map(p => p.x),
    ys = points.map(p => p.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}
export function unionBounds(items: Annotation[]): AnnotationRect {
  if (!items.length) return { x: 0, y: 0, width: 0, height: 0 };
  const bs = items.map(visualBounds),
    x = Math.min(...bs.map(b => b.x)),
    y = Math.min(...bs.map(b => b.y));
  return { x, y, width: Math.max(...bs.map(b => b.x + b.width)) - x, height: Math.max(...bs.map(b => b.y + b.height)) - y };
}
const distanceToSegment = (p: Point, a: Point, b: Point) => {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const t = clampValue(((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
};
const nearPath = (p: Point, points: Point[], tolerance: number) =>
  points.length === 1
    ? Math.hypot(p.x - points[0].x, p.y - points[0].y) <= tolerance
    : points.some((point, i) => i > 0 && distanceToSegment(p, points[i - 1], point) <= tolerance);
const quadratic = (a: Point, c: Point, b: Point): Point[] => {
  const length = Math.hypot(c.x - a.x, c.y - a.y) + Math.hypot(b.x - c.x, b.y - c.y);
  const count = Math.max(8, Math.min(256, Math.ceil(length / 4)));
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = i / count,
      s = 1 - t;
    return { x: s * s * a.x + 2 * s * t * c.x + t * t * b.x, y: s * s * a.y + 2 * s * t * c.y + t * t * b.y };
  });
};
const inside = (p: Point, r: AnnotationRect, pad = 0) =>
  p.x >= r.x - pad && p.x <= r.x + r.width + pad && p.y >= r.y - pad && p.y <= r.y + r.height + pad;

export function hitAnnotation(item: Annotation, p: Point, clip?: AnnotationRect): boolean {
  const a = item.points[0];
  if (!a) return false;
  const b = item.points[1] ?? a,
    r = bounds(item),
    q = rotatePoint(p, centerOf(r), -(item.rotation ?? 0));
  const tolerance = Math.max(4, (item.borderWidth ?? item.width) / 2 + 3);
  const filled = Boolean(item.fillColor) && (item.fillOpacity ?? 1) > 0;
  const line = (points: Point[], width = tolerance) => nearPath(q, points, width);
  if (item.tool === 'arrow') {
    const style = item.arrowStyle ?? 'open',
      len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1.5) return false;
    let path = [a, b],
      from = a,
      start = b;
    if (style === 'elbow') {
      const x = item.points[2]?.x ?? b.x,
        first = { x, y: a.y },
        last = { x, y: b.y };
      path = [a, first, last, b];
      from = Math.abs(b.x - x) > 0.01 ? last : first;
      start = first;
    } else if (style === 'curved') {
      const c = controlPoint(item)!;
      path = quadratic(a, c, b);
      from = c;
      start = c;
    }
    if (line(path)) return true;
    const head = (origin: Point, tip: Point) => {
      if (item.arrowHead === 'none') return false;
      const angle = Math.atan2(tip.y - origin.y, tip.x - origin.x),
        size = Math.min(len * 0.48, item.arrowHeadWidth ?? Math.max(12, item.width * 3.6));
      const left = { x: tip.x - Math.cos(angle - Math.PI / 5.5) * size, y: tip.y - Math.sin(angle - Math.PI / 5.5) * size };
      const right = { x: tip.x - Math.cos(angle + Math.PI / 5.5) * size, y: tip.y - Math.sin(angle + Math.PI / 5.5) * size };
      return (
        line([left, tip, right]) ||
        ((item.arrowHead === 'filled' || item.arrowHead === 'triangle' || style === 'filled') && pointInTriangle(q, left, tip, right))
      );
    };
    return head(from, b) || (style === 'double' && head(start, a));
  }
  if (
    item.tool === 'brush' ||
    item.tool === 'highlighter' ||
    item.tool === 'line' ||
    item.tool === 'eraser' ||
    (item.tool === 'mosaic' && item.mosaicShape !== 'rect')
  ) {
    const points = item.tool === 'line' ? [a, item.points[item.points.length - 1]] : item.points;
    let path = points;
    if (points.length > 2 && item.tool !== 'line' && (item.tool === 'mosaic' || (item.smoothing !== false && item.smoothing !== 0))) {
      path = [points[0]];
      let previous = points[0];
      for (let i = 1; i < points.length - 1; i++) {
        const end = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 };
        path.push(...quadratic(previous, points[i], end).slice(1));
        previous = end;
      }
      path.push(points[points.length - 1]);
    }
    return line(path, item.tool === 'mosaic' ? Math.max(10, item.width * 8) / 2 + 3 : tolerance);
  }
  if (item.tool === 'step') {
    const radius = annotationStepSize(item) / 2,
      shape = item.stepShape ?? item.stepStyle ?? 'circle';
    return (
      (item.leader && line([a, item.points[item.points.length - 1]])) ||
      (shape === 'square' || shape === 'rounded'
        ? inside(q, { x: a.x - radius, y: a.y - radius, width: radius * 2, height: radius * 2 }, tolerance)
        : Math.hypot(q.x - a.x, q.y - a.y) <= radius + tolerance)
    );
  }
  if (item.tool === 'magnifier') return Math.hypot(q.x - a.x, q.y - a.y) <= r.width / 2 + tolerance;
  if (item.tool === 'watermark') {
    const mark = { ...item, text: item.watermarkText ?? item.text },
      size = bounds(mark);
    const hitAt = (x: number, y: number) =>
      inside(rotatePoint(q, { x, y }, -(item.watermarkAngle ?? 0)), { x, y, width: size.width, height: size.height }, tolerance);
    if (!item.watermarkTiled || !clip) return hitAt(a.x, a.y);
    const spacing =
      item.watermarkSpacing != null && Number.isFinite(item.watermarkSpacing) ? Math.max(20, item.watermarkSpacing) : undefined;
    const w = spacing ?? Math.max(80, size.width + 60),
      h = spacing ?? Math.max(60, annotationFontSize(item) * 4);
    for (let y = clip.y - clip.height; y < clip.y + clip.height * 2; y += h)
      for (let x = clip.x - clip.width; x < clip.x + clip.width * 2; x += w) if (hitAt(x, y)) return true;
    return false;
  }
  if (item.tool === 'ellipse') {
    const rx = r.width / 2,
      ry = r.height / 2;
    if (!rx || !ry) return line([a, b]);
    const angle = Math.atan2((q.y - r.y - ry) / ry, (q.x - r.x - rx) / rx);
    const edge = { x: r.x + rx + rx * Math.cos(angle), y: r.y + ry + ry * Math.sin(angle) };
    return (
      (filled && ((q.x - r.x - rx) / rx) ** 2 + ((q.y - r.y - ry) / ry) ** 2 <= 1) ||
      Math.hypot(q.x - edge.x, q.y - edge.y) <= tolerance
    );
  }
  if (item.tool === 'rect' || item.tool === 'callout') {
    if (item.tool === 'callout' && item.calloutTail !== false) {
      const tip = controlPoint(item)!;
      if (line([{ x: r.x + r.width * 0.35, y: r.y + r.height }, tip, { x: r.x + r.width * 0.5, y: r.y + r.height }])) return true;
    }
    if ((filled || (item.tool === 'callout' && item.text)) && inside(q, r, tolerance)) return true;
    return (
      inside(q, r, tolerance) &&
      !inside(q, {
        x: r.x + tolerance,
        y: r.y + tolerance,
        width: Math.max(0, r.width - 2 * tolerance),
        height: Math.max(0, r.height - 2 * tolerance),
      })
    );
  }
  if (item.tool === 'spotlight') return clip ? inside(q, clip) && !inside(q, r) : false;
  return inside(q, r, tolerance);
}
function pointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const cross = (u: Point, v: Point) => (p.x - v.x) * (u.y - v.y) - (u.x - v.x) * (p.y - v.y);
  const x = cross(a, b),
    y = cross(b, c),
    z = cross(c, a);
  return !(x < 0 || y < 0 || z < 0) || !(x > 0 || y > 0 || z > 0);
}
export function availableStepNumber(items: Annotation[], start: number): number {
  const reserved = new Set(items.filter(i => i.tool === 'step' && i.locked).map(i => i.number ?? i.stepStart ?? 1));
  let next = Math.max(1, Math.floor(start) || 1);
  while (reserved.has(next)) next++;
  return next;
}
export function renumberSteps(items: Annotation[], start: number): { items: Annotation[]; next: number } {
  const reserved = new Set(items.filter(i => i.tool === 'step' && i.locked).map(i => i.number ?? i.stepStart ?? 1));
  let next = Math.max(1, Math.floor(start) || 1);
  const advance = () => {
    while (reserved.has(next)) next++;
  };
  const result = items.map(i => {
    if (i.tool !== 'step' || i.locked) return i;
    advance();
    return { ...i, number: next++ };
  });
  advance();
  return { items: result, next };
}
export function handles(b: AnnotationRect, gap: number): Record<Handle, Point> {
  const x = b.x,
    y = b.y,
    w = b.width,
    h = b.height;
  return {
    nw: { x, y },
    n: { x: x + w / 2, y },
    ne: { x: x + w, y },
    e: { x: x + w, y: y + h / 2 },
    se: { x: x + w, y: y + h },
    s: { x: x + w / 2, y: y + h },
    sw: { x, y: y + h },
    w: { x, y: y + h / 2 },
    rotate: { x: x + w / 2, y: y - gap },
  };
}
export function controlPoint(item: Annotation): Point | null {
  const [a, b, control] = item.points;
  if (!a || !b) return null;
  if (item.tool === 'step' && item.leader) return b;
  if (item.tool === 'arrow' && item.arrowStyle === 'elbow') return control ?? { x: b.x, y: (a.y + b.y) / 2 };
  if (item.tool === 'arrow' && item.arrowStyle === 'curved')
    return control ?? { x: (a.x + b.x) / 2 - (b.y - a.y) * 0.25, y: (a.y + b.y) / 2 + (b.x - a.x) * 0.25 };
  if (item.tool === 'callout' && item.calloutTail !== false)
    return (
      control ?? { x: Math.min(a.x, b.x) + Math.abs(b.x - a.x) * 0.2, y: Math.max(a.y, b.y) + Math.max(12, Math.abs(b.y - a.y) * 0.2) }
    );
  return null;
}
export function translate(item: Annotation, dx: number, dy: number): Annotation {
  return { ...item, points: item.points.map(p => ({ x: p.x + dx, y: p.y + dy })) };
}
export function scaleItem(item: Annotation, from: AnnotationRect, to: AnnotationRect): Annotation {
  const sx = to.width / Math.max(1, from.width),
    sy = to.height / Math.max(1, from.height);
  const points = item.points.map(p => ({ x: to.x + (p.x - from.x) * sx, y: to.y + (p.y - from.y) * sy }));
  if (item.tool === 'text' || item.tool === 'callout')
    return { ...item, points, fontSize: clampValue(annotationFontSize(item) * Math.max(sx, sy), 8, 300) };
  if (item.tool === 'step') return { ...item, points, stepSize: clampValue(annotationStepSize(item) * Math.max(sx, sy), 8, 300) };
  return { ...item, points };
}
export function resizeBounds(b: AnnotationRect, handle: Handle, dx: number, dy: number, proportional: boolean): AnnotationRect {
  let l = b.x,
    r = b.x + b.width,
    t = b.y,
    bottom = b.y + b.height;
  if (handle.includes('w')) l = Math.min(r - 1, l + dx);
  if (handle.includes('e')) r = Math.max(l + 1, r + dx);
  if (handle.includes('n')) t = Math.min(bottom - 1, t + dy);
  if (handle.includes('s')) bottom = Math.max(t + 1, bottom + dy);
  if (proportional && b.width > 0 && b.height > 0 && handle.length === 2) {
    const scale = Math.max((r - l) / b.width, (bottom - t) / b.height);
    if (handle.includes('w')) l = r - b.width * scale;
    else r = l + b.width * scale;
    if (handle.includes('n')) t = bottom - b.height * scale;
    else bottom = t + b.height * scale;
  }
  return { x: l, y: t, width: r - l, height: bottom - t };
}
