import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { aiEngineIdFromProviderKey, api, errText, isAiTranslateId, providerDisplayMeta, providerReady, resolveAiEngine, visionReady, startAiTranslation } from "../api";
import { ProviderIcon } from "../ProviderIcon";
import type { Config, TranslateResult } from "../api";
import { CopyIcon, ExternalOpenIcon, FloatPinIcon, QrCodeIcon, RefreshIcon, XIcon } from "../ui";
import { screenshotTarget, translateInBatches } from "./translationBatches";
import "./PinText.css";

interface Box {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
interface OcrLine extends Box {
  words: Box[];
}
interface OcrBlock extends Box {
  line_count: number;
  avg_line_h: number;
}
export type OcrQrCode = Box;
export interface OcrResponse {
  engine: string;
  lang: string;
  full_text: string;
  lines: OcrLine[];
  blocks: OcrBlock[];
  qr_codes?: OcrQrCode[];
  has_boxes: boolean;
  detected_script?: string | null;
  language_tip?: string | null;
}
interface OcrLanguage {
  tag: string;
  name: string;
}

export interface PinTextCache {
  image: HTMLCanvasElement;
  lang: string;
  ocr: OcrResponse | null;
  edited: string | null;
  target: string;
  provider: string;
  granularity: "block" | "line";
  translated: string[] | null;
  visionText: string | null;
  compareAll: boolean;
  compareSource: boolean;
  fontSize: number;
}

export interface PinTextProps {
  pinId: string;
  /** Untransformed source image, at its original pixel dimensions. */
  image: HTMLCanvasElement;
  mode: "ocr" | "translate";
  panelOpen: boolean;
  locked: boolean;
  cacheRef: React.MutableRefObject<PinTextCache | null>;
  onTogglePanel: () => void;
  onUnlock: () => void;
  onModeChange: (mode: "ocr" | "translate") => void;
  onSwitchToPin: () => void;
  onCloseWindow: () => void;
  onStartDrag: (e: React.MouseEvent) => void;
}

const TARGETS: [string, string][] = [
  ["auto", "自动"],
  ["zh", "中文"],
  ["en", "英语"],
  ["ja", "日语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西语"],
  ["ru", "俄语"],
];

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_PUNCT_RE = /[\u3001-\u303f\uff01-\uff60\u2014\u2018\u2019\u201c\u201d\u2026]/;
let textMeasureCtx: CanvasRenderingContext2D | null = null;
function measureTextWidth(value: string, fontSize: number): number {
  if (!textMeasureCtx) textMeasureCtx = document.createElement("canvas").getContext("2d");
  if (!textMeasureCtx) return Math.max(1, value.length * fontSize * 0.6);
  textMeasureCtx.font = `${fontSize}px "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif`;
  return Math.max(1, textMeasureCtx.measureText(value).width);
}
function needsWordSpace(prev: string, next: string): boolean {
  const a = prev.slice(-1);
  const b = next.slice(0, 1);
  if (CJK_PUNCT_RE.test(a) || CJK_PUNCT_RE.test(b)) return false;
  return !(CJK_RE.test(a) && CJK_RE.test(b));
}
function safeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function unwrapLines(value: string): string {
  const parts = value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  let out = "";
  for (const part of parts) {
    if (!out) {
      out = part;
    } else {
      out += (needsWordSpace(out, part) ? " " : "") + part;
    }
  }
  return out;
}

/** Sample perimeter pixels and use median RGB for cleaner, more readable in-place box backgrounds. */
function backgroundFor(image: HTMLCanvasElement, box: Box) {
  try {
    const ctx = image.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error();
    const x0 = box.x - 2;
    const x1 = box.x + box.w + 1;
    const xm = box.x + box.w * 0.5;
    const y0 = box.y - 2;
    const y1 = box.y + box.h + 1;
    const ym = box.y + box.h * 0.5;
    const points: [number, number][] = [
      [x0, y0], [xm, y0], [x1, y0],
      [x0, ym], [x1, ym],
      [x0, y1], [xm, y1], [x1, y1],
      [box.x + box.w * 0.25, y0], [box.x + box.w * 0.75, y0],
      [box.x + box.w * 0.25, y1], [box.x + box.w * 0.75, y1],
    ];
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (const [px, py] of points) {
      const d = ctx.getImageData(
        Math.max(0, Math.min(image.width - 1, Math.round(px))),
        Math.max(0, Math.min(image.height - 1, Math.round(py))),
        1,
        1,
      ).data;
      rs.push(d[0]);
      gs.push(d[1]);
      bs.push(d[2]);
    }
    const med = (arr: number[]) => {
      arr.sort((a, b) => a - b);
      return arr[Math.floor(arr.length / 2)];
    };
    const r = med(rs);
    const g = med(gs);
    const b = med(bs);
    const light = (r * 299 + g * 587 + b * 114) / 1000 > 145;
    return {
      background: `rgb(${r} ${g} ${b} / 0.96)`,
      color: light ? "#141418" : "#f8fafc",
      borderColor: light ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.16)",
    };
  } catch {
    return {
      background: "rgba(255,255,255,.96)",
      color: "#141418",
      borderColor: "rgba(15, 23, 42, 0.14)",
    };
  }
}

/** Fit wrapped text to the original-pixel box with a readable floor. */
function fitFont(text: string, box: Box, image: HTMLCanvasElement) {
  if (!textMeasureCtx) textMeasureCtx = document.createElement("canvas").getContext("2d");
  const ctx = textMeasureCtx;
  if (!ctx) return Math.max(9, Math.min(box.h, 15));
  const width = Math.max(8, box.w - 4);
  const height = Math.max(8, box.h - 2);
  const fits = (size: number) => {
    ctx.font = `${size}px "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif`;
    let lines = 1;
    let line = "";
    for (const char of text) {
      if (char === "\n") {
        lines++;
        line = "";
        continue;
      }
      const next = line + char;
      if (line && ctx.measureText(next).width > width) {
        lines++;
        line = char;
      } else {
        line = next;
      }
      if (ctx.measureText(line).width > width) return false;
    }
    return lines * size * 1.16 <= height;
  };
  let low = 8;
  let high = Math.max(8, Math.min(box.h, image.height, 42));
  let best = 9;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

interface CompareState {
  loading: boolean;
  partial?: string;
  result?: TranslateResult;
  error?: string;
}

export default function PinText({
  pinId,
  image,
  mode,
  panelOpen,
  locked,
  cacheRef,
  onTogglePanel,
  onUnlock,
  onModeChange,
  onSwitchToPin,
  onCloseWindow,
  onStartDrag,
}: PinTextProps) {
  const cached = cacheRef.current && cacheRef.current.image === image ? cacheRef.current : null;

  const [config, setConfig] = useState<Config | null>(null);
  const [languages, setLanguages] = useState<OcrLanguage[]>([]);
  const [lang, setLang] = useState(cached?.lang ?? "auto");
  const [ocr, setOcr] = useState<OcrResponse | null>(cached?.ocr ?? null);
  const [edited, setEdited] = useState<string | null>(cached?.edited ?? null);
  const [debouncedEdited, setDebouncedEdited] = useState<string | null>(cached?.edited ?? null);
  const [sourceExpanded, setSourceExpanded] = useState(false);
  const [target, setTarget] = useState(cached?.target ?? "auto");
  const [provider, setProvider] = useState(cached?.provider ?? "");
  const [granularity, setGranularity] = useState<"block" | "line">(cached?.granularity ?? "line");
  const [translated, setTranslated] = useState<string[] | null>(cached?.translated ?? null);
  const [compareAll, setCompareAll] = useState(cached?.compareAll ?? false);
  const [compareSource, setCompareSource] = useState(cached?.compareSource ?? false);
  const [fontSize, setFontSize] = useState(cached?.fontSize ?? 0);
  const [compareResults, setCompareResults] = useState<Record<string, CompareState>>({});
  const [showOriginal, setShowOriginal] = useState(false);
  const [inPlaceOnStage, setInPlaceOnStage] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hoveredQrIdx, setHoveredQrIdx] = useState<number | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [translationBusy, setTranslationBusy] = useState(false);
  const [visionBusy, setVisionBusy] = useState(false);
  const [ocrError, setOcrError] = useState("");
  const [translationError, setTranslationError] = useState("");
  const [visionError, setVisionError] = useState("");
  const [actionError, setActionError] = useState("");
  const [copyTip, setCopyTip] = useState("");
  const [visionText, setVisionText] = useState<string | null>(cached?.visionText ?? null);
  const [ocrRunSeq, setOcrRunSeq] = useState<{ seq: number; engine?: "windows" | "vision_api" }>({ seq: 0 });
  const [transRetrySeq, setTransRetrySeq] = useState(0);
  const [stageSize, setStageSize] = useState({ width: 320, height: 240 });

  const stageRef = useRef<HTMLDivElement>(null);
  const stageCanvasRef = useRef<HTMLCanvasElement>(null);
  const paraRefs = useRef<(HTMLDivElement | null)[]>([]);
  const ocrRequest = useRef(0);
  const visionRequest = useRef(0);
  const copyTimer = useRef(0);
  const initCacheHit = useRef(Boolean(cached?.ocr));

  // Keep parent cache synced so switching to Pin and back never loses OCR/translations.
  useEffect(() => {
    cacheRef.current = {
      image,
      lang,
      ocr,
      edited,
      target,
      provider,
      granularity,
      translated,
      visionText,
      compareAll,
      compareSource,
      fontSize,
    };
  }, [cacheRef, image, lang, ocr, edited, target, provider, granularity, translated, visionText, compareAll, compareSource, fontSize]);

  // Debounce manual OCR edits before triggering translation API.
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedEdited(edited), 380);
    return () => clearTimeout(t);
  }, [edited]);

  useEffect(() => {
    let alive = true;
    api
      .getConfig()
      .then((c) => {
        if (!alive) return;
        setConfig(c);
        if (!initCacheHit.current) {
          if (typeof c.ocr_lang === "string" && c.ocr_lang) setLang(c.ocr_lang);
          setTarget(c.translate_target || "auto");
          setGranularity(c.translate_granularity === "block" ? "block" : "line");
          setCompareSource(c.translate_compare === true);
          setFontSize(Math.max(0, Math.min(100, c.translate_font_size || 0)));
        }
        setProvider((prev) =>
          prev && c.translate_providers.includes(prev) && providerReady(prev, c)
            ? prev
            : c.translate_providers.find((p) => providerReady(p, c) && (!isAiTranslateId(p) || c.ai_trigger !== "manual"))
              || c.translate_providers.find((p) => providerReady(p, c)) || "",
        );
      })
      .catch((e) => {
        if (alive) setActionError(errText(e));
      });
    invoke<OcrLanguage[]>("ocr_languages")
      .then((v) => {
        if (alive) setLanguages(v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Draw the source screenshot onto the stage canvas.
  useEffect(() => {
    const el = stageCanvasRef.current;
    if (!el || !image) return;
    el.width = image.width;
    el.height = image.height;
    el.getContext("2d")?.drawImage(image, 0, 0);
  }, [image]);

  // Track stage container size for crisp 1:1 / fit image scaling.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setStageSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, [panelOpen, mode]);

  const readyProviders = useMemo(
    () => (config ? config.translate_providers.filter((p) => providerReady(p, config)) : []),
    [config],
  );
  const canVision = !!config && visionReady(config);

  // Trigger OCR on initial mount (unless cache hit), language change, or manual re-run.
  useEffect(() => {
    if (!config) return;
    if (initCacheHit.current && ocrRunSeq.seq === 0 && ocr) {
      initCacheHit.current = false;
      return;
    }
    const request = ++ocrRequest.current;
    const engine =
      ocrRunSeq.engine ??
      (config.ocr_engine === "vision_api" && canVision ? "vision_api" : "windows");
    setOcrBusy(true);
    setOcrError("");
    invoke<OcrResponse>("ocr_image", { pinId, engine, lang })
      .then((result) => {
        if (request === ocrRequest.current) {
          setOcr(result);
          setEdited(null);
          setDebouncedEdited(null);
          setOcrBusy(false);
        }
      })
      .catch((e) => {
        if (request === ocrRequest.current) {
          setOcrError(errText(e));
          setOcrBusy(false);
        }
      });
    return () => {
      ++ocrRequest.current;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId, image, lang, config?.ocr_engine, ocrRunSeq.seq, ocrRunSeq.engine]);

  const recognizedText = config?.screenshot_ocr_keep_lines === false
    ? unwrapLines(ocr?.full_text ?? "")
    : ocr?.full_text ?? "";
  const text = edited ?? recognizedText;
  const effectiveText = debouncedEdited ?? recognizedText;
  const isWide = image.width / Math.max(1, image.height) >= 2.2 || image.height < 140;

  const activeBoxes: Box[] = useMemo(() => {
    if (!ocr || debouncedEdited !== null || !ocr.has_boxes) return [];
    return granularity === "line" ? ocr.lines : ocr.blocks;
  }, [ocr, debouncedEdited, granularity]);

  const sources = useMemo(() => {
    if (!ocr) return [];
    if (activeBoxes.length > 0) return activeBoxes.map((b) => b.text);
    const trimmed = effectiveText.trim();
    if (!trimmed) return [];
    const paras = trimmed
      .split(granularity === "line" ? /\r?\n/ : /\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    return paras.length > 0 ? paras : [trimmed];
  }, [ocr, activeBoxes, effectiveText, granularity]);

  const effectiveTarget = screenshotTarget(effectiveText, target);
  const readyAiProviders = useMemo(() => readyProviders.filter(isAiTranslateId), [readyProviders]);
  const [approvedAi, setApprovedAi] = useState("");
  const aiKey = JSON.stringify([pinId, effectiveText, effectiveTarget, compareAll, granularity]);
  const aiWaiting = config?.ai_trigger === "manual" && readyAiProviders.length > 0 &&
    (compareAll || isAiTranslateId(provider)) && approvedAi !== aiKey;
  useEffect(() => setApprovedAi(""), [aiKey, mode, provider]);

  // Single-engine block-aligned translation.
  const prevTransKey = useRef("");
  const completedBatches = useRef<{ key: string; output: string[] }>({ key: "", output: [] });
  const selectedAi = isAiTranslateId(provider) ? resolveAiEngine(provider, config) : null;
  const aiCredential = selectedAi?.provider?.api_key;
  const previousCredential = useRef(aiCredential);
  const sourceKey = JSON.stringify([
    pinId,
    provider,
    effectiveTarget,
    granularity,
    sources,
    selectedAi
      ? [
          selectedAi.engine?.id ?? "",
          selectedAi.provider?.id ?? "",
          selectedAi.provider?.base_url ?? "",
          selectedAi.effectiveModel,
          selectedAi.effectiveMode,
          selectedAi.systemPrompt,
          selectedAi.customPrompt,
        ]
      : null,
  ]);
  const transKey = JSON.stringify([mode, sourceKey, transRetrySeq]);
  useEffect(() => {
    if (previousCredential.current !== aiCredential) {
      previousCredential.current = aiCredential;
      completedBatches.current = { key: "", output: [] };
      prevTransKey.current = "";
    }
    if (completedBatches.current.key !== sourceKey) completedBatches.current = { key: sourceKey, output: [] };
    if (mode !== "translate" || compareAll || !ocr || !sources.length || !readyProviders.includes(provider) || aiWaiting) {
      setTranslationBusy(false);
      if (!sources.length || aiWaiting) {
        setTranslationError("");
        setTranslated(null);
      }
      return;
    }
    if (prevTransKey.current === transKey && translated && translated.length === sources.length) {
      return;
    }
    prevTransKey.current = transKey;
    let alive = true;
    let settled = false;
    let requestId: string | null = null;
    const isAi = isAiTranslateId(provider);
    const engineId = isAi ? (aiEngineIdFromProviderKey(provider) || null) : null;
    setTranslated(null);
    setTranslationBusy(true);
    setTranslationError("");
    const task = translateInBatches(sources, (blocks) => {
      requestId = crypto.randomUUID();
      return isAi
        ? invoke<string[]>("ai_translate_blocks", { blocks, target: effectiveTarget, requestId, engineId })
        : invoke<string[]>("translate_blocks", { blocks, provider, to: effectiveTarget, requestId });
    }, () => !alive, completedBatches.current.output, (output) => {
      if (alive && completedBatches.current.key === sourceKey) completedBatches.current.output = output;
    });
    task
      .then((result) => {
        settled = true;
        if (alive) {
          setTranslated(result);
          setTranslationBusy(false);
        }
      })
      .catch((e) => {
        settled = true;
        if (alive) {
          setTranslationError(errText(e));
          setTranslationBusy(false);
        }
      });
    return () => {
      alive = false;
      if (!settled && requestId) void invoke(isAi ? "ai_cancel" : "cancel_translate_blocks", { requestId }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transKey, compareAll, mode, ocr, provider, readyProviders, aiWaiting, aiCredential]);

  // Multi-engine parallel comparison (HapiGo style).
  const compareControllers = useRef(new Map<string, AbortController>());
  const compareAiTasks = useRef(new Map<string, { cancel: () => void }>());
  useEffect(() => {
    if (mode !== "translate" || !compareAll || !effectiveText.trim() || readyProviders.length === 0) {
      return;
    }
    let alive = true;
    const src = effectiveText.trim();
    setCompareResults(Object.fromEntries(readyProviders.map((p) => [p, { loading: true }])));
    for (const p of readyProviders) {
      if (isAiTranslateId(p)) continue;
      const controller = new AbortController();
      compareControllers.current.set(p, controller);
      api
        .translate(src, p, effectiveTarget, controller.signal)
        .then((r) => alive && !controller.signal.aborted && setCompareResults((s) => ({ ...s, [p]: { loading: false, result: r } })))
        .catch((e) => alive && !controller.signal.aborted && setCompareResults((s) => ({ ...s, [p]: { loading: false, error: errText(e) } })));
    }
    return () => {
      alive = false;
      compareControllers.current.forEach((controller) => controller.abort());
      compareControllers.current.clear();
    };
  }, [mode, compareAll, effectiveText, effectiveTarget, readyProviders]);

  const runCompareAiProvider = useCallback(
    (p: string, src: string, targetLang: string, cfg: Config) => {
      compareAiTasks.current.get(p)?.cancel();
      const resolved = resolveAiEngine(p, cfg);
      const engineId = resolved.engine?.id ?? (aiEngineIdFromProviderKey(p) || null);
      let active = true;
      const update = (next: CompareState) => {
        if (active) setCompareResults((s) => ({ ...s, [p]: next }));
      };
      update({ loading: true });
      let partial = "";
      const task = startAiTranslation(src, targetLang, resolved.effectiveMode, (delta) => {
        partial += delta;
        update({ loading: true, partial });
      }, engineId);
      const handle = {
        cancel() {
          active = false;
          task.cancel();
        },
      };
      compareAiTasks.current.set(p, handle);
      task.result
        .then((text) => update({ loading: false, result: { provider: p, text, detected: null, phonetic: null, dict: [] } }))
        .catch((e) => update({ loading: false, error: errText(e), partial }));
    },
    [],
  );

  useEffect(() => {
    if (mode !== "translate" || !compareAll || !effectiveText.trim() || readyAiProviders.length === 0 || !config || aiWaiting) return;
    const src = effectiveText.trim();
    for (const p of readyAiProviders) {
      runCompareAiProvider(p, src, effectiveTarget, config);
    }
    const tasks = compareAiTasks.current;
    return () => {
      tasks.forEach((task) => task.cancel());
      tasks.clear();
    };
  }, [mode, compareAll, effectiveText, effectiveTarget, readyAiProviders, config, aiWaiting, runCompareAiProvider]);

  const retryCompareProvider = (p: string) => {
    const src = effectiveText.trim();
    if (!src) return;
    if (isAiTranslateId(p)) {
      if (config) runCompareAiProvider(p, src, effectiveTarget, config);
      return;
    }
    compareControllers.current.get(p)?.abort();
    const controller = new AbortController();
    compareControllers.current.set(p, controller);
    setCompareResults((s) => ({ ...s, [p]: { loading: true } }));
    api
      .translate(src, p, effectiveTarget, controller.signal)
      .then((r) => { if (!controller.signal.aborted) setCompareResults((s) => ({ ...s, [p]: { loading: false, result: r } })); })
      .catch((e) => { if (!controller.signal.aborted) setCompareResults((s) => ({ ...s, [p]: { loading: false, error: errText(e) } })); });
  };

  // Vision translates the image independently of the local OCR result.
  useEffect(() => {
    ++visionRequest.current;
    setVisionText(null);
    setVisionBusy(false);
    setVisionError("");
    return () => {
      ++visionRequest.current;
    };
  }, [mode, pinId, image, lang, target]);

  const exitVision = () => {
    ++visionRequest.current;
    setVisionBusy(false);
    setVisionError("");
    setVisionText(null);
  };

  const runVisionTranslation = () => {
    const request = ++visionRequest.current;
    setVisionBusy(true);
    setVisionError("");
    setVisionText(null);
    setCompareAll(false);
    invoke<OcrResponse>("ocr_image", {
      pinId,
      engine: "vision_api",
      lang,
      visionTranslateTo: target === "auto" && (ocrBusy || !effectiveText.trim()) ? "auto" : effectiveTarget,
    })
      .then((result) => {
        if (request === visionRequest.current) {
          setVisionText(result.full_text);
          setVisionBusy(false);
        }
      })
      .catch((e) => {
        if (request === visionRequest.current) {
          setVisionError(errText(e));
          setVisionBusy(false);
        }
      });
  };

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const flashTip = useCallback((label: string) => {
    setActionError("");
    setCopyTip(label);
    clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyTip(""), 1600);
  }, []);

  const copy = useCallback(
    (value: string, label = "已复制", closeAfter = false) => {
      if (!value) return;
      api.copyText(value).then(
        () => {
          if (closeAfter) {
            onCloseWindow();
          } else {
            flashTip(label);
          }
        },
        (e) => setActionError(errText(e)),
      );
    },
    [flashTip, onCloseWindow],
  );

  const openQrUrl = useCallback(
    (url: string) => {
      const safe = safeHttpUrl(url);
      if (!safe) return;
      api.openUrl(safe).then(
        () => flashTip("已在浏览器打开链接"),
        (e) => setActionError(errText(e)),
      );
    },
    [flashTip],
  );

  const toggleSilentOcr = () => {
    if (!config) return;
    const next = !config.ocr_silent;
    const nextCfg: Config = { ...config, ocr_silent: next };
    setConfig(nextCfg);
    api
      .updateConfig({ ocr_silent: next })
      .then(() => {
        const hk = nextCfg.screenshot_ocr_hotkey?.trim() || "截图 OCR 快捷键";
        flashTip(next ? `已开启静默 OCR（下次 ${hk} 直接复制）` : "已关闭静默 OCR");
      })
      .catch((e) => setActionError(errText(e)));
  };

  const resultText = useMemo(() => {
    if (visionText) return visionText;
    if (compareAll) {
      for (const p of readyProviders) {
        if (compareResults[p]?.result?.text) return compareResults[p].result!.text;
      }
      return "";
    }
    return translated?.join(granularity === "block" ? "\n\n" : "\n") ?? "";
  }, [visionText, compareAll, readyProviders, compareResults, translated, granularity]);

  const bilingualText = useMemo(() => {
    if (!compareAll && !visionText && activeBoxes.length > 0 && translated && translated.length === activeBoxes.length) {
      return activeBoxes.map((b, i) => `${b.text}\n${translated[i]}`).join("\n\n");
    }
    if (text.trim() && resultText.trim()) {
      return `${text.trim()}\n\n${resultText.trim()}`;
    }
    return "";
  }, [activeBoxes, translated, text, resultText, compareAll, visionText]);

  // Keyboard shortcuts:
  // - Enter: copy primary result (OCR text / translation)
  // - Shift+Enter or Ctrl+B (translate mode): copy bilingual (source + translation)
  // - Ctrl+Shift+C (translate mode): copy original OCR source text
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const inInput =
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName));
      const inButton = e.target instanceof HTMLElement && e.target.tagName === "BUTTON";
      const k = e.key.toLowerCase();

      if (mode === "translate") {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k === "b") {
          if (bilingualText) {
            e.preventDefault();
            copy(bilingualText, "已复制双语对照");
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && k === "c" && !inInput) {
          if (text) {
            e.preventDefault();
            copy(text, "原文已复制");
          }
          return;
        }
        if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !inInput && !inButton) {
          if (bilingualText) {
            e.preventDefault();
            copy(bilingualText, "已复制双语对照");
          }
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k === "c" && !inInput) {
        if (!window.getSelection()?.toString()) {
          const val = mode === "ocr" ? text : resultText;
          if (val) {
            e.preventDefault();
            copy(val, mode === "ocr" ? "已复制全部文字" : "译文已复制");
          }
        }
        return;
      }

      if (e.key !== "Enter" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (inInput || inButton) return;
      const val = mode === "ocr" ? text : resultText;
      if (!val) return;
      e.preventDefault();
      copy(val, mode === "ocr" ? "已复制全部文字" : "译文已复制");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, text, resultText, bilingualText, copy]);

  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const stageAvailW = Math.max(40, stageSize.width - 16);
  const stageAvailH = Math.max(40, stageSize.height - 16);
  // Crisp native pixel scaling: never blow up small screenshots beyond 1.25x native screen size.
  const imgScale = Math.min(
    stageAvailW / Math.max(1, image.width),
    stageAvailH / Math.max(1, image.height),
    1.25 / dpr,
  );
  const dispW = Math.max(1, Math.round(image.width * imgScale));
  const dispH = Math.max(1, Math.round(image.height * imgScale));

  const showOverlayOnImage =
    mode === "translate" &&
    !compareAll &&
    !visionText &&
    debouncedEdited === null &&
    Boolean(ocr?.has_boxes) &&
    activeBoxes.length > 0 &&
    translated?.length === activeBoxes.length &&
    (panelOpen ? inPlaceOnStage : !showOriginal);

  const overlayBoxStyles = useMemo(() => {
    if (!showOverlayOnImage || !translated) return [];
    return activeBoxes.map((box, i) => ({
      fontSize: fontSize || fitFont(translated[i], box, image),
      ...backgroundFor(image, box),
    }));
  }, [showOverlayOnImage, activeBoxes, translated, image, fontSize]);

  const qrCodes = useMemo(() => ocr?.qr_codes ?? [], [ocr]);
  const firstQrUrl = useMemo(() => {
    for (const qr of qrCodes) {
      const url = safeHttpUrl(qr.text);
      if (url) return url;
    }
    return null;
  }, [qrCodes]);

  const emptyOcr = Boolean(ocr && !ocrBusy && !text.trim() && qrCodes.length === 0);
  const charCount = text.trim().length;

  const statusText = useMemo(() => {
    if (copyTip) return copyTip;
    if (mode === "translate" && visionBusy) return "AI 精译中…";
    if (mode === "translate" && visionText) return "AI 精译完成";
    if (ocrBusy) return "正在识别文字…";
    if (mode === "translate" && translationBusy) return "正在翻译…";
    if (emptyOcr) return "未识别到文字或二维码";
    if (ocr && mode === "ocr") {
      if (qrCodes.length > 0 && ocr.lines.length === 0) return `${qrCodes.length} 个二维码`;
      if (qrCodes.length > 0) return `${charCount} 字 · ${qrCodes.length} 个二维码`;
      return `${charCount} 字`;
    }
    if (ocr && mode === "translate") {
      return activeBoxes.length > 0 ? `${activeBoxes.length} 段` : `${charCount} 字`;
    }
    return "";
  }, [copyTip, ocrBusy, mode, translationBusy, visionBusy, visionText, emptyOcr, ocr, charCount, qrCodes.length, activeBoxes.length]);

  const scrollToPara = (i: number) => {
    paraRefs.current[i]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  return (
    <div className="pt-root" style={{ "--pt-result-size": `${fontSize || 13.5}px` } as React.CSSProperties}>
      {/* External Top Header Bar — never overlaps the screenshot */}
      <header className="pt-header" onMouseDown={onStartDrag}>
        <div className="pt-head-left">
          <div className="pt-mode-seg" onMouseDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={mode === "ocr" ? "active" : undefined}
              title="OCR 提取文字 (O)"
              onClick={() => onModeChange("ocr")}
            >
              OCR 文字
            </button>
            <button
              type="button"
              className={mode === "translate" ? "active" : undefined}
              title="截图翻译 (T)"
              onClick={() => onModeChange("translate")}
            >
              截图翻译
            </button>
          </div>
          {statusText && (
            <span className={`pt-head-status${copyTip || visionText ? " ok" : emptyOcr ? " warn" : ""}`}>
              {statusText}
            </span>
          )}
        </div>

        <div className="pt-head-right" onMouseDown={(e) => e.stopPropagation()}>
          {mode === "translate" && aiWaiting && !ocrBusy && text.trim() && (
            <button type="button" className="pt-head-btn" onClick={() => setApprovedAi(aiKey)}>开始 AI 翻译</button>
          )}
          {locked && (
            <button
              type="button"
              className="pt-head-btn warn"
              title="贴图已锁定（禁止移动与关闭），点击解锁"
              onClick={onUnlock}
            >
              已锁定 · 解锁
            </button>
          )}
          <button
            type="button"
            className={`pt-head-btn${panelOpen ? " active" : ""}`}
            title={panelOpen ? "收起独立文案框，切到纯原图模式" : "展开独立文案框，图文对照查看"}
            onClick={onTogglePanel}
          >
            {panelOpen ? "双栏对照" : "展开文案框"}
          </button>
          <button
            type="button"
            className="pt-head-btn"
            title="收起文字面板并作为普通贴图保留在桌面"
            onClick={onSwitchToPin}
          >
            <FloatPinIcon size={12.5} />
            <span>贴图</span>
          </button>
          <button
            type="button"
            className="pt-head-close"
            title={locked ? "贴图已锁定，请先点击「解锁」后再关闭" : "关闭窗口 (Esc)"}
            aria-label="关闭窗口"
            onClick={onCloseWindow}
          >
            <XIcon size={13} />
          </button>
        </div>
      </header>

      {ocr && !ocrBusy && (
        <div className="pt-engine-note">
          识别引擎：{ocr.engine === "vision_api" ? "视觉 API" : ocr.engine === "windows" ? "Windows OCR" : ocr.engine === "qr" ? "二维码识别" : ocr.engine}
          {config?.ocr_engine === "vision_api" && !canVision && ocr.engine === "windows" ? "（视觉 API 配置不完整，已使用 Windows OCR）" : ""}
          {qrCodes.length > 0 ? ` · 识别到 ${qrCodes.length} 个二维码` : ""}
          {!ocr.has_boxes && !(qrCodes.length > 0 && ocr.lines.length === 0) ? " · 此结果不含文字位置，无法在原图框选或原位叠加译文" : ""}
          {ocr.detected_script && <span> · 识别文字的书写系统：{ocr.detected_script}</span>}
          {ocr.language_tip && <div role="status">{ocr.language_tip}</div>}
        </div>
      )}

      {/* Main Split Body */}
      <div className={`pt-body${!panelOpen ? " single" : isWide ? " vertical" : " horizontal"}`}>
        {/* Image Stage */}
        <div
          className="pt-stage"
          ref={stageRef}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="pt-canvas-wrap" style={{ width: dispW, height: dispH }}>
            <div
              className="pt-canvas-inner"
              style={{
                width: image.width,
                height: image.height,
                transform: `scale(${imgScale})`,
              }}
            >
              <canvas ref={stageCanvasRef} />

              {/* OCR subtle boxes + live selectable text */}
              {mode === "ocr" && ocr?.has_boxes && (
                <>
                  {ocr.blocks.map((box, bi) => (
                    <div
                      key={`b-${bi}`}
                      className={`pt-box-outline${hoveredIdx === bi ? " hovered" : ""}`}
                      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                      onMouseEnter={() => setHoveredIdx(bi)}
                      onMouseLeave={() => setHoveredIdx(null)}
                    />
                  ))}
                  {ocr.lines.map((line, i) => {
                    const hasWords = line.words && line.words.length > 0;
                    const lineFont = Math.max(1, line.h * 0.88);
                    const lineScaleX = hasWords ? 1 : line.w / measureTextWidth(line.text, lineFont);
                    return (
                      <div
                        key={`l-${i}`}
                        className="pin-text-line pin-text-interactive"
                        style={{ left: line.x, top: line.y, width: line.w, height: line.h }}
                      >
                        {hasWords ? (
                          line.words.map((word, j) => {
                            const wf = Math.max(1, word.h * 0.88);
                            const sx = word.w / measureTextWidth(word.text, wf);
                            const next = line.words[j + 1];
                            const addSpace = Boolean(next && needsWordSpace(word.text, next.text));
                            return (
                              <span key={j}>
                                <span
                                  className="pin-text-word"
                                  style={{
                                    left: word.x - line.x,
                                    top: word.y - line.y,
                                    height: word.h,
                                    fontSize: wf,
                                    lineHeight: `${word.h}px`,
                                    transform: `scaleX(${sx})`,
                                  }}
                                >
                                  {word.text}
                                </span>
                                {addSpace && (
                                  <span
                                    className="pin-text-space"
                                    style={{
                                      left: word.x - line.x + word.w,
                                      top: word.y - line.y,
                                      width: Math.max(1, next.x - (word.x + word.w)),
                                      height: word.h,
                                      fontSize: wf,
                                      lineHeight: `${word.h}px`,
                                    }}
                                  >
                                    {" "}
                                  </span>
                                )}
                              </span>
                            );
                          })
                        ) : (
                          <span
                            className="pin-text-word"
                            style={{
                              left: 0,
                              top: 0,
                              height: line.h,
                              fontSize: lineFont,
                              lineHeight: `${line.h}px`,
                              transform: `scaleX(${lineScaleX})`,
                            }}
                          >
                            {line.text}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              {/* Detected QR code boxes */}
              {mode === "ocr" && qrCodes.map((qr, qi) => (
                <button
                  key={`qr-${qi}`}
                  type="button"
                  className={`pt-qr-box${hoveredQrIdx === qi ? " hovered" : ""}`}
                  title={`二维码：${qr.text}\n点击复制内容`}
                  aria-label={`复制二维码内容：${qr.text}`}
                  style={{ left: qr.x, top: qr.y, width: qr.w, height: qr.h }}
                  onMouseEnter={() => setHoveredQrIdx(qi)}
                  onMouseLeave={() => setHoveredQrIdx(null)}
                  onClick={() => copy(qr.text, "二维码内容已复制")}
                >
                  <span className="pt-qr-tag">QR</span>
                </button>
              ))}

              {/* Translate: either in-place overlay OR clean synced source boxes */}
              {mode === "translate" && showOverlayOnImage && activeBoxes.map((box, i) => (
                <div
                  key={`t-${i}`}
                  className={`pin-text-translation pin-text-interactive${hoveredIdx === i ? " hovered" : ""}`}
                  title={`${box.text}\n—\n${translated![i]}`}
                  style={{
                    left: box.x,
                    top: box.y,
                    width: box.w,
                    height: box.h,
                    ...(overlayBoxStyles[i] ?? {}),
                  }}
                  onMouseEnter={() => setHoveredIdx(i)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  onClick={() => scrollToPara(i)}
                >
                  {translated![i]}
                </div>
              ))}

              {mode === "translate" && !showOverlayOnImage && activeBoxes.map((box, i) => (
                <div
                  key={`s-${i}`}
                  className={`pt-box-outline interactive${hoveredIdx === i ? " hovered" : ""}`}
                  title={translated?.[i] ? `${box.text}\n→ ${translated[i]}` : box.text}
                  style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                  onMouseEnter={() => setHoveredIdx(i)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  onClick={() => scrollToPara(i)}
                />
              ))}
            </div>
          </div>

          {/* Floating micro-pill on image stage corner (only in dual-pane translate) */}
          {mode === "translate" && panelOpen && activeBoxes.length > 0 && translated && (
            <button
              type="button"
              className={`pt-stage-pill${inPlaceOnStage ? " active" : ""}`}
              title="在左侧原图上同步叠加原位译文"
              onClick={() => setInPlaceOnStage((v) => !v)}
            >
              {inPlaceOnStage ? "查看原图" : "原位叠加"}
            </button>
          )}
        </div>

        {/* Independent Text Panel (Dual-Pane Mode) */}
        {panelOpen && (
          <section className="pt-panel" onMouseDown={(e) => e.stopPropagation()}>
            {mode === "ocr" ? (
              <>
                <div className="pt-panel-bar">
                  <select
                    aria-label="识别语言"
                    value={lang}
                    onChange={(e) => {
                      setLang(e.target.value);
                      setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }));
                    }}
                  >
                    <option value="auto">自动语言</option>
                    {languages.map((l) => (
                      <option key={l.tag} value={l.tag}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={ocrBusy}
                    title="使用 Windows 离线 OCR 重新识别"
                    onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }))}
                  >
                    本机重识
                  </button>
                  {canVision && (
                    <button
                      type="button"
                      disabled={ocrBusy}
                      title="使用已配置的视觉 API 精细识别"
                      onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "vision_api" }))}
                    >
                      AI 精识
                    </button>
                  )}
                  <button
                    type="button"
                    className={`pt-push-right${config?.ocr_silent ? " active" : ""}`}
                    title="开启后，用快捷键截图 OCR 将静默识别并直接复制，不再弹窗"
                    onClick={toggleSilentOcr}
                  >
                    {config?.ocr_silent ? "静默:开" : "静默识别"}
                  </button>
                </div>

                <div className="pt-panel-content">
                  {ocrBusy ? (
                    <div className="pt-loading">
                      <div className="pt-skel w85" />
                      <div className="pt-skel w70" />
                      <div className="pt-skel w55" />
                    </div>
                  ) : ocrError ? (
                    <div className="pt-alert">
                      <span>识别失败：{ocrError}</span>
                      <button
                        type="button"
                        onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }))}
                      >
                        <RefreshIcon size={12} /> 重试
                      </button>
                    </div>
                  ) : emptyOcr ? (
                    <div className="pt-empty">
                      <strong>未识别到文字或二维码</strong>
                      <span>可尝试切换上方识别语言{canVision ? "，或点击「AI 精识」" : "，或在设置中配置视觉 API"}。</span>
                    </div>
                  ) : (
                    <>
                      {qrCodes.length > 0 && (
                        <div className="pt-qr-list">
                          {qrCodes.map((qr, qi) => {
                            const url = safeHttpUrl(qr.text);
                            return (
                              <div
                                key={qi}
                                className={`pt-qr-card${hoveredQrIdx === qi ? " hovered" : ""}`}
                                onMouseEnter={() => setHoveredQrIdx(qi)}
                                onMouseLeave={() => setHoveredQrIdx(null)}
                              >
                                <div className="pt-qr-card-head">
                                  <span className="pt-qr-badge">
                                    <QrCodeIcon size={12.5} />
                                    {qrCodes.length > 1 ? `二维码 #${qi + 1}` : "二维码"}
                                  </span>
                                  <div className="pt-qr-card-acts">
                                    {url && (
                                      <button
                                        type="button"
                                        className="pt-qr-open"
                                        title={`在浏览器打开：${url}`}
                                        onClick={() => openQrUrl(url)}
                                      >
                                        <ExternalOpenIcon size={11.5} /> 打开链接
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      title="复制此二维码内容"
                                      onClick={() => copy(qr.text, "二维码内容已复制")}
                                    >
                                      <CopyIcon size={11.5} /> 复制
                                    </button>
                                  </div>
                                </div>
                                <div className="pt-qr-text">{qr.text}</div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <textarea
                        className="pt-textarea"
                        aria-label="识别文字内容"
                        spellCheck={false}
                        value={text}
                        placeholder="识别结果将显示在此处，可直接编辑或局部复制…"
                        onChange={(e) => setEdited(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key !== "Escape") e.stopPropagation();
                        }}
                      />
                    </>
                  )}
                </div>

                <div className="pt-panel-foot">
                  <button
                    type="button"
                    className="primary"
                    disabled={!text}
                    title="复制全部文字 (Enter)"
                    onClick={() => copy(text, "已复制全部文字")}
                  >
                    复制全部
                  </button>
                  <button
                    type="button"
                    disabled={!text}
                    title="复制全部文字并关闭窗口"
                    onClick={() => copy(text, "已复制", true)}
                  >
                    复制并关闭
                  </button>
                  <button
                    type="button"
                    disabled={!text}
                    title="合并换行为单行后复制"
                    onClick={() => copy(unwrapLines(text), "已去换行复制")}
                  >
                    去换行
                  </button>
                  <button
                    type="button"
                    className="pt-push-right"
                    disabled={!text}
                    onClick={() => onModeChange("translate")}
                  >
                    翻译 →
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="pt-panel-bar">
                  <select
                    aria-label="目标语言"
                    value={target}
                    onChange={(e) => setTarget(e.target.value)}
                  >
                    {TARGETS.map(([v, label]) => (
                      <option key={v} value={v}>
                        译为 {label}
                      </option>
                    ))}
                  </select>

                  <div className="pt-eng-strip">
                    {readyProviders.map((p) => {
                      const m = providerDisplayMeta(p, config);
                      const label = isAiTranslateId(p) ? m.name : m.name.replace(/翻译$/, "").trim();
                      return (
                        <button
                          key={p}
                          type="button"
                          className={`pt-eng-pill${!compareAll && provider === p ? " active" : ""}`}
                          title={m.subtitle ? `${m.name} · ${m.subtitle}` : m.name}
                          onClick={() => {
                            exitVision();
                            setCompareAll(false);
                            setProvider(p);
                          }}
                        >
                          <ProviderIcon provider={p} hint={m.iconHint} size={13} />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                    {readyProviders.length > 1 && (
                      <button
                        type="button"
                        className={`pt-eng-pill${compareAll ? " active" : ""}`}
                        title="同时调用全部已配置引擎对比译文"
                        onClick={() => {
                          exitVision();
                          setCompareAll((v) => !v);
                        }}
                      >
                        对比
                      </button>
                    )}
                    <button
                      type="button"
                      className="pt-eng-pill"
                      title="配置更多翻译引擎（Google / 微软 / 火山 / 百度 / 有道 / DeepL / DeepLX / AI）"
                      onClick={() => api.openSettings("translate").catch(() => {})}
                    >
                      + 翻译引擎
                    </button>
                  </div>

                  {!compareAll && !visionText && (
                    <button
                      type="button"
                      title={granularity === "block" ? "当前按段落翻译，点击切为逐行" : "当前逐行翻译，点击切为分段"}
                      onClick={() => setGranularity((g) => (g === "block" ? "line" : "block"))}
                    >
                      {granularity === "block" ? "分段" : "逐行"}
                    </button>
                  )}

                  <button type="button" className={compareSource ? "active" : undefined} onClick={() => setCompareSource((v) => !v)}>
                    原文对照
                  </button>
                  <label className="pt-font-control">字号
                    <select aria-label="译文字号" value={fontSize} onChange={(e) => setFontSize(Number(e.target.value))}>
                      <option value={0}>自动</option>
                      {Array.from(new Set([10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, ...(fontSize ? [fontSize] : [])])).sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}px</option>)}
                    </select>
                  </label>
                  {canVision && (
                    <button
                      type="button"
                      className={visionText ? "active" : undefined}
                      disabled={visionBusy}
                      title="发送原图至视觉 API 结合语境直译"
                      onClick={runVisionTranslation}
                    >
                      {visionBusy ? "AI 译中…" : "AI 精译"}
                    </button>
                  )}
                </div>

                <div className="pt-panel-content pt-trans-scroll">
                  {/* Collapsible Editable Source Box */}
                  {ocr && !emptyOcr && (
                    <div className={`pt-src-card${sourceExpanded ? " open" : ""}`}>
                      <button type="button" className="pt-src-head" aria-expanded={sourceExpanded} onClick={() => setSourceExpanded((v) => !v)}>
                        <span>识别原文{edited !== null ? "（已修改）" : ""}</span>
                        <span className="pt-src-toggle">{sourceExpanded ? "收起" : "展开 / 编辑"}</span>
                      </button>
                      {sourceExpanded ? (
                        <textarea
                          className="pt-src-edit"
                          rows={3}
                          spellCheck={false}
                          value={text}
                          onChange={(e) => setEdited(e.target.value)}
                          onKeyDown={(e) => {
                        if (e.key !== "Escape") e.stopPropagation();
                      }}
                        />
                      ) : (
                        <div className="pt-src-preview" onClick={() => setSourceExpanded(true)}>
                          {text.replace(/\s+/g, " ")}
                        </div>
                      )}
                    </div>
                  )}

                  {compareSource && (compareAll || visionText) && text.trim() && (
                    <div className="pt-compare-source">{text}</div>
                  )}
                  {/* States */}
                  {ocrBusy && !visionBusy && !visionError && !visionText ? (
                    <div className="pt-loading">
                      <div className="pt-skel w85" />
                      <div className="pt-skel w60" />
                    </div>
                  ) : ocrError && !visionBusy && !visionError && !visionText ? (
                    <div className="pt-alert">
                      <span>识别失败：{ocrError}</span>
                      <button
                        type="button"
                        onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }))}
                      >
                        重试
                      </button>
                    </div>
                  ) : visionBusy ? (
                    <div className="pt-loading">
                      <div className="pt-skel w85" />
                      <div className="pt-skel w70" />
                      <div className="pt-skel w50" />
                    </div>
                  ) : visionError ? (
                    <div className="pt-alert">
                      <span>AI 精译失败：{visionError}</span>
                      <button type="button" onClick={runVisionTranslation}>重试</button>
                    </div>
                  ) : visionText ? (
                    <div className="pt-result-card">
                      <div className="pt-card-label">
                        <span className="pt-card-eng">
                          <ProviderIcon provider="ai" size={14} />
                          AI 视觉直译
                        </span>
                        <button type="button" onClick={() => copy(visionText, "译文已复制")}>
                          <CopyIcon size={12} /> 复制
                        </button>
                      </div>
                      <div className="pt-result-body">{visionText}</div>
                    </div>
                  ) : emptyOcr ? (
                    <div className="pt-empty">
                      <strong>未识别到可翻译文字</strong>
                      <span>可切到 OCR 调整识别语言{canVision ? "，或点击上方「AI 精译」直接识图翻译" : ""}。</span>
                    </div>
                  ) : compareAll ? (
                    <div className="pt-compare-list">
                      {readyProviders.map((p) => {
                        const m = providerDisplayMeta(p, config);
                        const st = compareResults[p];
                        return (
                          <div key={p} className="pt-result-card">
                            <div className="pt-card-label">
                              <span className="pt-card-eng" title={m.subtitle ? `${m.name} · ${m.subtitle}` : m.name}>
                                <ProviderIcon provider={p} hint={m.iconHint} size={14} />
                                {m.name}
                              </span>
                              <button
                                type="button"
                                disabled={!st?.result?.text}
                                onClick={() => st?.result?.text && copy(st.result.text, `${m.name} 译文已复制`)}
                              >
                                <CopyIcon size={12} /> 复制
                              </button>
                            </div>
                            {isAiTranslateId(p) && aiWaiting ? (
                              <button type="button" onClick={() => setApprovedAi(aiKey)}>开始 AI 翻译</button>
                            ) : st?.partial ? (
                              <div className="pt-result-body">{st.partial}</div>
                            ) : !st || st.loading ? (
                              <div className="pt-loading compact">
                                <div className="pt-skel w85" />
                                <div className="pt-skel w55" />
                              </div>
                            ) : st.error ? (
                              <div className="pt-alert inline">
                                <span>{st.error}</span>
                                <button type="button" onClick={() => retryCompareProvider(p)}>重试</button>
                              </div>
                            ) : (
                              <div className="pt-result-body">{st.result?.text}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : aiWaiting ? (
                    <div className="pt-empty"><button type="button" onClick={() => setApprovedAi(aiKey)}>开始 AI 翻译</button></div>
                  ) : translationBusy ? (
                    <div className="pt-loading">
                      <div className="pt-skel w85" />
                      <div className="pt-skel w70" />
                      <div className="pt-skel w60" />
                    </div>
                  ) : translationError ? (
                    <div className="pt-alert">
                      <span>翻译失败：{translationError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          prevTransKey.current = "";
                          setTranslationError("");
                          setTransRetrySeq((n) => n + 1);
                        }}
                      >
                        重试
                      </button>
                    </div>
                  ) : translated && translated.length === sources.length && sources.length > 0 ? (
                    <div className="pt-para-list">
                      {translated.map((item, i) => (
                        <div
                          key={i}
                          ref={(el) => {
                            paraRefs.current[i] = el;
                          }}
                          className={`pt-para-item${hoveredIdx === i ? " hovered" : ""}`}
                          onMouseEnter={() => setHoveredIdx(i)}
                          onMouseLeave={() => setHoveredIdx(null)}
                        >
                          <div className="pt-para-text">
                            {compareSource && <div className="pt-compare-source">{sources[i]}</div>}
                            {item}
                          </div>
                          <button
                            type="button"
                            className="pt-para-copy"
                            title="复制此段译文"
                            onClick={() => copy(item, "已复制该段")}
                          >
                            <CopyIcon size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : resultText ? (
                    <div className="pt-result-card">
                      <div className="pt-result-body">{resultText}</div>
                    </div>
                  ) : !readyProviders.length ? (
                    <div className="pt-empty">
                      <strong>暂无可用翻译引擎</strong>
                      <button type="button" onClick={() => api.openSettings("translate")}>打开翻译设置</button>
                    </div>
                  ) : null}
                </div>

                <div className="pt-panel-foot">
                  <button
                    type="button"
                    className="primary"
                    disabled={!resultText}
                    title="复制全部译文 (Enter)"
                    onClick={() => copy(resultText, "译文已复制")}
                  >
                    复制译文
                  </button>
                  <button
                    type="button"
                    className="pt-btn-kbd"
                    disabled={!bilingualText}
                    title="复制原文 + 译文对照 (Shift+Enter / Ctrl+B)"
                    onClick={() => copy(bilingualText, "已复制双语对照")}
                  >
                    <span>双语复制</span>
                    <kbd>Ctrl+B</kbd>
                  </button>
                  <button
                    type="button"
                    disabled={!text}
                    title="复制识别原文 (Ctrl+Shift+C)"
                    onClick={() => copy(text, "原文已复制")}
                  >
                    复制原文
                  </button>
                  <button
                    type="button"
                    className="pt-push-right"
                    disabled={!text}
                    title="送入独立聚合翻译弹窗"
                    onClick={() => {
                      if (text) api.openTranslate(text, true).catch((e) => setActionError(errText(e)));
                    }}
                  >
                    独立窗
                  </button>
                </div>
              </>
            )}
          </section>
        )}
      </div>

      {/* Single-Pane Error Feedback (when panel is collapsed) */}
      {!panelOpen && (ocrError || (mode === "translate" && (visionError || translationError || (!readyProviders.length && !ocrBusy && !emptyOcr)))) && (
        <div className="pt-single-alert" onMouseDown={(e) => e.stopPropagation()}>
          <span>
            {ocrError
              ? `识别失败：${ocrError}`
              : visionError
                ? `AI 精译失败：${visionError}`
                : translationError
                  ? `翻译失败：${translationError}`
                  : "暂无可用翻译引擎，请先在设置中配置"}
          </span>
          <div className="pt-single-alert-acts">
            {ocrError ? (
              <button
                type="button"
                onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }))}
              >
                重试识别
              </button>
            ) : visionError ? (
              <button type="button" onClick={runVisionTranslation}>重试</button>
            ) : translationError ? (
              <button
                type="button"
                onClick={() => {
                  prevTransKey.current = "";
                  setTranslationError("");
                  setTransRetrySeq((n) => n + 1);
                }}
              >
                重试翻译
              </button>
            ) : (
              <button type="button" onClick={() => api.openSettings("translate").catch(() => {})}>
                打开设置
              </button>
            )}
            <button type="button" onClick={onTogglePanel}>展开文案框</button>
          </div>
        </div>
      )}

      {/* Single-Pane External Bottom Bar (only when panel is collapsed — NEVER covers image) */}
      {!panelOpen && (
        <footer className="pt-single-bar" onMouseDown={(e) => e.stopPropagation()}>
          {mode === "ocr" ? (
            <>
              <button type="button" className="primary" disabled={!text} onClick={() => copy(text, "已复制全部文字")}>
                复制全部
              </button>
              {firstQrUrl && (
                <button type="button" title={`在浏览器打开：${firstQrUrl}`} onClick={() => openQrUrl(firstQrUrl)}>
                  打开链接
                </button>
              )}
              <button type="button" disabled={!text} onClick={() => copy(unwrapLines(text), "已去换行复制")}>
                去换行
              </button>
              <select
                aria-label="识别语言"
                value={lang}
                onChange={(e) => {
                  setLang(e.target.value);
                  setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "windows" }));
                }}
              >
                <option value="auto">自动语言</option>
                {languages.map((l) => (
                  <option key={l.tag} value={l.tag}>
                    {l.name}
                  </option>
                ))}
              </select>
              {canVision && (
                <button type="button" disabled={ocrBusy} onClick={() => setOcrRunSeq((s) => ({ seq: s.seq + 1, engine: "vision_api" }))}>
                  AI 精识
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className={showOriginal ? "active" : undefined}
                onClick={() => setShowOriginal((v) => !v)}
              >
                {showOriginal ? "显示译文" : "查看原图"}
              </button>
              {!compareAll && (
                <button type="button" onClick={() => setGranularity((g) => (g === "block" ? "line" : "block"))}>
                  {granularity === "block" ? "分段" : "逐行"}
                </button>
              )}
              <button type="button" className="primary" disabled={!resultText} title="复制译文 (Enter)" onClick={() => copy(resultText, "译文已复制")}>
                复制译文
              </button>
              <button type="button" disabled={!bilingualText} title="复制原文 + 译文对照 (Shift+Enter / Ctrl+B)" onClick={() => copy(bilingualText, "已复制双语对照")}>
                双语
              </button>
              <select aria-label="目标语言" value={target} onChange={(e) => setTarget(e.target.value)}>
                {TARGETS.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
              <select
                aria-label="翻译引擎"
                value={provider}
                onChange={(e) => {
                  if (e.target.value === "__settings__") {
                    api.openSettings("translate").catch(() => {});
                    return;
                  }
                  exitVision();
                  setCompareAll(false);
                  setProvider(e.target.value);
                }}
              >
                <option value="" disabled>
                  选择引擎
                </option>
                {readyProviders.map((p) => (
                  <option key={p} value={p}>
                    {providerDisplayMeta(p, config).name}
                  </option>
                ))}
                <option value="__settings__">+ 配置更多翻译引擎…</option>
              </select>
            </>
          )}
          <button type="button" className="pt-push-right" onClick={onTogglePanel}>
            展开文案框
          </button>
        </footer>
      )}

      {actionError && (
        <div className="pt-error-bar" onClick={() => setActionError("")}>
          {actionError}
        </div>
      )}
    </div>
  );
}
