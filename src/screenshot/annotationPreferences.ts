import type { Annotation, Tool } from './annotation';

export type AnnotationPreferences = {
  remember: boolean;
  tools: Partial<Record<Tool, Partial<Annotation>>>;
};

export const ANNOTATION_PREFERENCES_KEY = 'pipe.annotation.preferences.v2';
const TOOLS = [
  'rect',
  'ellipse',
  'arrow',
  'brush',
  'text',
  'mosaic',
  'step',
  'line',
  'highlighter',
  'eraser',
  'magnifier',
  'spotlight',
  'callout',
  'watermark',
] as const;

// Each tool receives its own copy so changing one never changes another.
const COMMON = { color: '#ef4444', width: 4, opacity: 1 };
const DEFAULTS: Record<string, Record<string, string | number | boolean>> = {
  rect: { ...COMMON, borderColor: '#ef4444', borderWidth: 4, fillColor: '#ef4444', fillOpacity: 0, radius: 4, dash: 'solid' },
  ellipse: { ...COMMON, borderColor: '#ef4444', borderWidth: 4, fillColor: '#ef4444', fillOpacity: 0, dash: 'solid' },
  arrow: { ...COMMON, arrowStyle: 'open', arrowHead: 'open', arrowHeadWidth: 14, dash: 'solid' },
  line: { ...COMMON, dash: 'solid', lineCap: 'round' },
  brush: { ...COMMON, smoothing: true, nib: 'round' },
  highlighter: { ...COMMON, color: '#eab308', width: 18, opacity: 0.35, nib: 'round' },
  eraser: { ...COMMON, width: 20, eraserMode: 'local' },
  text: {
    ...COMMON,
    fontFamily: 'system-ui',
    fontSize: 24,
    bold: true,
    italic: false,
    underline: false,
    strike: false,
    textAlign: 'left',
    textOutlineColor: '#000000',
    textOutlineWidth: 0,
    textBackgroundColor: '#ffffff',
    textBackgroundOpacity: 0,
    textShadow: true,
    wrapWidth: 0,
  },
  step: {
    ...COMMON,
    stepStyle: 'circle',
    stepShape: 'circle',
    stepFormat: 'number',
    stepSize: 32,
    stepStart: 1,
    stepAutoIncrement: true,
    stepAutoRenumber: false,
    stepTextColor: '#ffffff',
    stepFillColor: '#ef4444',
    stepBorderColor: '#ffffff',
    leader: false,
  },
  mosaic: { ...COMMON, effect: 'mosaic', mosaicMode: 'mosaic', mosaicShape: 'free', blockSize: 12, strength: 12 },
  magnifier: { ...COMMON, magnification: 2, borderColor: '#ef4444', borderWidth: 4 },
  spotlight: { ...COMMON, spotlightOpacity: 0.65 },
  callout: {
    ...COMMON,
    fillColor: '#ffffff',
    fillOpacity: 1,
    borderColor: '#ef4444',
    borderWidth: 3,
    radius: 8,
    fontFamily: 'system-ui',
    fontSize: 24,
    bold: true,
    italic: false,
    underline: false,
    strike: false,
    textAlign: 'left',
    textOutlineColor: '#000000',
    textOutlineWidth: 0,
    textBackgroundColor: '#ffffff',
    textBackgroundOpacity: 0,
    textShadow: true,
    wrapWidth: 0,
    calloutTail: true,
  },
  watermark: {
    ...COMMON,
    fontFamily: 'system-ui',
    fontSize: 24,
    watermarkText: '水印',
    watermarkAngle: -30,
    watermarkTiled: false,
    watermarkSpacing: 200,
    opacity: 0.35,
  },
};

export function getToolDefaults(tool: Tool): Partial<Annotation> {
  return { ...(DEFAULTS[tool] ?? COMMON) } as Partial<Annotation>;
}

export function defaultAnnotationPreferences(): AnnotationPreferences {
  return { remember: true, tools: {} };
}

/** Corrupt or older storage is ignored; only known property names and types are restored. */
export function loadAnnotationPreferences(): AnnotationPreferences {
  try {
    const raw = localStorage.getItem(ANNOTATION_PREFERENCES_KEY);
    if (!raw) {
      const old = (key: string) => localStorage.getItem(`pipe.annotation.${key}`);
      const color = old('color');
      if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return defaultAnnotationPreferences();
      const width = Number(old('width')) || 4;
      const arrowStyle = old('arrowStyle'), stepStyle = old('stepStyle');
      return {
        remember: true,
        tools: {
          rect: { borderColor: color, borderWidth: width },
          ellipse: { borderColor: color, borderWidth: width },
          brush: { color, width },
          arrow: { color, width: Number(old('arrowWidth')) || width,
            arrowStyle: arrowStyle === 'double' || arrowStyle === 'filled' ? arrowStyle : 'open',
            arrowHead: arrowStyle === 'filled' ? 'filled' : 'open' },
          text: { color, fontSize: Number(old('fontSize')) || Math.max(12, width * 6) },
          step: { stepFillColor: color, stepSize: Number(old('stepSize')) || Math.max(11, Math.round(width * 3.5 + 3)) * 2,
            stepShape: stepStyle === 'outline' ? 'hollow' : stepStyle === 'square' ? 'square' : 'circle' },
          mosaic: { width, strength: Number(old('block')) || 12, mosaicMode: old('effect') === 'blur' ? 'blur' : 'mosaic' },
        },
      };
    }
    const stored: unknown = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return defaultAnnotationPreferences();
    const record = stored as Record<string, unknown>;
    const remember = record.remember !== false;
    const tools: AnnotationPreferences['tools'] = {};
    if (remember && record.tools && typeof record.tools === 'object') {
      const savedTools = record.tools as Record<string, unknown>;
      for (const tool of TOOLS) {
        const saved = savedTools[tool];
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) continue;
        const defaults = DEFAULTS[tool];
        const clean: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(saved)) {
          if (key in defaults && typeof value === typeof defaults[key] && (typeof value !== 'number' || Number.isFinite(value)))
            clean[key] = value;
        }
        tools[tool as Tool] = clean as Partial<Annotation>;
      }
    }
    return { remember, tools };
  } catch {
    return defaultAnnotationPreferences();
  }
}

export function saveAnnotationPreferences(preferences: AnnotationPreferences): void {
  try {
    localStorage.setItem(
      ANNOTATION_PREFERENCES_KEY,
      JSON.stringify({ remember: preferences.remember, tools: preferences.remember ? preferences.tools : {} }),
    );
  } catch {
    // Editing remains usable when storage is unavailable or full.
  }
}
