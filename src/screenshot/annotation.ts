export type Point = { x: number; y: number };
export type AnnotationRect = { x: number; y: number; width: number; height: number };
export type Tool =
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'brush'
  | 'text'
  | 'mosaic'
  | 'step'
  | 'line'
  | 'highlighter'
  | 'eraser'
  | 'magnifier'
  | 'spotlight'
  | 'callout'
  | 'watermark';
export type ArrowStyle = 'open' | 'filled' | 'double' | 'dashed' | 'tapered' | 'elbow' | 'curved';
export type StepStyle = 'circle' | 'square' | 'outline';
export type Annotation = {
  id: number;
  tool: Tool;
  points: Point[];
  color: string;
  width: number;
  text?: string;
  number?: number;
  effect?: 'mosaic' | 'blur';
  blockSize?: number;
  arrowStyle?: ArrowStyle;
  stepStyle?: StepStyle;
  fontSize?: number;
  stepSize?: number;
  rotation?: number;
  locked?: boolean;
  opacity?: number;
  dash?: 'solid' | 'dashed' | 'dotted';
  lineCap?: CanvasLineCap;
  arrowHead?: 'filled' | 'open' | 'triangle' | 'none';
  arrowHeadWidth?: number;
  fillColor?: string;
  fillOpacity?: number;
  borderColor?: string;
  borderWidth?: number;
  radius?: number;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  textAlign?: 'left' | 'center' | 'right';
  textOutlineColor?: string;
  textOutlineWidth?: number;
  textBackgroundColor?: string;
  textBackgroundOpacity?: number;
  textShadow?: boolean;
  wrapWidth?: number;
  stepShape?: 'circle' | 'hollow' | 'square' | 'rounded' | 'plain';
  stepFormat?: 'number' | 'number-padded' | 'letter' | 'letter-lower' | 'roman';
  stepTextColor?: string;
  stepFillColor?: string;
  stepBorderColor?: string;
  stepStart?: number;
  stepAutoIncrement?: boolean;
  stepAutoRenumber?: boolean;
  leader?: boolean;
  smoothing?: boolean | number;
  nib?: 'round' | 'square' | 'flat';
  mosaicMode?: 'mosaic' | 'blur' | 'solid';
  mosaicShape?: 'rect' | 'free';
  strength?: number;
  eraserMode?: 'local' | 'whole';
  eraserProtectedIds?: number[];
  magnification?: number;
  spotlightOpacity?: number;
  calloutTail?: boolean;
  watermarkText?: string;
  watermarkAngle?: number;
  watermarkTiled?: boolean;
  watermarkSpacing?: number;
};

function stepRadius(width: number): number {
  return Math.max(11, Math.round(width * 3.5 + 3));
}
export function isLightHex(color: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 195;
}
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
export function annotationFontSize(item: Annotation): number {
  return item.fontSize != null && Number.isFinite(item.fontSize) && item.fontSize > 0 ? item.fontSize : Math.max(12, item.width * 6);
}
export function annotationStepSize(item: Annotation): number {
  return item.stepSize != null && Number.isFinite(item.stepSize) && item.stepSize > 0 ? item.stepSize : stepRadius(item.width) * 2;
}
function textFont(item: Annotation): string {
  return `${item.italic ? 'italic ' : ''}${item.bold === true ? '700' : item.bold === false ? '400' : '600'} ${annotationFontSize(item)}px ${item.fontFamily || '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif'}`;
}
function textLines(item: Annotation, ctx: CanvasRenderingContext2D | null): string[] {
  const measure = (s: string) => (ctx ? ctx.measureText(s).width : Array.from(s).length * annotationFontSize(item));
  const lines: string[] = [];
  for (const paragraph of (item.text ?? '').split('\n')) {
    if (!item.wrapWidth || item.wrapWidth <= 0) {
      lines.push(paragraph);
      continue;
    }
    let line = '';
    for (const char of Array.from(paragraph)) {
      if (line && measure(line + char) > item.wrapWidth) {
        lines.push(line);
        line = '';
      }
      line += char;
    }
    lines.push(line);
  }
  return lines;
}
export function bounds(item: Annotation): AnnotationRect {
  const first = item.points[0];
  if (!first) return { x: 0, y: 0, width: 0, height: 0 };
  if (item.tool === 'magnifier') {
    const last = item.points[item.points.length - 1],
      radius = Math.max(1, Math.hypot(last.x - first.x, last.y - first.y));
    return { x: first.x - radius, y: first.y - radius, width: radius * 2, height: radius * 2 };
  }
  if (item.tool === 'step') {
    const size = annotationStepSize(item),
      points = item.leader ? item.points : [first];
    const xs = points.map(p => p.x),
      ys = points.map(p => p.y);
    const x = Math.min(first.x - size / 2, ...xs),
      y = Math.min(first.y - size / 2, ...ys);
    return { x, y, width: Math.max(first.x + size / 2, ...xs) - x, height: Math.max(first.y + size / 2, ...ys) - y };
  }
  if (item.tool === 'text' || item.tool === 'watermark') {
    const size = annotationFontSize(item),
      ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = textFont(item);
    const textItem = item.tool === 'watermark' ? { ...item, text: item.watermarkText ?? item.text } : item;
    const lines = textLines(textItem, ctx);
    const width =
      item.wrapWidth && item.wrapWidth > 0
        ? item.wrapWidth
        : Math.max(0, ...lines.map(line => (ctx ? ctx.measureText(line).width : Array.from(line).length * size)));
    return { x: first.x, y: first.y, width, height: size * (1 + (lines.length - 1) * 1.25) };
  }
  const geometry = item.tool === 'callout' || item.tool === 'arrow' ? item.points.slice(0, 2) : item.points;
  const xs = geometry.map(p => p.x),
    ys = geometry.map(p => p.y),
    x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}
function path(ctx: CanvasRenderingContext2D, points: Point[], smooth = true) {
  ctx.beginPath();
  if (!points.length) return;
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 1) {
    ctx.lineTo(points[0].x + 0.01, points[0].y);
    return;
  }
  if (!smooth || points.length === 2) {
    for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
    return;
  }
  for (let i = 1; i < points.length - 1; i++)
    ctx.quadraticCurveTo(points[i].x, points[i].y, (points[i].x + points[i + 1].x) / 2, (points[i].y + points[i + 1].y) / 2);
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
}
function roundedRect(ctx: CanvasRenderingContext2D, r: AnnotationRect, radius: number) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function')
    ctx.roundRect(r.x, r.y, r.width, r.height, clamp(radius, 0, Math.min(r.width, r.height) / 2));
  else ctx.rect(r.x, r.y, r.width, r.height);
}
function arrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  size: number,
  style: 'open' | 'filled' | 'triangle' | 'none',
) {
  if (style === 'none') return;
  const angle = Math.atan2(to.y - from.y, to.x - from.x),
    spread = Math.PI / 5.5;
  ctx.beginPath();
  ctx.moveTo(to.x - Math.cos(angle - spread) * size, to.y - Math.sin(angle - spread) * size);
  ctx.lineTo(to.x, to.y);
  ctx.lineTo(to.x - Math.cos(angle + spread) * size, to.y - Math.sin(angle + spread) * size);
  if (style === 'filled' || style === 'triangle') {
    ctx.closePath();
    ctx.fill();
  }
  ctx.stroke();
}
function drawArrow(ctx: CanvasRenderingContext2D, item: Annotation, a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    len = Math.hypot(dx, dy);
  if (len < 1.5) return;
  const style = item.arrowStyle ?? 'open',
    size = Math.min(len * 0.48, item.arrowHeadWidth ?? Math.max(12, item.width * 3.6));
  let endFrom = a,
    startTo = b;
  if (style === 'dashed' && !item.dash) ctx.setLineDash([item.width * 4, item.width * 3]);
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  if (style === 'elbow') {
    const x = item.points[2]?.x ?? b.x;
    const first = { x, y: a.y },
      last = { x, y: b.y };
    ctx.lineTo(first.x, first.y);
    ctx.lineTo(last.x, last.y);
    ctx.lineTo(b.x, b.y);
    endFrom = Math.abs(b.x - x) > 0.01 ? last : first;
    startTo = first;
  } else if (style === 'curved') {
    const mid = item.points[2] ?? { x: (a.x + b.x) / 2 - dy * 0.25, y: (a.y + b.y) / 2 + dx * 0.25 };
    ctx.quadraticCurveTo(mid.x, mid.y, b.x, b.y);
    endFrom = mid;
    startTo = mid;
  } else if (style === 'tapered') {
    const nx = ((-dy / len) * item.width) / 2,
      ny = ((dx / len) * item.width) / 2;
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(a.x + nx, a.y + ny);
    ctx.lineTo(a.x - nx, a.y - ny);
    ctx.closePath();
    ctx.fill();
  } else ctx.lineTo(b.x, b.y);
  ctx.stroke();
  ctx.setLineDash([]);
  arrowHead(ctx, endFrom, b, size, item.arrowHead ?? (style === 'filled' ? 'filled' : 'open'));
  if (style === 'double') arrowHead(ctx, startTo, a, size, item.arrowHead ?? 'open');
}
export function stepLabel(item: Pick<Annotation, 'number' | 'stepStart' | 'stepFormat'>): string {
  const n = Math.max(1, Math.floor(item.number ?? item.stepStart ?? 1));
  if (item.stepFormat === 'number-padded') return String(n).padStart(2, '0');
  if (item.stepFormat === 'letter' || item.stepFormat === 'letter-lower') {
    let x = n,
      s = '';
    while (x) {
      x--;
      s = String.fromCharCode((item.stepFormat === 'letter-lower' ? 97 : 65) + (x % 26)) + s;
      x = Math.floor(x / 26);
    }
    return s;
  }
  if (item.stepFormat === 'roman' && n <= 3999) {
    let x = n,
      s = '';
    for (const [v, t] of [
      [1000, 'M'],
      [900, 'CM'],
      [500, 'D'],
      [400, 'CD'],
      [100, 'C'],
      [90, 'XC'],
      [50, 'L'],
      [40, 'XL'],
      [10, 'X'],
      [9, 'IX'],
      [5, 'V'],
      [4, 'IV'],
      [1, 'I'],
    ] as [number, string][])
      while (x >= v) {
        s += t;
        x -= v;
      }
    return s;
  }
  return String(n);
}
function drawText(ctx: CanvasRenderingContext2D, item: Annotation, a: Point) {
  const size = annotationFontSize(item);
  ctx.font = textFont(item);
  ctx.textBaseline = 'top';
  const lines = textLines(item, ctx),
    w = item.wrapWidth && item.wrapWidth > 0 ? item.wrapWidth : Math.max(0, ...lines.map(line => ctx.measureText(line).width));
  const h = size * (1 + (lines.length - 1) * 1.25),
    align = item.textAlign ?? 'left';
  if (item.textBackgroundColor) {
    ctx.save();
    ctx.globalAlpha *= clamp(item.textBackgroundOpacity ?? 1, 0, 1);
    ctx.fillStyle = item.textBackgroundColor;
    ctx.fillRect(a.x, a.y, w, h);
    ctx.restore();
  }
  ctx.textAlign = align;
  const x = a.x + (align === 'center' ? w / 2 : align === 'right' ? w : 0);
  if (item.textShadow !== false) {
    ctx.shadowColor = isLightHex(item.color) ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.28)';
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
  }
  lines.forEach((line, i) => {
    const y = a.y + i * size * 1.25;
    if (item.textOutlineWidth && item.textOutlineWidth > 0) {
      ctx.strokeStyle = item.textOutlineColor ?? '#000000';
      ctx.lineWidth = item.textOutlineWidth;
      ctx.strokeText(line, x, y);
    }
    ctx.fillStyle = item.color;
    ctx.fillText(line, x, y);
    if (item.underline || item.strike) {
      const lw = ctx.measureText(line).width,
        left = x - (align === 'center' ? lw / 2 : align === 'right' ? lw : 0);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = Math.max(1, size / 16);
      ctx.beginPath();
      if (item.underline) {
        ctx.moveTo(left, y + size);
        ctx.lineTo(left + lw, y + size);
      }
      if (item.strike) {
        ctx.moveTo(left, y + size * 0.55);
        ctx.lineTo(left + lw, y + size * 0.55);
      }
      ctx.stroke();
    }
  });
}
export type AnnotationRenderWorkspace = {
  composite?: HTMLCanvasElement;
  layer?: HTMLCanvasElement;
  effect?: HTMLCanvasElement;
  padded?: HTMLCanvasElement;
  blurred?: HTMLCanvasElement;
  small?: HTMLCanvasElement;
  sample?: HTMLCanvasElement;
  mask?: HTMLCanvasElement;
  run?: HTMLCanvasElement;
  timeline?: HTMLCanvasElement;
};

function buffer(workspace: AnnotationRenderWorkspace, key: keyof AnnotationRenderWorkspace, width: number, height: number) {
  const canvas = (workspace[key] ??= document.createElement('canvas'));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, width, height);
  return canvas;
}

function effectCanvas(source: HTMLCanvasElement, item: Annotation, workspace: AnnotationRenderWorkspace): HTMLCanvasElement {
  const temp = buffer(workspace, 'effect', source.width, source.height);
  const t = temp.getContext('2d')!;
  const mode = item.mosaicMode ?? item.effect ?? 'mosaic',
    strength = Math.max(2, item.strength ?? item.blockSize ?? (mode === 'blur' ? 8 : 10));
  if (mode === 'solid') {
    t.fillStyle = item.color;
    t.fillRect(0, 0, temp.width, temp.height);
  } else if (mode === 'blur') {
    const pad = Math.ceil(strength * 2),
      sw = source.width,
      sh = source.height,
      padded = buffer(workspace, 'padded', sw + pad * 2, sh + pad * 2);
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
    const blurred = buffer(workspace, 'blurred', padded.width, padded.height);
    const b = blurred.getContext('2d')!;
    b.filter = `blur(${strength}px)`;
    b.drawImage(padded, 0, 0);
    t.imageSmoothingEnabled = true;
    t.drawImage(blurred, pad, pad, sw, sh, 0, 0, sw, sh);
  } else {
    const small = buffer(
      workspace,
      'small',
      Math.max(1, Math.ceil(source.width / strength)),
      Math.max(1, Math.ceil(source.height / strength)),
    );
    small.getContext('2d')!.drawImage(source, 0, 0, small.width, small.height);
    t.imageSmoothingEnabled = false;
    t.drawImage(small, 0, 0, small.width, small.height, 0, 0, source.width, source.height);
  }
  return temp;
}
function draw(
  ctx: CanvasRenderingContext2D,
  item: Annotation,
  source: HTMLCanvasElement,
  clip: AnnotationRect,
  workspace: AnnotationRenderWorkspace,
  sampleRect: AnnotationRect,
) {
  const a = item.points[0],
    b = (item.tool === 'arrow' || item.tool === 'callout' ? item.points[1] : item.points[item.points.length - 1]) ?? a;
  if (!a || !b) return;
  const r = bounds(item);
  ctx.save();
  if (item.rotation) {
    const cx = r.x + r.width / 2,
      cy = r.y + r.height / 2;
    ctx.translate(cx, cy);
    ctx.rotate((item.rotation * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }
  ctx.globalAlpha *= clamp(item.opacity ?? (item.tool === 'highlighter' ? 0.35 : 1), 0, 1);
  ctx.strokeStyle = item.borderColor ?? item.color;
  ctx.fillStyle = item.color;
  ctx.lineWidth = item.borderWidth ?? item.width;
  ctx.lineCap = item.lineCap ?? (item.nib === 'square' || item.nib === 'flat' ? 'square' : 'round');
  ctx.lineJoin = 'round';
  if (item.dash === 'dashed') ctx.setLineDash([item.width * 4, item.width * 3]);
  else if (item.dash === 'dotted') ctx.setLineDash([item.width, item.width * 2]);
  if (item.tool === 'rect' || item.tool === 'ellipse' || item.tool === 'callout') {
    ctx.shadowColor = 'rgba(0,0,0,0.22)';
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    if (item.tool === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
    } else roundedRect(ctx, r, item.radius ?? 4);
    if (item.fillColor) {
      ctx.save();
      ctx.fillStyle = item.fillColor;
      ctx.globalAlpha *= clamp(item.fillOpacity ?? 1, 0, 1);
      ctx.fill();
      ctx.restore();
    }
    if (item.borderWidth !== 0) ctx.stroke();
    if (item.tool === 'callout') {
      if (item.calloutTail !== false) {
        const tip = item.points[2] ?? { x: r.x + r.width * 0.2, y: r.y + r.height + Math.max(12, r.height * 0.2) };
        ctx.beginPath();
        ctx.moveTo(r.x + r.width * 0.35, r.y + r.height);
        ctx.lineTo(tip.x, tip.y);
        ctx.lineTo(r.x + r.width * 0.5, r.y + r.height);
        if (item.borderWidth !== 0) ctx.stroke();
      }
      if (item.text) drawText(ctx, { ...item, wrapWidth: Math.max(1, r.width - 12) }, { x: r.x + 6, y: r.y + 6 });
    }
  } else if (item.tool === 'arrow') {
    ctx.shadowColor = 'rgba(0,0,0,0.28)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    drawArrow(ctx, item, a, b);
  } else if (item.tool === 'brush' || item.tool === 'line' || item.tool === 'highlighter' || item.tool === 'eraser') {
    if (item.tool === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    if (item.tool === 'brush') {
      ctx.shadowColor = 'rgba(0,0,0,0.18)';
      ctx.shadowBlur = 2;
      ctx.shadowOffsetY = 0.5;
    }
    if (item.tool === 'brush' && item.nib === 'flat') {
      const offset = item.width * 0.35,
        points = item.points;
      if (points.length === 1) {
        ctx.fillRect(a.x - offset, a.y - offset, offset * 2, offset * 2);
        ctx.restore();
        return;
      }
      ctx.beginPath();
      ctx.moveTo(points[0].x - offset, points[0].y + offset);
      for (const p of points) ctx.lineTo(p.x - offset, p.y + offset);
      for (let i = points.length - 1; i >= 0; i--) ctx.lineTo(points[i].x + offset, points[i].y - offset);
      ctx.closePath();
      ctx.fill();
    } else {
      path(ctx, item.tool === 'line' ? [a, b] : item.points, item.smoothing !== false && item.smoothing !== 0);
      ctx.stroke();
    }
  } else if (item.tool === 'text') drawText(ctx, item, a);
  else if (item.tool === 'watermark') {
    const mark = { ...item, text: item.watermarkText ?? item.text };
    const angle = ((item.watermarkAngle ?? 0) * Math.PI) / 180;
    if (item.watermarkTiled) {
      const spacing =
        item.watermarkSpacing != null && Number.isFinite(item.watermarkSpacing) ? Math.max(20, item.watermarkSpacing) : undefined;
      const w = spacing ?? Math.max(80, bounds(mark).width + 60),
        h = spacing ?? Math.max(60, annotationFontSize(item) * 4);
      for (let y = clip.y - clip.height; y < clip.y + clip.height * 2; y += h)
        for (let x = clip.x - clip.width; x < clip.x + clip.width * 2; x += w) {
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(angle);
          drawText(ctx, mark, { x: 0, y: 0 });
          ctx.restore();
        }
    } else {
      ctx.translate(a.x, a.y);
      ctx.rotate(angle);
      drawText(ctx, mark, { x: 0, y: 0 });
    }
  } else if (item.tool === 'step') {
    const rad = annotationStepSize(item) / 2,
      light = isLightHex(item.stepFillColor ?? item.color),
      shape = item.stepShape ?? (item.stepStyle === 'outline' ? 'hollow' : (item.stepStyle ?? 'circle')),
      label = stepLabel(item);
    if (item.leader && item.points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    if (shape !== 'plain') {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.34)';
      ctx.shadowBlur = 5;
      ctx.shadowOffsetY = 1.5;
      ctx.beginPath();
      if (shape === 'square') ctx.rect(a.x - rad, a.y - rad, rad * 2, rad * 2);
      else if (shape === 'rounded') {
        if (ctx.roundRect) ctx.roundRect(a.x - rad, a.y - rad, rad * 2, rad * 2, rad * 0.35);
        else ctx.rect(a.x - rad, a.y - rad, rad * 2, rad * 2);
      } else ctx.arc(a.x, a.y, rad, 0, Math.PI * 2);
      if (shape !== 'hollow') {
        ctx.fillStyle = item.stepFillColor ?? item.color;
        ctx.fill();
      }
      ctx.restore();
      ctx.strokeStyle = item.stepBorderColor ?? (shape === 'hollow' ? item.color : light ? 'rgba(24,24,27,0.75)' : '#ffffff');
      ctx.lineWidth = Math.max(1.5, rad * 0.13);
      ctx.stroke();
    }
    ctx.fillStyle = item.stepTextColor ?? (shape === 'hollow' || shape === 'plain' ? item.color : light ? '#18181b' : '#ffffff');
    ctx.font = `700 ${label.length >= 2 ? rad * 0.96 : rad * 1.15}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, a.x, a.y + rad * 0.06);
  } else if (item.tool === 'mosaic') {
    if (!sampleRect.width || !sampleRect.height) {
      ctx.restore();
      return;
    }
    const effect = effectCanvas(source, item, workspace);
    if (item.mosaicShape === 'rect') {
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.width, r.height);
      ctx.clip();
    } else {
      const mask = buffer(workspace, 'mask', workspace.composite!.width, workspace.composite!.height);
      const m = mask.getContext('2d')!;
      m.save();
      if (item.rotation) {
        const cx = r.x + r.width / 2,
          cy = r.y + r.height / 2;
        m.translate(cx, cy);
        m.rotate((item.rotation * Math.PI) / 180);
        m.translate(-cx, -cy);
      }
      m.lineCap = ctx.lineCap;
      m.lineJoin = 'round';
      m.lineWidth = Math.max(10, item.width * 8);
      path(m, item.points);
      m.stroke();
      m.restore();
      m.globalCompositeOperation = 'source-in';
      m.drawImage(effect, sampleRect.x, sampleRect.y);
      m.globalCompositeOperation = 'source-over';
    }
    // The geometry rotates, but the sampled pixels stay in frame coordinates.
    if (item.rotation) {
      const cx = r.x + r.width / 2,
        cy = r.y + r.height / 2;
      ctx.translate(cx, cy);
      ctx.rotate((-item.rotation * Math.PI) / 180);
      ctx.translate(-cx, -cy);
    }
    if (item.mosaicShape === 'rect') ctx.drawImage(effect, sampleRect.x, sampleRect.y);
    else ctx.drawImage(workspace.mask!, 0, 0);
  } else if (item.tool === 'magnifier') {
    const radius = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      zoom = Math.max(1, item.magnification ?? 2);
    ctx.save();
    ctx.beginPath();
    ctx.arc(a.x, a.y, radius, 0, Math.PI * 2);
    ctx.clip();
    if (sampleRect.width && sampleRect.height)
      ctx.drawImage(
        source,
        a.x - radius / zoom - sampleRect.x,
        a.y - radius / zoom - sampleRect.y,
        (radius * 2) / zoom,
        (radius * 2) / zoom,
        a.x - radius,
        a.y - radius,
        radius * 2,
        radius * 2,
      );
    ctx.restore();
    ctx.beginPath();
    ctx.arc(a.x, a.y, radius, 0, Math.PI * 2);
    ctx.stroke();
  } else if (item.tool === 'spotlight') {
    ctx.fillStyle = item.color || '#000';
    ctx.globalAlpha *= clamp(item.spotlightOpacity ?? 0.6, 0, 1);
    ctx.beginPath();
    ctx.rect(clip.x, clip.y, clip.width, clip.height);
    ctx.rect(r.x, r.y, r.width, r.height);
    ctx.fill('evenodd');
  }
  ctx.restore();
}
/** Render in frame coordinates. Effects sample everything rendered before them. */
export function renderAnnotations(
  frame: HTMLCanvasElement,
  items: Annotation[],
  rect: AnnotationRect,
  overlay?: HTMLCanvasElement,
  workspace: AnnotationRenderWorkspace = {},
): HTMLCanvasElement {
  const canvas = buffer(workspace, 'composite', frame.width, frame.height);
  const ctx = canvas.getContext('2d')!;
  const layer = buffer(workspace, 'layer', frame.width, frame.height);
  const out = layer.getContext('2d')!;
  const x = clamp(Math.ceil(rect.x), 0, frame.width),
    y = clamp(Math.ceil(rect.y), 0, frame.height);
  const sampleRect = {
    x,
    y,
    width: Math.max(0, clamp(Math.floor(rect.x + rect.width), 0, frame.width) - x),
    height: Math.max(0, clamp(Math.floor(rect.y + rect.height), 0, frame.height) - y),
  };
  const erasers = items.filter(item => item.tool === 'eraser');
  const protectedAt = (item: Annotation, eraser: Annotation) =>
    eraser.eraserProtectedIds ? eraser.eraserProtectedIds.includes(item.id) : !!item.locked;
  const segmented = erasers.some(eraser => items.some(item => item.tool !== 'eraser' && protectedAt(item, eraser)));
  const segmentX = clamp(Math.floor(rect.x), 0, frame.width),
    segmentY = clamp(Math.floor(rect.y), 0, frame.height);
  const segmentWidth = Math.max(0, clamp(Math.ceil(rect.x + rect.width), 0, frame.width) - segmentX);
  const segmentHeight = Math.max(0, clamp(Math.ceil(rect.y + rect.height), 0, frame.height) - segmentY);
  const renderItem = (target: CanvasRenderingContext2D, item: Annotation, source: HTMLCanvasElement, segment = false) => {
    target.save();
    if (segment) target.translate(-segmentX, -segmentY);
    target.beginPath();
    target.rect(rect.x, rect.y, rect.width, rect.height);
    target.clip();
    draw(target, item, source, rect, workspace, sampleRect);
    target.restore();
  };
  const snapshot = (source: HTMLCanvasElement) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(frame, 0, 0);
    ctx.drawImage(layer, 0, 0);
    if (sampleRect.width && sampleRect.height)
      source.getContext('2d')!.drawImage(canvas, x, y, sampleRect.width, sampleRect.height, 0, 0, sampleRect.width, sampleRect.height);
  };
  if (segmentWidth && segmentHeight && segmented) {
    // Replay locked and editable runs into one reusable surface. For sampling,
    // keep the image as it looked at each tool invocation, before later erasures.
    const samplesPixels = (item: Annotation) =>
      item.tool === 'magnifier' || (item.tool === 'mosaic' && (item.mosaicMode ?? item.effect) !== 'solid');
    let lastSample = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (samplesPixels(items[i])) {
        lastSample = i;
        break;
      }
    }
    const source =
      items.some(i => i.tool === 'mosaic' || i.tool === 'magnifier') && sampleRect.width && sampleRect.height
        ? buffer(workspace, 'sample', sampleRect.width, sampleRect.height)
        : canvas;
    const history = lastSample >= 0 ? buffer(workspace, 'timeline', segmentWidth, segmentHeight).getContext('2d')! : null;
    // Only erasures between sampling tools need a checkpoint. Store the affected
    // region, not a selection-sized snapshot for every blur, mosaic or lens.
    const patches = new Map<number, { image: HTMLCanvasElement; x: number; y: number }[]>();
    const sameProtection = (a: Annotation, b: Annotation) =>
      erasers.every(eraser => protectedAt(a, eraser) === protectedAt(b, eraser));
    const rebuild = (end: number) => {
      out.clearRect(0, 0, layer.width, layer.height);
      history?.clearRect(0, 0, segmentWidth, segmentHeight);
      for (let start = 0; start < end;) {
        const representative = items.slice(start, end).find(item => item.tool !== 'eraser');
        const run = buffer(workspace, 'run', segmentWidth, segmentHeight);
        const target = run.getContext('2d')!;
        let next = start;
        for (; next < end; next++) {
          const item = items[next];
          if (item.tool === 'eraser') {
            if (representative && !protectedAt(representative, item)) renderItem(target, item, canvas, true);
            const tiles = patches.get(next);
            if (history && tiles)
              for (const tile of tiles) {
                history.clearRect(tile.x, tile.y, tile.image.width, tile.image.height);
                history.drawImage(tile.image, tile.x, tile.y);
              }
            continue;
          }
          if (representative && !sameProtection(item, representative)) break;
          if (history && samplesPixels(item)) {
            const sample = source.getContext('2d')!;
            sample.clearRect(0, 0, source.width, source.height);
            sample.drawImage(frame, -x, -y);
            sample.drawImage(history.canvas, segmentX - x, segmentY - y);
          }
          renderItem(target, item, source, true);
          if (history && next < lastSample) renderItem(history, item, source, true);
        }
        if (representative)
          for (let i = next; i < end; i++)
            if (items[i].tool === 'eraser' && !protectedAt(representative, items[i])) renderItem(target, items[i], canvas, true);
        out.drawImage(run, segmentX, segmentY);
        start = next;
      }
    };
    const size = 128;
    let keys = new Set<string>(),
      lastErase = -1;
    const checkpoint = () => {
      if (lastErase < 0 || !keys.size) return;
      rebuild(lastErase + 1);
      const tiles: { image: HTMLCanvasElement; x: number; y: number }[] = [];
      for (const key of keys) {
        const [tx, ty] = key.split(',').map(Number),
          left = tx * size,
          top = ty * size;
        const image = document.createElement('canvas');
        image.width = Math.min(size, segmentWidth - left);
        image.height = Math.min(size, segmentHeight - top);
        image.getContext('2d')!.drawImage(layer, -segmentX - left, -segmentY - top);
        tiles.push({ image, x: left, y: top });
      }
      patches.set(lastErase, tiles);
      keys = new Set();
      lastErase = -1;
    };
    for (let i = 0; i < lastSample; i++) {
      const item = items[i];
      if (samplesPixels(item)) checkpoint();
      if (item.tool !== 'eraser') continue;
      if (!item.points.length) continue;
      // Checkpoint only tiles touched by the stroke. Sample each line or
      // quadratic at intervals bounded by its control polygon length; the
      // extra padding covers the distance between samples and antialiasing.
      const padding = Math.max(item.width, item.borderWidth ?? 0) + 34;
      const r = bounds(item),
        cx = r.x + r.width / 2,
        cy = r.y + r.height / 2;
      const angle = ((item.rotation ?? 0) * Math.PI) / 180,
        cos = Math.cos(angle),
        sin = Math.sin(angle);
      const points = item.points.map(p => ({
        x: cx + (p.x - cx) * cos - (p.y - cy) * sin,
        y: cy + (p.x - cx) * sin + (p.y - cy) * cos,
      }));
      const mark = (p: Point) => {
        const left = Math.max(0, Math.floor((p.x - padding - segmentX) / size));
        const top = Math.max(0, Math.floor((p.y - padding - segmentY) / size));
        const right = Math.min(Math.ceil(segmentWidth / size) - 1, Math.floor((p.x + padding - segmentX) / size));
        const bottom = Math.min(Math.ceil(segmentHeight / size) - 1, Math.floor((p.y + padding - segmentY) / size));
        for (let ty = top; ty <= bottom; ty++) for (let tx = left; tx <= right; tx++) keys.add(`${tx},${ty}`);
      };
      const curve = (a: Point, b: Point, c?: Point) => {
        const length = Math.hypot(b.x - a.x, b.y - a.y) + (c ? Math.hypot(c.x - b.x, c.y - b.y) : 0);
        const steps = Math.max(1, Math.ceil(length / 32));
        for (let j = 0; j <= steps; j++) {
          const t = j / steps,
            u = 1 - t;
          mark(
            c
              ? { x: u * u * a.x + 2 * u * t * b.x + t * t * c.x, y: u * u * a.y + 2 * u * t * b.y + t * t * c.y }
              : { x: u * a.x + t * b.x, y: u * a.y + t * b.y },
          );
        }
      };
      if (points.length === 1) mark(points[0]);
      else if (item.smoothing === false || item.smoothing === 0 || points.length === 2) {
        for (let j = 1; j < points.length; j++) curve(points[j - 1], points[j]);
      } else {
        let start = points[0];
        for (let j = 1; j < points.length - 1; j++) {
          const end = { x: (points[j].x + points[j + 1].x) / 2, y: (points[j].y + points[j + 1].y) / 2 };
          curve(start, points[j], end);
          start = end;
        }
        curve(start, points[points.length - 1]);
      }
      lastErase = i;
    }
    checkpoint();
    rebuild(items.length);
  } else if (segmentWidth && segmentHeight) {
    for (const item of items) {
      let source = canvas;
      if (item.tool === 'mosaic' || item.tool === 'magnifier') {
        if (sampleRect.width && sampleRect.height) source = buffer(workspace, 'sample', sampleRect.width, sampleRect.height);
        snapshot(source);
      }
      renderItem(out, item, source);
    }
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(frame, 0, 0);
  ctx.drawImage(layer, 0, 0);
  if (overlay) {
    if (overlay.width !== frame.width) overlay.width = frame.width;
    if (overlay.height !== frame.height) overlay.height = frame.height;
    const target = overlay.getContext('2d');
    if (target) {
      target.clearRect(0, 0, overlay.width, overlay.height);
      target.drawImage(layer, 0, 0);
    }
  }
  return canvas;
}
export function renderCroppedRgba(frame: HTMLCanvasElement, rect: AnnotationRect, items: Annotation[]): Uint8Array {
  const x = Math.round(rect.x),
    y = Math.round(rect.y),
    width = Math.max(0, Math.round(rect.width)),
    height = Math.max(0, Math.round(rect.height));
  if (!width || !height) return new Uint8Array();
  const composite = renderAnnotations(frame, items, rect),
    crop = document.createElement('canvas');
  crop.width = width;
  crop.height = height;
  const ctx = crop.getContext('2d')!;
  ctx.drawImage(composite, x, y, width, height, 0, 0, width, height);
  return new Uint8Array(ctx.getImageData(0, 0, width, height).data);
}
