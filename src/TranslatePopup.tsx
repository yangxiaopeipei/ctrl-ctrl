import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { allTranslateProviderKeys, api, errText, isAiTranslateId, providerDisplayMeta, providerReady, resolveAiEngine } from "./api";
import type { Clip, Config, TranslateResult } from "./api";
import { AiTranslationFooterMeta, AiTranslationHeaderControls, useAiTranslations } from "./AiTranslation";
import { ProviderIcon } from "./ProviderIcon";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ClipboardIcon,
  CopyIcon,
  ExternalOpenIcon,
  GlobeIcon,
  PinFilledIcon,
  PinIcon,
  RefreshIcon,
  SettingsIcon,
  useFonts,
  useTheme,
  XIcon,
} from "./ui";

const POPUP_W = 496;

const LANGS: [string, string][] = [
  ["auto", "自动（中英互译）"],
  ["zh", "中文"],
  ["en", "英语"],
  ["ja", "日语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西语"],
  ["ru", "俄语"],
];

const LANG_NAMES: Record<string, string> = {
  auto: "自动检测",
  zh: "中文",
  "zh-cn": "中文",
  "zh-chs": "中文",
  "zh-hans": "中文",
  "zh-tw": "繁体中文",
  "zh-hant": "繁体中文",
  en: "英语",
  "en-us": "英语",
  "en-gb": "英语",
  ja: "日语",
  jp: "日语",
  ko: "韩语",
  kor: "韩语",
  fr: "法语",
  fra: "法语",
  de: "德语",
  es: "西语",
  spa: "西语",
  ru: "俄语",
  pt: "葡语",
  it: "意语",
};

function langName(code: string | null | undefined): string {
  if (!code) return "自动";
  const k = code.trim().toLowerCase();
  return LANG_NAMES[k] ?? code.toUpperCase();
}

function hasCjk(s: string): boolean {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(s);
}

function effectiveTarget(text: string, to: string): string {
  if (!to || to === "auto") return hasCjk(text) ? "en" : "zh";
  return to;
}

function splitDictLine(line: string): [string | null, string] {
  const m = line.match(/^([a-z]+\.|[a-z]+\s|[\u4e00-\u9fa5]{1,3}[.、:])\s*(.+)$/i);
  if (m) return [m[1].trim(), m[2]];
  return [null, line];
}

interface ProviderState {
  loading: boolean;
  result?: TranslateResult;
  error?: string;
}

export default function TranslatePopup() {
  const [config, setConfig] = useState<Config | null>(null);
  const [rawText, setRawText] = useState("");
  const [to, setTo] = useState("auto");
  const [activeProvIdx, setActiveProvIdx] = useState(0);
  const [dictOpen, setDictOpen] = useState<Record<string, boolean>>({});
  const [results, setResults] = useState<Record<string, ProviderState>>({});
  const [recentClip, setRecentClip] = useState<Clip | null>(null);
  const [winPinned, setWinPinned] = useState(false);
  const [toast, setToast] = useState("");
  const [showSeq, setShowSeq] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const [manualRun, setManualRun] = useState(0);
  const [sourceExpanded, setSourceExpanded] = useState(true);
  const [sourceCollapsible, setSourceCollapsible] = useState(false);

  const measureRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pickerWrapRef = useRef<HTMLDivElement>(null);
  const instantRef = useRef(false);
  const toastTimer = useRef(0);
  const lastSize = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const batchSeqRef = useRef(0);
  const manualRequestRef = useRef<{ text: string; to: string } | null>(null);
  const clipLoadRef = useRef(0);

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 1600);
  }, []);

  const reloadConfig = useCallback(() => {
    api
      .getConfig()
      .then((c) => {
        setConfig(c);
        setTo((prev) => (prev === "auto" && c.translate_target ? c.translate_target : prev));
      })
      .catch(console.error);
  }, []);

  useEffect(() => {
    reloadConfig();
    const unShow = listen<{ text: string | null }>("translate-show", (e) => {
      ++clipLoadRef.current;
      const incoming = e.payload.text?.trim() ?? "";
      lastSize.current = { w: 0, h: 0 };
      instantRef.current = Boolean(incoming);
      setRawText(incoming);
      setActiveProvIdx(0);
      setDictOpen({});
      setPickerOpen(false);
      setSourceExpanded(true);
      setShowSeq((s) => s + 1);
      setTimeout(() => {
        if (!incoming) {
          textareaRef.current?.focus();
        } else {
          textareaRef.current?.blur();
        }
      }, 25);
    });
    const unHide = listen("translate-hide", () => {
      ++clipLoadRef.current;
      manualRequestRef.current = null;
      setRawText("");
    });
    const unCfg = listen("config-changed", reloadConfig);
    return () => {
      clearTimeout(toastTimer.current);
      unShow.then((f) => f());
      unHide.then((f) => f());
      unCfg.then((f) => f());
    };
  }, [reloadConfig]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pickerWrapRef.current && !pickerWrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [pickerOpen]);

  const providers = useMemo(
    () => (config ? config.translate_providers.filter((p) => providerReady(p, config)) : []),
    [config],
  );
  const allProviders = useMemo(() => allTranslateProviderKeys(config), [config]);
  const activeAiKeys = useMemo(() => providers.filter(isAiTranslateId), [providers]);

  const text = rawText.trim();
  const ai = useAiTranslations(config, activeAiKeys, text, to, showSeq);

  useEffect(() => {
    if (text) return;
    let alive = true;
    api
      .clipList("", 8)
      .then((list) => {
        if (!alive) return;
        setRecentClip(list.find((c) => c.kind === "text" && c.content.trim().length > 0) ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [text, showSeq]);

  const providerBatch = useRef<AbortController | null>(null);
  const runProvider = useCallback((p: string, src: string, target: string) => {
    const seq = batchSeqRef.current;
    setResults((s) => ({ ...s, [p]: { loading: true } }));
    api
      .translate(src, p, target, providerBatch.current?.signal)
      .then((r) => {
        if (batchSeqRef.current === seq) {
          setResults((s) => ({ ...s, [p]: { loading: false, result: r } }));
        }
      })
      .catch((e) => {
        if (batchSeqRef.current === seq) {
          setResults((s) => ({ ...s, [p]: { loading: false, error: errText(e) } }));
        }
      });
  }, []);

  useEffect(() => {
    const seq = ++batchSeqRef.current;
    if (!text || providers.length === 0) {
      setResults({});
      return;
    }
    const requested = manualRequestRef.current;
    manualRequestRef.current = null;
    if (ai.trigger === "manual" && (!requested || requested.text !== text || requested.to !== to)) {
      setResults({});
      return;
    }
    let alive = true;
    const controller = new AbortController();
    providerBatch.current = controller;
    setResults(Object.fromEntries(providers.filter((p) => !isAiTranslateId(p)).map((p) => [p, { loading: true }])));
    const delay = instantRef.current ? 30 : 500;
    instantRef.current = false;
    const t = setTimeout(() => {
      for (const p of providers) {
        if (isAiTranslateId(p)) continue;
        api
          .translate(text, p, to, controller.signal)
          .then((r) => alive && batchSeqRef.current === seq && setResults((s) => ({ ...s, [p]: { loading: false, result: r } })))
          .catch((e) => alive && batchSeqRef.current === seq && setResults((s) => ({ ...s, [p]: { loading: false, error: errText(e) } })));
      }
    }, delay);
    return () => {
      alive = false;
      clearTimeout(t);
      controller.abort();
      providerBatch.current = null;
    };
  }, [text, to, providers, ai.trigger, manualRun]);

  // Default expanded (up to 180px); offer a manual collapse toggle to 2 lines (42px) for 3+ line sources.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const sh = ta.scrollHeight;
    setSourceCollapsible(Boolean(text) && sh > 46);
    const maxH = sourceExpanded ? 180 : 42;
    ta.style.height = `${Math.max(22, Math.min(maxH, sh))}px`;
  }, [rawText, text, showSeq, sourceExpanded]);

  // Auto-fit window height tightly to content (keeps top edge pinned in Rust).
  const syncWindowSize = useCallback(() => {
    const el = measureRef.current;
    if (!el) return;
    const rawH = Math.ceil(el.getBoundingClientRect().height);
    const minH = pickerOpen ? 412 : 168;
    const h = Math.max(minH, Math.min(600, rawH));
    if (Math.abs(h - lastSize.current.h) >= 2 || POPUP_W !== lastSize.current.w) {
      lastSize.current = { w: POPUP_W, h };
      api.resizePopup(POPUP_W, h).catch(() => {});
    }
  }, [pickerOpen]);

  useLayoutEffect(() => {
    syncWindowSize();
    const raf = requestAnimationFrame(() => syncWindowSize());
    const el = measureRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(raf);
    }
    const obs = new ResizeObserver(() => syncWindowSize());
    obs.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      obs.disconnect();
    };
  }, [syncWindowSize, text, results, ai.controls, ai.trigger, dictOpen, pickerOpen, sourceExpanded, showSeq]);

  const getCompletedText = useCallback(
    (p: string | undefined) => {
      if (!p) return undefined;
      if (isAiTranslateId(p)) {
        const ctrl = ai.get(p);
        return ctrl?.complete && ctrl.text ? ctrl.text : undefined;
      }
      return results[p]?.result?.text;
    },
    [ai, results],
  );

  const safeIdx = activeProvIdx < providers.length ? activeProvIdx : 0;
  const activeProv = providers[safeIdx];
  const activeResult = getCompletedText(activeProv);
  const fallbackResult = useMemo(() => {
    if (activeResult) return activeResult;
    for (const p of providers) {
      const value = getCompletedText(p);
      if (value) return value;
    }
    return undefined;
  }, [activeResult, getCompletedText, providers]);

  const fallbackProvider = activeResult ? activeProv : providers.find((p) => !!getCompletedText(p));

  const detectedCode = useMemo(() => {
    const curDet = activeProv ? results[activeProv]?.result?.detected : null;
    if (curDet) return curDet;
    for (const p of providers) {
      if (results[p]?.result?.detected) return results[p].result!.detected;
    }
    return null;
  }, [activeProv, providers, results]);

  const tgtLangLabel = langName(effectiveTarget(text, to));

  const copy = useCallback(
    (val?: string, msg = "译文已复制") =>
      val && api.copyText(val).then(() => notify(msg), (e) => notify(errText(e))),
    [notify],
  );
  const paste = useCallback(
    (val?: string) => val && api.pasteText(val).catch((e) => notify(errText(e))),
    [notify],
  );

  const cycleLang = useCallback((delta = 1) => {
    setTo((cur) => {
      const idx = LANGS.findIndex(([c]) => c === cur);
      const next = (idx + delta + LANGS.length) % LANGS.length;
      return LANGS[next][0];
    });
  }, []);

  const searchWeb = useCallback(() => {
    if (!text) return;
    const tpl = config?.web_searches[0]?.url || "https://www.google.com/search?q={query}";
    api.openUrl(tpl.replace("{query}", encodeURIComponent(text))).catch((e) => notify(errText(e)));
  }, [text, config, notify]);

  const togglePin = () => {
    const p = !winPinned;
    setWinPinned(p);
    api.setPinned(p);
    notify(p ? "已钉住翻译窗口" : "已取消钉住");
  };

  const toggleProvider = useCallback(
    (p: string) => {
      if (!config) return;
      if (!providerReady(p, config)) {
        setPickerOpen(false);
        api.openSettings("translate").catch(() => {});
        return;
      }
      const enabled = config.translate_providers.includes(p);
      const nextList = enabled
        ? config.translate_providers.filter((x) => x !== p)
        : [...config.translate_providers, p];
      if (nextList.filter((x) => providerReady(x, config)).length === 0) {
        notify("至少保留一个可用的翻译引擎");
        return;
      }
      const nextCfg: Config = { ...config, translate_providers: nextList };
      instantRef.current = true;
      setConfig(nextCfg);
      const label = providerDisplayMeta(p, config).name;
      api
        .updateConfig({ translate_providers: nextList })
        .then(() => notify(`${enabled ? "已停用" : "已启用"} ${label}`))
        .catch((e) => notify(errText(e)));
    },
    [config, notify],
  );

  const onKeyRef = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    onKeyRef.current = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Alt") setAltHeld(true);
      const target = e.target instanceof Element ? e.target : null;
      const inControl = !!target?.closest('input, textarea, select, button, a[href], [contenteditable]:not([contenteditable="false"]), [role="button"]');
      if (e.key === "Escape" && !target?.closest("select")) {
        e.preventDefault();
        if (pickerOpen) {
          setPickerOpen(false);
          return;
        }
        ai.cancelAll();
        api.hide();
        return;
      }
      if (e.key === "Tab" && e.ctrlKey) {
        e.preventDefault();
        cycleLang(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.ctrlKey && e.key === "Enter") {
        if (fallbackResult) {
          e.preventDefault();
          paste(fallbackResult);
        }
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c" && text) {
        e.preventDefault();
        copy(text, "原文已复制");
        return;
      }
      if (e.ctrlKey && e.key === ",") {
        e.preventDefault();
        api.openSettings("translate");
        return;
      }
      if (e.altKey && /^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const p = providers[idx];
        const value = getCompletedText(p);
        if (value) {
          e.preventDefault();
          setActiveProvIdx(idx);
          copy(value);
        }
        return;
      }
      if (!inControl) {
        if (e.key === "Enter" && fallbackResult) {
          e.preventDefault();
          copy(fallbackResult);
          return;
        }
        if ((e.key === "ArrowDown" || e.key === "ArrowRight") && providers.length > 1) {
          e.preventDefault();
          setActiveProvIdx((i) => (i + 1) % providers.length);
          return;
        }
        if ((e.key === "ArrowUp" || e.key === "ArrowLeft") && providers.length > 1) {
          e.preventDefault();
          setActiveProvIdx((i) => (i - 1 + providers.length) % providers.length);
        }
      }
    };
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => onKeyRef.current(e);
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    const onBlur = () => setAltHeld(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const singleMeta =
    providers.length === 1 && activeProv ? providerDisplayMeta(activeProv, config) : null;

  const hasAnyResultState =
    ai.hasAnyState || providers.some((p) => !isAiTranslateId(p) && Boolean(results[p]));
  const manualWaiting = ai.trigger === "manual" && !hasAnyResultState;

  const runAllManual = useCallback(() => {
    instantRef.current = true;
    manualRequestRef.current = { text, to };
    setManualRun((n) => n + 1);
    if (activeAiKeys.length > 0) ai.runAll(true);
  }, [text, to, activeAiKeys.length, ai]);

  return (
    <div className={`trp-viewport${altHeld ? " alt-held" : ""}`}>
      <div className="trp-measure" ref={measureRef}>
        <header className="trp-exp-head" data-tauri-drag-region>
          <div className="trp-exp-langs" data-tauri-drag-region>
            <span className="trp-src-chip">{detectedCode ? langName(detectedCode) : "自动检测"}</span>
            <span className="tr-lang-arrow">
              <ArrowRightIcon size={12} />
            </span>
            <label className="tr-lang-select-wrap" title="选择目标语言（Ctrl+Tab 正向，Ctrl+Shift+Tab 反向）">
              <select
                className="tr-lang-select"
                aria-label="目标语言"
                value={to}
                onChange={(e) => {
                  instantRef.current = true;
                  setTo(e.target.value);
                  setPickerOpen(false);
                }}
              >
                {LANGS.map(([code, name]) => (
                  <option key={code} value={code}>
                    {code === "auto" && text ? `自动（→ ${tgtLangLabel}）` : name}
                  </option>
                ))}
              </select>
              <span className="tr-lang-select-chev">
                <ChevronDownIcon size={11.5} />
              </span>
            </label>
          </div>

          <div className="trp-exp-tools" ref={pickerWrapRef}>
            <button
              type="button"
              className={`trp-source-btn compact${pickerOpen ? " active" : ""}`}
              title="启用或配置翻译引擎"
              onClick={() => setPickerOpen((v) => !v)}
            >
              {singleMeta && activeProv ? (
                <>
                  <ProviderIcon provider={activeProv} hint={singleMeta.iconHint} size={13} />
                  <span>{isAiTranslateId(activeProv) ? singleMeta.name : singleMeta.name.replace(/翻译$/, "").trim()}</span>
                </>
              ) : (
                <span>{providers.length > 0 ? `引擎 ${providers.length}/${allProviders.length}` : "配置引擎"}</span>
              )}
              {ai.trigger === "manual" && <span className="trp-manual-pill">手动</span>}
              <ChevronDownIcon size={11} />
            </button>

            {pickerOpen && (
              <div className="trp-picker-panel trp-picker-pop">
                <div className="trp-picker-head">
                  <span className="trp-picker-title">并行翻译引擎</span>
                  <span className="trp-picker-sub">
                    已启用 {providers.length}/{allProviders.length}
                  </span>
                  <button
                    type="button"
                    className="trp-picker-close"
                    title="关闭 (Esc)"
                    onClick={() => setPickerOpen(false)}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
                <div className="trp-prov-list">
                  {allProviders.map((p) => {
                    const m = providerDisplayMeta(p, config);
                    const ready = config ? providerReady(p, config) : p === "google" || p === "bing";
                    const isEnabled = ready && providers.includes(p);
                    return (
                      <button
                        key={p}
                        type="button"
                        className={`trp-prov-row${isEnabled ? " active" : ""}${!ready ? " unconfigured" : ""}`}
                        title={m.subtitle ? `${m.name} · ${m.subtitle}` : m.name}
                        onClick={() => toggleProvider(p)}
                      >
                        <ProviderIcon provider={p} hint={m.iconHint} size={15} />
                        <span className="trp-prov-name">{m.name}</span>
                        {m.subtitle && <span className="trp-prov-sub">{m.subtitle}</span>}
                        <span className={`trp-prov-badge${ready ? (isEnabled ? " ready" : " idle") : " setup"}`}>
                          {isEnabled ? "已启用" : ready ? "启用" : "去配置 →"}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="trp-picker-trigger" title="仅影响当前窗口的所有翻译引擎">
                  <span className="trp-picker-trigger-label">触发方式</span>
                  <div className="trp-seg" role="group" aria-label="翻译触发方式（当前窗口）">
                    <button
                      type="button"
                      className={ai.trigger === "auto" ? "active" : undefined}
                      onClick={() => ai.setTrigger("auto")}
                    >
                      自动
                    </button>
                    <button
                      type="button"
                      className={ai.trigger === "manual" ? "active" : undefined}
                      onClick={() => ai.setTrigger("manual")}
                    >
                      手动
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  className="trp-picker-foot"
                  onClick={() => {
                    setPickerOpen(false);
                    api.openSettings("translate").catch(() => {});
                  }}
                >
                  <SettingsIcon size={12.5} />
                  <span>管理翻译引擎与 API 密钥…</span>
                </button>
              </div>
            )}

            <button
              type="button"
              className={`cbp-icon-btn${winPinned ? " active" : ""}`}
              title={winPinned ? "取消钉住" : "钉住翻译窗口"}
              onClick={togglePin}
            >
              {winPinned ? <PinFilledIcon size={13.5} /> : <PinIcon size={13.5} />}
            </button>
            <button
              type="button"
              className="cbp-icon-btn"
              title="翻译引擎与密钥设置 (Ctrl+,)"
              onClick={() => api.openSettings("translate")}
            >
              <SettingsIcon size={13.5} />
            </button>
            {winPinned && (
              <button
                type="button"
                className="cbp-icon-btn"
                title="隐藏翻译窗口 (Esc)"
                aria-label="隐藏窗口"
                onClick={() => { ai.cancelAll(); void api.hide(); }}
              >
                <XIcon size={13.5} />
              </button>
            )}
          </div>
        </header>

        <div className={`trp-input-card${sourceExpanded ? " expanded" : " collapsed"}`}>
          <textarea
            ref={textareaRef}
            rows={1}
            spellCheck={false}
            value={rawText}
            placeholder="输入或粘贴待翻译词句（自动识别中英）…"
            onChange={(e) => {
              ++clipLoadRef.current;
              instantRef.current = false;
              setRawText(e.target.value);
            }}
          />
          <div className="trp-input-foot">
            {!text && recentClip ? (
              <button
                type="button"
                className="trp-clip-btn"
                onClick={() => {
                  const seq = ++clipLoadRef.current;
                  void api.clipText(recentClip.id).then((fullText) => {
                    if (seq !== clipLoadRef.current) return;
                    instantRef.current = true;
                    setRawText(fullText);
                  }).catch((e) => notify(errText(e)));
                }}
              >
                <ClipboardIcon size={12} />
                <span>
                  贴入剪贴板：{recentClip.content.trim().replace(/\s+/g, " ").slice(0, 32)}
                </span>
              </button>
            ) : (
              <span className="trp-char-count tabular">
                {text ? `${text.length} 字符` : "支持划词、粘贴与多行输入"}
              </span>
            )}
            {rawText && (
              <div className="trp-input-btns">
                {(sourceCollapsible || !sourceExpanded) && (
                  <button
                    type="button"
                    className="trp-clear-txt"
                    title={sourceExpanded ? "收起原文为 2 行" : "展开完整原文"}
                    onClick={() => setSourceExpanded((v) => !v)}
                  >
                    {sourceExpanded ? "收起" : "展开"}
                  </button>
                )}
                {text && (
                  <button
                    type="button"
                    className="trp-clear-txt"
                    title="复制原文 (Ctrl+Shift+C)"
                    onClick={() => copy(text, "原文已复制")}
                  >
                    <CopyIcon size={11.5} />
                    复制
                  </button>
                )}
                <button
                  type="button"
                  className="trp-clear-txt"
                  onClick={() => {
                    setRawText("");
                    setSourceExpanded(true);
                    textareaRef.current?.focus();
                  }}
                >
                  <XIcon size={11.5} />
                  清空
                </button>
              </div>
            )}
          </div>
        </div>

        {providers.length === 0 ? (
          <div className="trp-card trp-empty-inline" role="status">
            <span>暂无可用翻译引擎，请先配置</span>
            <button type="button" className="tr-retry-btn" onClick={() => api.openSettings("translate")}>
              打开翻译设置
            </button>
          </div>
        ) : text && manualWaiting ? (
          <div className="trp-card trp-manual-card">
            <span className="trp-manual-hint">
              手动触发模式 · {providers.length === 1 ? (singleMeta?.name ?? "引擎") : `${providers.length} 个引擎`}已就绪
            </span>
            <button type="button" className="trp-manual-run-btn" onClick={runAllManual}>
              翻译全部
            </button>
          </div>
        ) : (
          text && (
            <div className={`trp-card trp-list-card${providers.length === 1 ? " single" : ""}`}>
              {providers.map((p, idx) => {
                const isAi = isAiTranslateId(p);
                const m = providerDisplayMeta(p, config);
                const aiCtrl = isAi ? ai.get(p) : undefined;
                const resolvedAi = isAi ? resolveAiEngine(p, config) : null;
                const st = isAi ? (aiCtrl ? { loading: aiCtrl.loading, error: aiCtrl.error } : undefined) : results[p];
                const r = isAi
                  ? (aiCtrl?.text ? { text: aiCtrl.text, dict: [], phonetic: null, detected: null } : undefined)
                  : results[p]?.result;
                const aiIdleManual = isAi && ai.trigger === "manual" && aiCtrl && !aiCtrl.loading && !aiCtrl.text && !aiCtrl.error;
                const isActive = providers.length > 1 && idx === safeIdx;
                const showAllDict = !!dictOpen[p];
                const dictSlice = r ? (showAllDict ? r.dict : r.dict.slice(0, 3)) : [];
                return (
                  <div
                    key={p}
                    className={`trp-row${isActive ? " active" : ""}`}
                    onClick={() => providers.length > 1 && setActiveProvIdx(idx)}
                  >
                    <div className="trp-row-head">
                      <div className="trp-row-title">
                        <ProviderIcon provider={p} hint={m.iconHint} size={14} />
                        <span className="trp-row-name">{isAi ? m.name : m.name.replace(/翻译$/, "").trim()}</span>
                        {isAi && resolvedAi?.effectiveModel && (
                          <span
                            className="trp-model-tag"
                            title={[resolvedAi.provider?.name, resolvedAi.effectiveModel].filter(Boolean).join(" · ")}
                          >
                            {resolvedAi.effectiveModel}
                          </span>
                        )}
                        {r?.phonetic && <span className="trp-phonetic-inline">/{r.phonetic}/</span>}
                      </div>
                      <div className="trp-card-tools" onClick={(e) => e.stopPropagation()}>
                        {isAi && aiCtrl && <AiTranslationHeaderControls ai={aiCtrl} />}
                        {idx < 9 && providers.length > 1 && (
                          <kbd className="trp-alt-kbd row-kbd">Alt+{idx + 1}</kbd>
                        )}
                        {providers.length > 1 && (
                          <>
                            <button
                              type="button"
                              className="trp-mini-act trp-row-act"
                              disabled={!r?.text}
                              title={`复制此译文${idx < 9 ? ` (Alt+${idx + 1})` : ""}`}
                              onClick={() => copy(r?.text)}
                            >
                              <CopyIcon size={12.5} />
                            </button>
                            <button
                              type="button"
                              className="trp-mini-act trp-row-act"
                              disabled={!r?.text}
                              title="替换回原应用"
                              onClick={() => paste(r?.text)}
                            >
                              <ExternalOpenIcon size={12.5} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="trp-row-body">
                      {((!st && ai.trigger === "manual" && !isAi) || aiIdleManual) && (
                        <button
                          type="button"
                          className="tr-retry-btn"
                          onClick={() => (isAi ? aiCtrl?.run(true) : runProvider(p, text, to))}
                        >
                          开始翻译
                        </button>
                      )}
                      {((!st && ai.trigger !== "manual") || (st?.loading && !r?.text)) && (
                        <div className="tr-skeleton compact">
                          <div className="skel-line w60" />
                        </div>
                      )}
                      {st?.error && (
                        <div className="tr-err-row" onClick={(e) => e.stopPropagation()}>
                          <span className="tr-error">{st.error}</span>
                          <button
                            type="button"
                            className="tr-retry-btn"
                            onClick={() => (isAi ? aiCtrl?.run(true) : runProvider(p, text, to))}
                          >
                            <RefreshIcon size={12} /> 重试
                          </button>
                        </div>
                      )}
                      {r && (() => {
                        const trimmed = r.text.trim();
                        const isShort =
                          trimmed.length <= 18 &&
                          !trimmed.includes("\n") &&
                          !/[。！？.!?]/.test(trimmed.slice(0, -1));
                        return (
                          <>
                            <div className={`trp-result-text${isShort ? " short" : ""}`}>{trimmed}</div>
                            {dictSlice.length > 0 && (
                              <div className="trp-dict">
                                {dictSlice.map((d, di) => {
                                  const [pos, meaning] = splitDictLine(d);
                                  return (
                                    <div key={`${di}-${d}`} className="trp-dict-row">
                                      {pos && <span className="trp-pos">{pos}</span>}
                                      <span>{meaning}</span>
                                    </div>
                                  );
                                })}
                                {r.dict.length > 3 && (
                                  <button
                                    type="button"
                                    className="trp-dict-more"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setDictOpen((prev) => ({ ...prev, [p]: !prev[p] }));
                                    }}
                                  >
                                    {showAllDict ? "收起释义" : `展开全部 ${r.dict.length} 项释义`}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        );
                      })()}
                      {isAi && aiCtrl && <AiTranslationFooterMeta ai={aiCtrl} />}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}

        <div className="trp-footer">
          <div className="trp-footer-left">
            {text ? (
              <button
                type="button"
                className="trp-foot-btn"
                title="使用默认搜索引擎搜索原文"
                onClick={searchWeb}
              >
                <GlobeIcon size={13} />
                <span>搜索</span>
              </button>
            ) : (
              <span className="trp-foot-hint">Ctrl+Tab 切换语言 · Esc 关闭</span>
            )}
          </div>

          <div className="trp-footer-right">
            <button
              type="button"
              className="trp-foot-btn"
              disabled={!fallbackResult}
              title="直接替换回原应用 (Ctrl+Enter)"
              onClick={() => paste(fallbackResult)}
            >
              <ExternalOpenIcon size={13} />
              <span>替换原文</span>
            </button>
            <button
              type="button"
              className="trp-foot-btn primary"
              disabled={!fallbackResult}
              title="复制译文（焦点不在控件时按 Enter）"
              onClick={() => copy(fallbackResult)}
            >
              <CopyIcon size={13} />
              <span>{fallbackProvider && fallbackProvider !== activeProv ? `复制 ${providerDisplayMeta(fallbackProvider, config).name} 译文` : "复制译文"}</span>
              <kbd>Enter</kbd>
            </button>
          </div>
        </div>

        {toast && <div className="trp-toast">{toast}</div>}
      </div>
    </div>
  );
}
