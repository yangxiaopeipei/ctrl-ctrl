import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cacheClipImage, imageCache, thumbCache, clipboardEmptyMessage, clipboardTranslationText, clipThumbShouldContain, keepClipboardFocus, useClipboardHistory, useClipboardSelection, useClipPreview, useHistoryRows } from "./clipboardHistory";
import type { KeyboardEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, detectColor, errText, timeAgo } from "./api";
import type { Clip, Config } from "./api";
import FileImagePreview from "./FileImagePreview";
import ClipImageActions, { clipImageShortcut } from "./screenshot/ClipImageActions";
import {
  AppIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  CodeBracketsIcon,
  CopyIcon,
  EyeIcon,
  FileIcon,
  HighlightText,
  ImageIcon,
  KeyboardIcon,
  LinkIcon,
  PinFilledIcon,
  PinIcon,
  SearchIcon,
  SettingsIcon,
  TranslateIcon,
  TrashIcon,
  TypeTIcon,
  useFonts,
  useHoverSelect,
  useScrollIntoView,
  useTheme,
  XIcon,
} from "./ui";

const IMG_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|svg)$/i;

function ClipImage({
  id,
  className,
  thumb = false,
}: {
  id: number;
  className?: string;
  thumb?: boolean;
}) {
  const cache = thumb ? thumbCache : imageCache;
  const [src, setSrc] = useState<string | null>(() => cache.get(id) ?? null);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(!thumb);
  const holderRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!thumb || visible) return;
    const el = holderRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "140px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [thumb, visible]);

  useEffect(() => {
    const cached = cache.get(id);
    if (cached) {
      setSrc(cached);
      setFailed(false);
      return;
    }
    if (!visible) return;
    let alive = true;
    setSrc(null);
    setFailed(false);
    const req = thumb ? api.clipThumb(id) : api.clipImage(id);
    req
      .then((url) => {
        if (!alive) return;
        cacheClipImage(cache, id, url);
        setSrc(url);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [id, thumb, visible, cache]);

  if (src) return <img className={className} src={src} alt="" draggable={false} />;
  return (
    <span ref={holderRef} className="clip-img-state">
      {failed ? "图片已丢失" : "加载中…"}
    </span>
  );
}

type ClipClass = "image" | "files" | "color" | "url" | "code" | "text";
type Filter = "all" | "text" | "image" | "files" | "pinned" | "code" | "url" | "color";

const CORE_FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "image", label: "图片" },
  { id: "files", label: "文件" },
  { id: "pinned", label: "已固定" },
];

const SMART_FILTERS: { id: Filter; label: string; dot: string }[] = [
  { id: "code", label: "代码", dot: "#4f7cff" },
  { id: "url", label: "链接", dot: "#10b981" },
  { id: "color", label: "颜色", dot: "#ec4899" },
];

const PINNED_FOLD_LIMIT = 3;

const URL_SINGLE_RE = /^https?:\/\/[^\s]+$/i;
const CLI_CMD_RE =
  /^(git|npm|pnpm|yarn|npx|bun|cargo|rustc|dotnet|docker|docker-compose|kubectl|helm|ssh|scp|curl|wget|python|python3|pip|uv|node|deno|go|make|cmake|pwsh|powershell|cmd|cd|ls|dir|cat|rg|grep|find|chmod|chown|sudo|winget|choco|scoop|brew|apt|pacman|code|tauri)\b/i;
const PATH_RE = /^([a-zA-Z]:\\|\\\\|\/(usr|etc|var|home|opt|Users|tmp|bin)\/)/;
const CODE_HINT_RE =
  /(^|\s)(const|let|var|function|import|export|interface|type|class|fn|pub|struct|enum|impl|def|async|await|return|SELECT|INSERT|UPDATE|DELETE|CREATE TABLE)\b|=>|::|<\/[a-zA-Z]+>|\$\{/;

function classifyClip(c: Clip): { cls: ClipClass; color: string | null } {
  if (c.kind === "image") return { cls: "image", color: null };
  if (c.kind === "files") return { cls: "files", color: null };
  const color = detectColor(c.content);
  if (color) return { cls: "color", color };
  const s = c.content.trim();
  if (URL_SINGLE_RE.test(s)) return { cls: "url", color: null };
  if (
    CLI_CMD_RE.test(s) ||
    PATH_RE.test(s) ||
    ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) ||
    CODE_HINT_RE.test(s.slice(0, 260))
  ) {
    return { cls: "code", color: null };
  }
  return { cls: "text", color: null };
}

interface SourceMeta {
  label: string;
  glyph: string;
  bg: string;
  fg: string;
}

const SOURCE_MAP: Record<string, SourceMeta> = {
  windowsterminal: { label: "终端", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  wt: { label: "终端", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  pwsh: { label: "PowerShell", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  powershell: { label: "PowerShell", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  cmd: { label: "CMD", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  alacritty: { label: "终端", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  wezterm: { label: "WezTerm", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  mintty: { label: "Git Bash", glyph: ">_", bg: "#22262e", fg: "#f3f4f6" },
  msedge: { label: "Edge", glyph: "E", bg: "#0ea5e9", fg: "#ffffff" },
  chrome: { label: "Chrome", glyph: "C", bg: "#3b82f6", fg: "#ffffff" },
  brave: { label: "Brave", glyph: "B", bg: "#f97316", fg: "#ffffff" },
  firefox: { label: "Firefox", glyph: "F", bg: "#f97316", fg: "#ffffff" },
  arc: { label: "Arc", glyph: "A", bg: "#6366f1", fg: "#ffffff" },
  wechat: { label: "微信", glyph: "微", bg: "#16a34a", fg: "#ffffff" },
  weixin: { label: "微信", glyph: "微", bg: "#16a34a", fg: "#ffffff" },
  qq: { label: "QQ", glyph: "Q", bg: "#0284c7", fg: "#ffffff" },
  tim: { label: "TIM", glyph: "T", bg: "#0284c7", fg: "#ffffff" },
  feishu: { label: "飞书", glyph: "飞", bg: "#0ea5e9", fg: "#ffffff" },
  lark: { label: "飞书", glyph: "飞", bg: "#0ea5e9", fg: "#ffffff" },
  dingtalk: { label: "钉钉", glyph: "钉", bg: "#2563eb", fg: "#ffffff" },
  code: { label: "VS Code", glyph: "</>", bg: "#2563eb", fg: "#ffffff" },
  cursor: { label: "Cursor", glyph: "Cu", bg: "#22262e", fg: "#f4f4f5" },
  windsurf: { label: "Windsurf", glyph: "W", bg: "#0d9488", fg: "#ffffff" },
  idea64: { label: "IDEA", glyph: "IJ", bg: "#22262e", fg: "#f4f4f5" },
  devenv: { label: "Visual Studio", glyph: "VS", bg: "#7c3aed", fg: "#ffffff" },
  explorer: { label: "资源管理器", glyph: "夹", bg: "#d97706", fg: "#ffffff" },
  notepad: { label: "记事本", glyph: "记", bg: "#475569", fg: "#ffffff" },
  notion: { label: "Notion", glyph: "N", bg: "#22262e", fg: "#ffffff" },
  obsidian: { label: "Obsidian", glyph: "O", bg: "#7c3aed", fg: "#ffffff" },
  wps: { label: "WPS", glyph: "W", bg: "#2563eb", fg: "#ffffff" },
  winword: { label: "Word", glyph: "W", bg: "#2563eb", fg: "#ffffff" },
  excel: { label: "Excel", glyph: "X", bg: "#16a34a", fg: "#ffffff" },
};

function sourceMeta(source: string | null): SourceMeta | null {
  if (!source) return null;
  const key = source.trim().toLowerCase().replace(/\.exe$/i, "");
  if (!key) return null;
  const known = SOURCE_MAP[key];
  if (known) return known;
  const clean = source.trim().replace(/\.exe$/i, "");
  return {
    label: clean,
    glyph: clean.slice(0, 1).toUpperCase(),
    bg: "#64748b",
    fg: "#ffffff",
  };
}

const CLASS_TAG: Record<ClipClass, { label: string; dot: string } | null> = {
  code: { label: "代码", dot: "#4f7cff" },
  url: { label: "链接", dot: "#10b981" },
  color: { label: "颜色", dot: "#ec4899" },
  files: { label: "文件", dot: "#f59e0b" },
  image: { label: "图片", dot: "#8b5cf6" },
  text: null,
};

function summary(c: Clip): string {
  if (c.kind === "image") return `图片 ${c.width ?? "?"} × ${c.height ?? "?"}`;
  if (c.kind === "files") {
    const list = c.content.split("\n").filter(Boolean);
    const name = list[0]?.split("\\").pop() ?? "";
    return list.length > 1 ? `${name} 等 ${list.length} 个文件` : name;
  }
  return c.content.trim().replace(/\r\n/g, "\n").replace(/\n+/g, " ").replace(/[ \t]+/g, " ").slice(0, 220);
}

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ms >= start) return "今天";
  if (ms >= start - 86400000) return "昨天";
  if (ms >= start - 6 * 86400000) return "本周";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

interface EnrichedClip {
  clip: Clip;
  cls: ClipClass;
  color: string | null;
  src: SourceMeta | null;
}

function TypeBadge({ cls, color }: { cls: ClipClass; color: string | null }) {
  if (color) {
    return (
      <span className="cb-type-badge">
        <span className="color-dot" style={{ background: color }} />
      </span>
    );
  }
  return (
    <span className={`cb-type-badge kind-${cls}`}>
      {cls === "code" ? (
        <CodeBracketsIcon size={14} />
      ) : cls === "url" ? (
        <LinkIcon size={13.5} />
      ) : cls === "image" ? (
        <ImageIcon size={14} />
      ) : cls === "files" ? (
        <FileIcon size={14} />
      ) : (
        <TypeTIcon size={14} />
      )}
    </span>
  );
}

export default function ClipboardPopup() {
  const [config, setConfig] = useState<Config | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const [winPinned, setWinPinned] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const [previewId, setPreviewId] = useState<number | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [showSeq, setShowSeq] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef(0);
  const previewIdRef = useRef<number | null>(null);
  const helpOpenRef = useRef(false);
  const queryRef = useRef("");
  previewIdRef.current = previewId;
  helpOpenRef.current = helpOpen;
  queryRef.current = query;

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 1800);
  }, []);

  const focusInput = useCallback(
    (select = false) =>
      setTimeout(() => {
        inputRef.current?.focus();
        if (select) inputRef.current?.select();
      }, 20),
    [],
  );

  const reloadConfig = useCallback(() => {
    api.getConfig().then(setConfig).catch(console.error);
  }, []);

  const [visible, setVisible] = useState(false);
  const { clips: rawClips, status } = useClipboardHistory(query, showSeq, notify, visible);

  useEffect(() => {
    reloadConfig();
    let checkInitialVisibility = true;
    const unShow = listen<{ query: string | null }>("clipboard-show", (e) => {
      checkInitialVisibility = false;
      setVisible(true);
      setQuery(e.payload.query ?? "");
      setPreviewId(null);
      setHelpOpen(false);
      setShowSeq((s) => s + 1);
      focusInput(true);
    });
    const unHide = listen("clipboard-hide", () => {
      checkInitialVisibility = false;
      setVisible(false);
      setPreviewId(null);
    });
    // The first hotkey can arrive before the event listeners are installed.
    void Promise.all([unShow, unHide]).then(() => getCurrentWindow().isVisible()).then(shown => {
      if (checkInitialVisibility) setVisible(shown);
    }).catch(console.error);
    const unCfg = listen("config-changed", reloadConfig);
    const unFocus = getCurrentWindow().onFocusChanged(({ payload }) => {
      if (payload) {
        if (previewIdRef.current === null && !helpOpenRef.current) inputRef.current?.focus();
      } else {
        setAltHeld(false);
      }
    });
    const onWinKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Alt") {
        setAltHeld(true);
        return;
      }
      if (
        e.key === "Escape" &&
        !e.repeat &&
        !e.defaultPrevented &&
        !e.isComposing &&
        document.activeElement !== inputRef.current &&
        previewIdRef.current === null &&
        !helpOpenRef.current
      ) {
        e.preventDefault();
        if (queryRef.current) {
          setQuery("");
          focusInput();
        } else {
          api.hide();
        }
      }
    };
    const onWinKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    window.addEventListener("keydown", onWinKeyDown);
    window.addEventListener("keyup", onWinKeyUp);
    return () => {
      clearTimeout(toastTimer.current);
      checkInitialVisibility = false;
      unHide.then((f) => f());
      unShow.then((f) => f());
      unCfg.then((f) => f());
      unFocus.then((f) => f());
      window.removeEventListener("keydown", onWinKeyDown);
      window.removeEventListener("keyup", onWinKeyUp);
    };
  }, [reloadConfig, focusInput]);

  const enriched = useMemo<EnrichedClip[]>(
    () =>
      rawClips.map((clip) => {
        const { cls, color } = classifyClip(clip);
        return { clip, cls, color, src: sourceMeta(clip.source) };
      }),
    [rawClips],
  );

  const counts = useMemo(() => {
    const c: Record<Filter, number> = {
      all: enriched.length,
      text: 0,
      image: 0,
      files: 0,
      pinned: 0,
      code: 0,
      url: 0,
      color: 0,
    };
    for (const e of enriched) {
      if (e.clip.kind === "text") c.text++;
      else if (e.clip.kind === "image") c.image++;
      else if (e.clip.kind === "files") c.files++;
      if (e.clip.pinned) c.pinned++;
      if (e.cls === "code") c.code++;
      else if (e.cls === "url") c.url++;
      else if (e.cls === "color") c.color++;
    }
    return c;
  }, [enriched]);

  const activeSmartFilters = useMemo(
    () => SMART_FILTERS.filter((f) => counts[f.id] > 0 || filter === f.id),
    [counts, filter],
  );

  const allTabOrder = useMemo<Filter[]>(
    () => [...CORE_FILTERS.map((f) => f.id), ...activeSmartFilters.map((f) => f.id)],
    [activeSmartFilters],
  );

  const filtered = useMemo(() => {
    if (filter === "all") return enriched;
    if (filter === "pinned") return enriched.filter((e) => e.clip.pinned);
    if (filter === "code" || filter === "url" || filter === "color") {
      return enriched.filter((e) => e.cls === filter);
    }
    return enriched.filter((e) => e.clip.kind === filter);
  }, [enriched, filter]);

  const usePinnedGroup = filter === "all" && !query.trim();

  const { pinnedAll, pinnedShown, hiddenPinnedCount, unpinned } = useMemo(() => {
    if (!usePinnedGroup) {
      return { pinnedAll: [], pinnedShown: [], hiddenPinnedCount: 0, unpinned: filtered };
    }
    const pins = filtered.filter((e) => e.clip.pinned);
    const rest = filtered.filter((e) => !e.clip.pinned);
    const shown = pinnedExpanded ? pins : pins.slice(0, PINNED_FOLD_LIMIT);
    return {
      pinnedAll: pins,
      pinnedShown: shown,
      hiddenPinnedCount: Math.max(0, pins.length - shown.length),
      unpinned: rest,
    };
  }, [filtered, usePinnedGroup, pinnedExpanded]);

  const visibleItems = useMemo(() => [...pinnedShown, ...unpinned], [pinnedShown, unpinned]);

  const { sel, setSel } = useClipboardSelection(visibleItems, query, filter, showSeq);
  const rows = useHistoryRows(sel, visibleItems.length, query, filter, showSeq);
  const onHover = useHoverSelect(setSel);
  useScrollIntoView(listRef, sel);

  const curItem = visibleItems[sel];
  const cur = curItem?.clip;
  const previewItem = useMemo(
    () => (previewId == null ? null : enriched.find((e) => e.clip.id === previewId) ?? null),
    [previewId, enriched],
  );

  const preview = useClipPreview(previewItem?.clip);

  // Clear stale previewId if the item was deleted or filtered out so Space/Esc stay responsive.
  useEffect(() => {
    if (previewId !== null && !previewItem) {
      setPreviewId(null);
      focusInput();
    }
  }, [previewId, previewItem, focusInput]);

  const fail = useCallback((e: unknown) => notify(errText(e)), [notify]);
  const paste = useCallback((c?: Clip) => c && api.clipPaste(c.id).catch(fail), [fail]);
  const copy = useCallback(
    (c?: Clip) => c && api.clipCopy(c.id).then(() => notify("已复制到剪贴板"), fail),
    [notify, fail],
  );
  const remove = useCallback(
    (c?: Clip) =>
      c &&
      api.clipDelete(c.id).then(() => {
        thumbCache.delete(c.id);
        imageCache.delete(c.id);
        notify("已删除剪贴板记录");
      }, fail),
    [notify, fail],
  );
  const pinItem = useCallback(
    (c?: Clip) =>
      c &&
      api.clipPin(c.id, !c.pinned).then(() => {
        notify(c.pinned ? "已取消固定" : "已固定，不会被自动清理");
      }, fail),
    [notify, fail],
  );
  const translateClip = useCallback((c?: Clip) => {
    if (!c || c.kind !== "text") return;
    clipboardTranslationText(c).then((text) => api.openTranslate(text, false)).catch(fail);
  }, [fail]);

  const toggleWinPin = () => {
    const p = !winPinned;
    setWinPinned(p);
    api.setPinned(p);
    notify(p ? "已钉住，粘贴后保持打开" : "已取消钉住");
    focusInput();
  };

  const overlayOpen = helpOpen || previewItem !== null;
  useLayoutEffect(() => {
    if (overlayOpen) overlayRef.current?.focus();
  }, [overlayOpen]);

  const closeOverlay = () => {
    setPreviewId(null);
    setHelpOpen(false);
    focusInput();
  };

  const onOverlayKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.defaultPrevented) return;
    if (e.key === "Tab") {
      const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (e.shiftKey && (e.target === first || e.target === e.currentTarget)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && e.target === last) {
        e.preventDefault();
        first?.focus();
      }
      return;
    }

    const onButton = e.target instanceof Element && e.target.closest("button") !== null;
    if (e.key === "Escape" || (previewItem && !onButton && e.key === " ")) {
      e.preventDefault();
      if (!e.repeat) closeOverlay();
      return;
    }
    if (!previewItem) return;

    const { clip } = previewItem;
    const imageMode = clip.kind === "image" ? clipImageShortcut(e) : undefined;
    const key = e.key.toLowerCase();
    if (imageMode) {
      e.preventDefault();
      if (!e.repeat) api.pinFromClip(clip.id, imageMode).catch(fail);
    } else if (e.key === "Enter" && (e.shiftKey || !onButton)) {
      e.preventDefault();
      if (!e.repeat) {
        if (e.shiftKey) copy(clip);
        else paste(clip);
      }
    } else if (e.ctrlKey && key === "c" && !window.getSelection()?.toString()) {
      e.preventDefault();
      copy(clip);
    } else if (e.ctrlKey && !e.shiftKey && key === "p") {
      e.preventDefault();
      if (!e.repeat) pinItem(clip);
    } else if (e.ctrlKey && (key === "d" || e.key === "Delete")) {
      e.preventDefault();
      if (!e.repeat) remove(clip);
    } else if (e.ctrlKey && key === "t" && clip.kind === "text") {
      e.preventDefault();
      if (!e.repeat) translateClip(clip);
    }
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === "Escape") {
      e.preventDefault();
      if (e.repeat) return;
      if (query) {
        setQuery("");
        return;
      }
      api.hide();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel(sel + 1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel(sel - 1);
      return;
    }
    if (e.key === "PageDown") {
      e.preventDefault();
      setSel(sel + 6);
      return;
    }
    if (e.key === "PageUp") {
      e.preventDefault();
      setSel(sel - 6);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const idx = allTabOrder.indexOf(filter);
      const next = (idx + (e.shiftKey ? allTabOrder.length - 1 : 1)) % allTabOrder.length;
      setFilter(allTabOrder[next]);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) {
        if (e.shiftKey) copy(cur);
        else paste(cur);
      }
      return;
    }
    if (
      (e.key === " " && query === "") ||
      (e.ctrlKey && e.key === " ") ||
      (e.key === "ArrowRight" &&
        e.currentTarget.selectionStart === query.length &&
        e.currentTarget.selectionEnd === query.length)
    ) {
      if (cur) {
        e.preventDefault();
        if (!e.repeat) setPreviewId(cur.id);
      }
      return;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      if (!e.repeat) paste(visibleItems[Number(e.key) - 1]?.clip);
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "c") {
      const inp = e.currentTarget;
      if (inp.selectionStart !== inp.selectionEnd) return;
      e.preventDefault();
      copy(cur);
      return;
    }
    if (e.ctrlKey && (e.key.toLowerCase() === "d" || e.key === "Delete")) {
      e.preventDefault();
      if (!e.repeat) remove(cur);
      return;
    }
    const imageMode = cur?.kind === "image" ? clipImageShortcut(e) : undefined;
    if (imageMode && cur) {
      e.preventDefault();
      api.pinFromClip(cur.id, imageMode).catch(fail);
      return;
    }
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      if (!e.repeat) pinItem(cur);
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "t" && cur?.kind === "text") {
      e.preventDefault();
      translateClip(cur);
      return;
    }
    if (e.ctrlKey && e.key === ",") {
      e.preventDefault();
      api.openSettings();
    }
  };

  const renderRow = (item: EnrichedClip, idx: number) => {
    const { clip: c, cls, color, src } = item;
    const isSel = idx === sel;
    const tag = CLASS_TAG[cls];
    return (
      <div
        key={c.id}
        data-idx={idx}
        className={`cbp-item${isSel ? " selected" : ""}`}
        onMouseMove={(e) => idx !== sel && onHover(idx, e)}
        onClick={() => paste(c)}
      >
        <TypeBadge cls={cls} color={color} />

        <div className="cbp-item-body">
          {c.kind === "image" ? (
            <div className="cbp-inline-img">
              <ClipImage
                id={c.id}
                className={`cb-inline-img-el${clipThumbShouldContain(c.width, c.height, 312, 96) ? " fit-contain" : ""}`}
                thumb
              />
            </div>
          ) : color ? (
            <div className="cb-inline-color">
              <span className="cb-inline-swatch" style={{ background: color }} />
              <span className="cb-item-text mono">{color}</span>
            </div>
          ) : (
            <div className={`cb-item-text${cls === "code" || cls === "url" ? " mono" : ""}`}>
              <HighlightText text={summary(c)} query={query} />
            </div>
          )}

          <div className="cb-item-meta">
            <div className="cb-meta-left">
              {c.pinned && (
                <span className="cb-meta-pin" title="已固定">
                  <PinFilledIcon size={11} />
                </span>
              )}
              {src && (
                <span className="cb-src-chip">
                  <span className="cb-src-icon" style={{ background: src.bg, color: src.fg }}>
                    {src.glyph}
                  </span>
                  <span className="cb-src-name">{src.label}</span>
                </span>
              )}
              {src && <span className="cb-meta-dot">·</span>}
              <span className="cb-meta-time">{timeAgo(c.created_at)}</span>
              {c.kind === "image" && c.width && c.height && (
                <>
                  <span className="cb-meta-dot">·</span>
                  <span className="cb-meta-dim tabular">
                    {c.width}×{c.height}
                  </span>
                </>
              )}
              {tag && cls !== "image" && (
                <span className="cb-tag-pill">
                  <span className="cb-tag-dot" style={{ background: tag.dot }} />
                  {tag.label}
                </span>
              )}
            </div>

            <div className="cbp-row-actions">
              {idx < 9 && <kbd className="cb-alt-kbd row-kbd">Alt+{idx + 1}</kbd>}
              <button
                type="button"
                className="cb-act-btn"
                title="预览完整内容 (Space)"
                onClick={(e) => {
                  e.stopPropagation();
                  setPreviewId(c.id);
                }}
              >
                <EyeIcon size={12.5} />
              </button>
              <button
                type="button"
                className="cb-act-btn"
                title="粘贴回原应用 (Enter)"
                onClick={(e) => {
                  e.stopPropagation();
                  paste(c);
                }}
              >
                <ArrowRightIcon size={12.5} />
              </button>
              <button
                type="button"
                className={`cb-act-btn${c.pinned ? " pinned" : ""}`}
                title={c.pinned ? "取消固定 (Ctrl+P)" : "固定 (Ctrl+P)"}
                onClick={(e) => {
                  e.stopPropagation();
                  pinItem(c);
                }}
              >
                {c.pinned ? <PinFilledIcon size={12} /> : <PinIcon size={12} />}
              </button>
              <button
                type="button"
                className="cb-act-btn danger"
                title="删除 (Ctrl+D)"
                onClick={(e) => {
                  e.stopPropagation();
                  remove(c);
                }}
              >
                <XIcon size={12} />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  let lastDay = "";

  return (
    <div className={`cbp-shell${altHeld ? " alt-held" : ""}`} onMouseDown={keepClipboardFocus}>
      <header className="cbp-head" data-tauri-drag-region inert={overlayOpen}>
        <div className="cbp-search-box">
          <span className="cbp-search-ic">
            <SearchIcon size={14.5} />
          </span>
          <input
            ref={inputRef}
            autoFocus
            spellCheck={false}
            value={query}
            aria-label="搜索剪贴板"
            placeholder="搜索剪贴板"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
          />
          {query && (
            <button
              type="button"
              className="cbp-clear-btn"
              title="清空 (Esc)"
              onClick={() => {
                setQuery("");
                focusInput();
              }}
            >
              <XIcon size={12} />
            </button>
          )}
        </div>

        <div className="cbp-head-tools">
          <button
            type="button"
            className="cbp-icon-btn"
            title="在主启动器大窗打开（双栏预览 / 网格视图）"
            onClick={() => api.openLauncher("clipboard", query.trim() ? query : null).catch(fail)}
          >
            <AppIcon size={14} />
          </button>
          <button
            type="button"
            className={`cbp-icon-btn${winPinned ? " active" : ""}`}
            title={winPinned ? "取消钉住窗口" : "钉住窗口（失焦与粘贴后不收起）"}
            onClick={toggleWinPin}
          >
            {winPinned ? <PinFilledIcon size={14.5} /> : <PinIcon size={14.5} />}
          </button>
          <button
            type="button"
            className={`cbp-icon-btn${helpOpen ? " active" : ""}`}
            title="快捷键与设置"
            onClick={() => setHelpOpen((v) => !v)}
          >
            <KeyboardIcon size={14.5} />
          </button>
          {winPinned && (
            <button
              type="button"
              className="cbp-icon-btn"
              title="隐藏剪贴板窗口 (Esc)"
              aria-label="隐藏窗口"
              onClick={() => api.hide()}
            >
              <XIcon size={13.5} />
            </button>
          )}
        </div>
      </header>

      <div className="cbp-tabs" inert={overlayOpen}>
        {CORE_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`cbp-tab${filter === f.id ? " active" : ""}`}
            aria-pressed={filter === f.id}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
        {activeSmartFilters.length > 0 && <span className="cb-tab-sep" />}
        {activeSmartFilters.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`cbp-tab smart${filter === f.id ? " active" : ""}`}
            aria-pressed={filter === f.id}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setFilter(filter === f.id ? "all" : f.id)}
          >
            <span className="cb-smart-dot" style={{ background: f.dot }} />
            <span>{f.label}</span>
          </button>
        ))}
      </div>

      <div className="cbp-list" ref={listRef} onScroll={rows.onScroll} inert={overlayOpen}>
        {visibleItems.length === 0 && (
          <div className="empty-list" role="status">{clipboardEmptyMessage(status, query.trim(), filter !== "all")}</div>
        )}

        {usePinnedGroup && pinnedAll.length > 0 && (
          <div className="cb-section">
            <div className="cb-sec-title">已固定</div>
            {pinnedShown.slice(0, rows.count).map((item, i) => renderRow(item, i))}
            {pinnedAll.length > PINNED_FOLD_LIMIT && (
              <button
                type="button"
                className="cb-fold-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setPinnedExpanded((v) => !v)}
              >
                <span className={`cb-fold-chev${pinnedExpanded ? " open" : ""}`}>
                  <ChevronDownIcon size={13} />
                </span>
                <span>{pinnedExpanded ? "收起固定项" : `还有 ${hiddenPinnedCount} 条`}</span>
              </button>
            )}
          </div>
        )}

        {unpinned.slice(0, Math.max(0, rows.count - pinnedShown.length)).map((item, rawIdx) => {
          const idx = pinnedShown.length + rawIdx;
          const label = dayLabel(item.clip.created_at);
          const header = label !== lastDay ? label : null;
          lastDay = label;
          return (
            <div key={item.clip.id}>
              {header && <div className="cb-sec-title">{header}</div>}
              {renderRow(item, idx)}
            </div>
          );
        })}
      </div>

      <footer className="cbp-foot" inert={overlayOpen}>
        <span className="cbp-foot-hint">
          <kbd>↵</kbd> 粘贴
        </span>
        <span className="cbp-foot-hint">
          <kbd>Ctrl+Space</kbd> 预览
        </span>
        <span className="cbp-foot-hint">
          <kbd>Ctrl+C</kbd> 复制
        </span>
        <span className="cbp-foot-hint">
          <kbd>Ctrl+P</kbd> 固定
        </span>
      </footer>

      {helpOpen && (
        <div className="cbp-popover-backdrop" onClick={closeOverlay}>
          <div
            className="cbp-help-card"
            ref={overlayRef}
            role="dialog"
            aria-modal="true"
            aria-label="快捷键指引"
            tabIndex={-1}
            onKeyDown={onOverlayKeyDown}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cbp-help-head">
              <span>快捷键指引</span>
              <div className="cbp-head-tools">
                <button
                  type="button"
                  className="cbp-help-set"
                  onClick={() => {
                    closeOverlay();
                    api.openSettings().catch(fail);
                  }}
                >
                  <SettingsIcon size={12.5} />
                  <span>偏好设置</span>
                </button>
                <button type="button" className="cbp-help-set" aria-label="关闭快捷键指引" onClick={closeOverlay}>
                  <XIcon size={12} />
                </button>
              </div>
            </div>
            <div className="cbp-help-rows">
              <div>
                <span>直接粘贴</span>
                <span>
                  <kbd>单击</kbd> / <kbd>↵</kbd>
                </span>
              </div>
              <div>
                <span>预览完整内容</span>
                <span><kbd>Ctrl+Space</kbd> / <kbd>行尾 →</kbd></span>
              </div>
              <div>
                <span>仅复制不粘贴</span>
                <span><kbd>Ctrl+C</kbd> / <kbd>Shift+↵</kbd></span>
              </div>
              <div>
                <span>固定 / 取消固定</span>
                <kbd>Ctrl+P</kbd>
              </div>
              <div>
                <span>翻译当前文本</span>
                <kbd>Ctrl+T</kbd>
              </div>
              <div>
                <span>识别图片文字 (OCR)</span>
                <kbd>Ctrl+O</kbd>
              </div>
              <div>
                <span>将图片贴图到桌面</span>
                <kbd>Ctrl+Shift+P</kbd>
              </div>
              <div>
                <span>删除条目</span>
                <kbd>Ctrl+D</kbd>
              </div>
              <div>
                <span>切换分类</span>
                <kbd>Tab</kbd>
              </div>
              <div>
                <span>快速粘贴第 1~9 项</span>
                <kbd>Alt+1…9</kbd>
              </div>
            </div>
          </div>
        </div>
      )}

      {previewItem && (
        <div className="cbp-detail-overlay">
          <div
            className="cbp-detail-card"
            ref={overlayRef}
            role="dialog"
            aria-modal="true"
            aria-label="剪贴板内容预览"
            tabIndex={-1}
            onKeyDown={onOverlayKeyDown}
          >
            <div className="cbp-detail-head" data-tauri-drag-region>
              <button
                type="button"
                className="cbp-back-btn"
                title="返回列表 (Esc / Space)"
                onClick={closeOverlay}
              >
                <ArrowLeftIcon size={14} />
                <span>返回</span>
              </button>

              <div className="cb-pv-tools">
                <button
                  type="button"
                  className="cb-tool-btn"
                  title="仅复制 (Ctrl+C)"
                  onClick={() => copy(previewItem.clip)}
                >
                  <CopyIcon size={14} />
                </button>
                {previewItem.clip.kind === "image" && (
                  <ClipImageActions id={previewItem.clip.id} fail={fail} />
                )}
                {previewItem.clip.kind === "text" && (
                  <button
                    type="button"
                    className="cb-tool-btn"
                    title="翻译此文本 (Ctrl+T)"
                    onClick={() => translateClip(previewItem.clip)}
                  >
                    <TranslateIcon size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className={`cb-tool-btn${previewItem.clip.pinned ? " active" : ""}`}
                  title={previewItem.clip.pinned ? "取消固定" : "固定"}
                  onClick={() => pinItem(previewItem.clip)}
                >
                  {previewItem.clip.pinned ? <PinFilledIcon size={14} /> : <PinIcon size={14} />}
                </button>
                <button
                  type="button"
                  className="cb-tool-btn danger"
                  title="删除"
                  onClick={() => remove(previewItem.clip)}
                >
                  <TrashIcon size={14} />
                </button>
              </div>
            </div>

            <div className="cbp-detail-meta">
              {previewItem.src && (
                <>
                  <span className="cb-src-chip">
                    <span
                      className="cb-src-icon"
                      style={{ background: previewItem.src.bg, color: previewItem.src.fg }}
                    >
                      {previewItem.src.glyph}
                    </span>
                    <span className="cb-src-name">{previewItem.src.label}</span>
                  </span>
                  <span className="cb-meta-dot">·</span>
                </>
              )}
              <span>{timeAgo(previewItem.clip.created_at)}</span>
              {CLASS_TAG[previewItem.cls] && (
                <span className="cb-tag-pill">
                  <span
                    className="cb-tag-dot"
                    style={{ background: CLASS_TAG[previewItem.cls]!.dot }}
                  />
                  {CLASS_TAG[previewItem.cls]!.label}
                </span>
              )}
            </div>

            <div className="cbp-detail-body">
              {previewItem.color && (
                <div className="cb-color-banner" style={{ background: previewItem.color }}>
                  <span>{previewItem.color}</span>
                </div>
              )}
              {previewItem.clip.kind === "image" ? (
                <div className="cbp-detail-img">
                  <ClipImage id={previewItem.clip.id} />
                </div>
              ) : previewItem.clip.kind === "files" ? (
                (() => {
                  const list = previewItem.clip.content.split("\n").filter(Boolean);
                  const firstImg = list.find((p) => IMG_EXT_RE.test(p));
                  return (
                    <div className="cb-pv-files">
                      {firstImg && (
                        <FileImagePreview
                          key={`${previewItem.clip.id}:${firstImg}`}
                          path={firstImg}
                          className="cbp-detail-img"
                        />
                      )}
                      <ul className="pv-dir-list">
                        {list.map((p) => (
                          <li key={p}>
                            <FileIcon size={14} />
                            <span className="mono">{p}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })()
              ) : (
                <pre
                  className={`cb-pv-text${previewItem.cls === "code" || previewItem.cls === "url" ? " mono" : ""}`}
                >
                  {preview?.text}
                </pre>
              )}
            </div>

            <div className="cb-pv-foot">
              <span className="cb-pv-stat tabular">
                {previewItem.clip.kind === "text"
                  ? preview?.stats
                  : previewItem.clip.kind === "image"
                    ? `${previewItem.clip.width ?? "?"} × ${previewItem.clip.height ?? "?"} px`
                    : summary(previewItem.clip)}
              </span>
              <button
                type="button"
                className="cb-paste-chip"
                onClick={() => paste(previewItem.clip)}
              >
                <span>粘贴</span>
                <ArrowRightIcon size={12} />
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="cbp-toast" role="status">{toast}</div>}
    </div>
  );
}
