export type Point = { x: number; y: number };
export type AnnotationRect = { x: number; y: number; width: number; height: number };
export type Tool = 'rect' | 'ellipse' | 'arrow' | 'brush' | 'text' | 'mosaic' | 'step';
export type Annotation = {
  id: number; tool: Tool; points: Point[]; color: string; width: number;
  text?: string; number?: number; effect?: 'mosaic' | 'blur'; blockSize?: number;
};

function stepRadius(width: number): number {
  return Math.max(11, Math.round(width * 3.5 + 3));
}

function isLightHex(color: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 195;
}

export function bounds(item: Annotation): AnnotationRect {
  const xs = item.points.map(p => p.x), ys = item.points.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  let width = Math.max(...xs) - x, height = Math.max(...ys) - y;
  if (item.tool === 'text') { width = Math.max(width, (item.text?.length ?? 0) * item.width * 3); height = Math.max(height, item.width * 6); }
  if (item.tool === 'step') { const r = stepRadius(item.width); return { x: x - r, y: y - r, width: r * 2, height: r * 2 }; }
  return { x, y, width, height };
}

function path(ctx: CanvasRenderingContext2D, points: Point[]) {
  ctx.beginPath();
  if (!points.length) return;
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 1) { ctx.lineTo(points[0].x + 0.01, points[0].y); return; }
  if (points.length === 2) { ctx.lineTo(points[1].x, points[1].y); return; }
  for (let i = 1; i < points.length - 1; i++) {
    const mx = (points[i].x + points[i + 1].x) * 0.5;
    const my = (points[i].y + points[i + 1].y) * 0.5;
    ctx.quadraticCurveTo(points[i].x, points[i].y, mx, my);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
}

function drawArrow(ctx: CanvasRenderingContext2D, a: Point, b: Point, width: number) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1.5) return;
  const angle = Math.atan2(dy, dx);
  const headLen = Math.min(len * 0.48, Math.max(12, width * 3.6));
  const spread = Math.PI / 5.5;

  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.moveTo(b.x - Math.cos(angle - spread) * headLen, b.y - Math.sin(angle - spread) * headLen);
  ctx.lineTo(b.x, b.y);
  ctx.lineTo(b.x - Math.cos(angle + spread) * headLen, b.y - Math.sin(angle + spread) * headLen);
  ctx.stroke();
}

function draw(ctx: CanvasRenderingContext2D, item: Annotation, source: HTMLCanvasElement) {
  const a = item.points[0], b = item.points[item.points.length - 1];
  if (!a || !b) return;
  ctx.save(); ctx.strokeStyle = item.color; ctx.fillStyle = item.color; ctx.lineWidth = item.width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (item.tool === 'rect') {
    const rx = Math.min(a.x, b.x), ry = Math.min(a.y, b.y), rw = Math.abs(b.x - a.x), rh = Math.abs(b.y - a.y);
    const radius = Math.min(4, rw * 0.25, rh * 0.25);
    ctx.shadowColor = 'rgba(0,0,0,0.22)'; ctx.shadowBlur = 3; ctx.shadowOffsetY = 1;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(rx, ry, rw, rh, radius);
    else ctx.rect(rx, ry, rw, rh);
    ctx.stroke();
  } else if (item.tool === 'ellipse') {
    ctx.shadowColor = 'rgba(0,0,0,0.22)'; ctx.shadowBlur = 3; ctx.shadowOffsetY = 1;
    ctx.beginPath(); ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2); ctx.stroke();
  } else if (item.tool === 'arrow') {
    ctx.shadowColor = 'rgba(0,0,0,0.28)'; ctx.shadowBlur = 4; ctx.shadowOffsetY = 1;
    drawArrow(ctx, a, b, item.width);
  } else if (item.tool === 'brush') {
    ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = 2; ctx.shadowOffsetY = 0.5;
    path(ctx, item.points); ctx.stroke();
  } else if (item.tool === 'text') {
    const fontSize = Math.max(12, item.width * 6);
    ctx.font = `600 ${fontSize}px "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.shadowColor = isLightHex(item.color) ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.28)';
    ctx.shadowBlur = 3; ctx.shadowOffsetY = 1;
    (item.text ?? '').split('\n').forEach((line, i) => ctx.fillText(line, a.x, a.y + i * fontSize * 1.25));
  } else if (item.tool === 'step') {
    const r = stepRadius(item.width);
    const light = isLightHex(item.color);
    const label = String(item.number ?? 1);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.34)'; ctx.shadowBlur = 5; ctx.shadowOffsetY = 1.5;
    ctx.beginPath(); ctx.arc(a.x, a.y, r, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.strokeStyle = light ? 'rgba(24,24,27,0.75)' : '#ffffff';
    ctx.lineWidth = Math.max(1.5, r * 0.13);
    ctx.beginPath(); ctx.arc(a.x, a.y, r - ctx.lineWidth * 0.35, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = light ? '#18181b' : '#ffffff';
    const fontPx = label.length >= 2 ? r * 0.96 : r * 1.15;
    ctx.font = `700 ${fontPx}px "Segoe UI", system-ui, -apple-system, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(label, a.x, a.y + r * 0.06);
  } else {
    const temp = document.createElement('canvas'); temp.width = source.width; temp.height = source.height;
    const t = temp.getContext('2d')!;
    if (item.effect === 'blur') {
      // Pad and smear edges before CSS blur so border pixels stay opaque and never bleed through the unredacted image.
      const radius = Math.max(2, item.blockSize ?? 8);
      const pad = Math.ceil(radius * 2);
      const sw = source.width, sh = source.height;
      const padded = document.createElement('canvas');
      padded.width = sw + pad * 2; padded.height = sh + pad * 2;
      const p = padded.getContext('2d')!;
      p.drawImage(source, pad, pad);
      p.drawImage(source, 0, 0, sw, 1, pad, 0, sw, pad);
      p.drawImage(source, 0, sh - 1, sw, 1, pad, pad + sh, sw, pad);
      p.drawImage(source, 0, 0, 1, sh, 0, pad, pad, sh);
      p.drawImage(source, sw - 1, 0, 1, sh, pad + sw, pad, pad, sh);
      p.drawImage(source, 0, 0, 1, 1, 0, 0, pad, pad);
      p.drawImage(source, sw - 1, 0, 1, 1, pad + sw, 0, pad, pad);
      p.drawImage(source, 0, sh - 1, 1, 1, 0, pad + sh, pad, pad);
      p.drawImage(source, sw - 1, sh - 1, 1, 1, pad + sw, pad + sh, pad, pad);
      const blurred = document.createElement('canvas');
      blurred.width = padded.width; blurred.height = padded.height;
      const bctx = blurred.getContext('2d')!;
      bctx.filter = `blur(${radius}px)`;
      bctx.drawImage(padded, 0, 0);
      t.drawImage(blurred, pad, pad, sw, sh, 0, 0, sw, sh);
    }
    else {
      const block = Math.max(2,item.blockSize ?? 10), small = document.createElement('canvas');
      small.width = Math.max(1,Math.ceil(source.width/block)); small.height = Math.max(1,Math.ceil(source.height/block));
      small.getContext('2d')!.drawImage(source,0,0,small.width,small.height);
      t.imageSmoothingEnabled = false; t.drawImage(small,0,0,small.width,small.height,0,0,source.width,source.height);
    }
    path(ctx,item.points); ctx.lineWidth = Math.max(10,item.width * 8); ctx.strokeStyle = ctx.createPattern(temp,'no-repeat')!; ctx.stroke();
  }
  ctx.restore();
}

/** Render in frame coordinates. Effects sample everything rendered before them. */
export function renderAnnotations(frame: HTMLCanvasElement, items: Annotation[], rect: AnnotationRect, overlay?: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas'); canvas.width = frame.width; canvas.height = frame.height;
  const ctx = canvas.getContext('2d')!; ctx.drawImage(frame,0,0);
  const out = overlay?.getContext('2d');
  if (overlay && out) { if (overlay.width !== frame.width) overlay.width = frame.width; if (overlay.height !== frame.height) overlay.height = frame.height; out.clearRect(0,0,overlay.width,overlay.height); }
  for (const item of items) {
    // Snapshot before drawing so effects also work when their source is the destination.
    let source = canvas;
    if (item.tool === 'mosaic') { source = document.createElement('canvas'); source.width = canvas.width; source.height = canvas.height; source.getContext('2d')!.drawImage(canvas,0,0); }
    for (const target of [ctx, out]) if (target) { target.save(); target.beginPath(); target.rect(rect.x,rect.y,rect.width,rect.height); target.clip(); draw(target,item,source); target.restore(); }
  }
  return canvas;
}

export function renderCroppedRgba(frame: HTMLCanvasElement, rect: AnnotationRect, items: Annotation[]): Uint8Array {
  const x = Math.round(rect.x), y = Math.round(rect.y), width = Math.max(0,Math.round(rect.width)), height = Math.max(0,Math.round(rect.height));
  if (!width || !height) return new Uint8Array();
  const composite = renderAnnotations(frame,items,rect);
  const crop = document.createElement('canvas'); crop.width = width; crop.height = height;
  const ctx = crop.getContext('2d')!; ctx.drawImage(composite,x,y,width,height,0,0,width,height);
  return new Uint8Array(ctx.getImageData(0,0,width,height).data);
}
