import { useEffect, useMemo, useRef, useState } from "react";
import "./ClipboardManagement.css";
import { cacheClipImage, imageCache, thumbCache, clipboardActions, clipboardEmptyMessage, clipboardTranslationText, clipIsTruncated, clipIsUrl, clipThumbShouldContain, keepClipboardFocus, mergeDefaultExcludedApps, useClipboardControls, useClipboardHistory, useClipboardSelection, useClipPreview, useHistoryRows } from "./clipboardHistory";
import { api, detectColor, errText, timeAgo } from "./api";
import type { Clip } from "./api";
import FileImagePreview from "./FileImagePreview";
import ClipImageActions, { clipImageShortcut } from "./screenshot/ClipImageActions";
import type { ViewProps } from "./Launcher";
import {
  ActionDock,
  ArrowRightIcon,
  ChevronDownIcon,
  CodeBracketsIcon,
  CopyIcon,
  ExternalOpenIcon,
  FileIcon,
  GridIcon,
  HighlightText,
  ImageIcon,
  LinkIcon,
  ListIcon,
  PasteIcon,
  PinFilledIcon,
  PinIcon,
  TranslateIcon,
  TrashIcon,
  TypeTIcon,
  useHoverSelect,
  useScrollIntoView,
  XIcon,
} from "./ui";


function ClipImage({
  id,
  className,
  fallback,
  thumb = false,
}: {
  id: number;
  className?: string;
  fallback?: "icon" | "box";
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
  if (fallback === "icon") {
    return (
      <span ref={holderRef} style={{ display: "inline-flex" }}>
        <ImageIcon size={15} />
      </span>
    );
  }
  return (
    <span ref={holderRef} className="clip-img-state">
      {failed ? "图片文件已丢失或无法读取" : "加载图片中…"}
    </span>
  );
}

const IMG_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|svg)$/i;

type ClipClass = "image" | "files" | "color" | "url" | "code" | "text";
type Filter = "all" | "text" | "image" | "files" | "pinned" | "code" | "url" | "color";
type Layout = "list" | "grid";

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

function classifyClip(c: Clip, fullUrl?: boolean): { cls: ClipClass; color: string | null } {
  if (c.kind === "image") return { cls: "image", color: null };
  if (c.kind === "files") return { cls: "files", color: null };
  const color = detectColor(c.content);
  if (color) return { cls: "color", color };
  const s = c.content.trim();
  if (clipIsTruncated(c) ? fullUrl : clipIsUrl(c)) return { cls: "url", color: null };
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
  windowsterminal: { label: "终端", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  wt: { label: "终端", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  pwsh: { label: "PowerShell", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  powershell: { label: "PowerShell", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  cmd: { label: "CMD", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  alacritty: { label: "终端", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  wezterm: { label: "WezTerm", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
  mintty: { label: "Git Bash", glyph: ">_", bg: "#1f232a", fg: "#f3f4f6" },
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
  cursor: { label: "Cursor", glyph: "Cu", bg: "#18181b", fg: "#f4f4f5" },
  windsurf: { label: "Windsurf", glyph: "W", bg: "#0d9488", fg: "#ffffff" },
  idea64: { label: "IDEA", glyph: "IJ", bg: "#18181b", fg: "#f4f4f5" },
  devenv: { label: "Visual Studio", glyph: "VS", bg: "#7c3aed", fg: "#ffffff" },
  explorer: { label: "资源管理器", glyph: "夹", bg: "#d97706", fg: "#ffffff" },
  notepad: { label: "记事本", glyph: "记", bg: "#475569", fg: "#ffffff" },
  notion: { label: "Notion", glyph: "N", bg: "#18181b", fg: "#ffffff" },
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

export default function ClipboardView({ query, keyRef, showSeq, notify, enterMode, focusSearch }: ViewProps) {
  const { clips: rawClips, status } = useClipboardHistory(query, showSeq, notify);
  const controls = useClipboardControls(notify);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [batchMode, setBatchMode] = useState(false);
  const [managementOpen, setManagementOpen] = useState(false);
  const [excludedDraft, setExcludedDraft] = useState("");
  const managementRef = useRef<HTMLDivElement>(null);
  const [editingClip, setEditingClip] = useState<{ id: number; text: string } | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [layout, setLayout] = useState<Layout>("list");
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const [urlMatches, setUrlMatches] = useState<Record<number, boolean>>({});

  useEffect(() => {
    if (managementOpen) managementRef.current?.focus();
  }, [managementOpen]);

  useEffect(() => {
    let active = true;
    setUrlMatches({});
    const candidates = rawClips.filter((clip) => clipIsTruncated(clip) && URL_SINGLE_RE.test(clip.content.trim()));
    for (const clip of candidates) {
      api.clipText(clip.id).then((text) => {
        if (active) setUrlMatches((prev) => ({ ...prev, [clip.id]: clipIsUrl(clip, text) }));
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [rawClips]);

  const enriched = useMemo<EnrichedClip[]>(
    () =>
      rawClips.map((clip) => {
        const { cls, color } = classifyClip(clip, urlMatches[clip.id]);
        return { clip, cls, color, src: sourceMeta(clip.source) };
      }),
    [rawClips, urlMatches],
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

  const usePinnedGroup = layout === "list" && filter === "all" && !query.trim();

  const { pinnedAll, pinnedShown, hiddenPinnedCount, unpinned } = useMemo(() => {
    if (!usePinnedGroup) {
      // In grid mode or other filters, still keep pinned items ordered naturally (or pinned first in grid)
      if (layout === "grid" && filter === "all" && !query.trim()) {
        const pins = filtered.filter((e) => e.clip.pinned);
        const rest = filtered.filter((e) => !e.clip.pinned);
        return { pinnedAll: pins, pinnedShown: pins, hiddenPinnedCount: 0, unpinned: rest };
      }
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
  }, [filtered, usePinnedGroup, pinnedExpanded, layout, filter, query]);

  const visibleItems = useMemo(
    () => [...pinnedShown, ...unpinned],
    [pinnedShown, unpinned],
  );

  const { sel, setSel } = useClipboardSelection(visibleItems, query, filter, showSeq);
  const rows = useHistoryRows(sel, visibleItems.length, query, filter, showSeq);
  const onHover = useHoverSelect(setSel);
  const emptyMessage = clipboardEmptyMessage(status, query.trim(), filter !== "all");
  useScrollIntoView(listRef, sel);

  const curItem = visibleItems[sel];
  const cur = curItem?.clip;
  const preview = useClipPreview(layout === "list" ? cur : undefined);
  const curColor = curItem?.color ?? null;
  const curCls = curItem?.cls ?? "text";
  const fail = (e: unknown) => notify(errText(e));
  const toggleBatch = (id: number) => setSelectedIds((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const editText = async (c: Clip) => {
    try {
      const text = clipIsTruncated(c) ? await api.clipText(c.id) : c.content;
      setEditingClip({ id: c.id, text });
    } catch (e) { fail(e); }
  };

  const paste = (c?: Clip) => !batchMode && !editingClip && !managementOpen && c && api.clipPaste(c.id).catch(fail);
  const copy = (c?: Clip) => c && api.clipCopy(c.id).then(() => notify("已复制到剪贴板"), fail);
  const remove = (c?: Clip) =>
    c &&
    api.clipDelete(c.id).then(() => {
      thumbCache.delete(c.id);
      imageCache.delete(c.id);
      notify("已删除剪贴板记录");
    }, fail);
  const pin = (c?: Clip) =>
    c &&
    api.clipPin(c.id, !c.pinned).then(() => {
      notify(c.pinned ? "已取消固定" : "已固定，不会被自动清理");
    }, fail);
  const translateClip = (c?: Clip) => {
    if (!c || c.kind !== "text") return;
    clipboardTranslationText(c).then((text) => enterMode("translate", text)).catch(fail);
  };

  keyRef.current = (e) => {
    if (managementOpen || editingClip) {
      if (e.key === "Escape") { setManagementOpen(false); setEditingClip(null); }
      return true;
    }
    if (batchMode && (e.key === "Enter" || (e.altKey && /^[1-9]$/.test(e.key)) || (e.ctrlKey && (e.key.toLowerCase() === "d" || e.key === "Delete")))) return true;
    const cols = layout === "grid" ? 3 : 1;
    if (e.key === "ArrowDown") {
      setSel(sel + cols);
      return true;
    }
    if (e.key === "ArrowUp") {
      setSel(sel - cols);
      return true;
    }
    if (layout === "grid" && e.key === "ArrowRight") {
      setSel(sel + 1);
      return true;
    }
    if (layout === "grid" && e.key === "ArrowLeft") {
      setSel(sel - 1);
      return true;
    }
    if (e.key === "Tab") {
      const idx = allTabOrder.indexOf(filter);
      const next = (idx + (e.shiftKey ? allTabOrder.length - 1 : 1)) % allTabOrder.length;
      setFilter(allTabOrder[next]);
      return true;
    }
    if (e.key === "PageDown") {
      setSel(sel + 8);
      return true;
    }
    if (e.key === "PageUp") {
      setSel(sel - 8);
      return true;
    }
    if (e.key === "Enter") {
      if (!e.repeat) {
        if (e.shiftKey) copy(cur);
        else paste(cur);
      }
      return true;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      if (!e.repeat) paste(visibleItems[Number(e.key) - 1]?.clip);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "c") {
      const inp = e.currentTarget;
      if (inp.selectionStart !== inp.selectionEnd) return false;
      copy(cur);
      return true;
    }
    if (e.ctrlKey && (e.key.toLowerCase() === "d" || e.key === "Delete")) {
      if (!e.repeat) remove(cur);
      return true;
    }
    const imageMode = cur?.kind === "image" ? clipImageShortcut(e) : undefined;
    if (imageMode && cur) {
      api.pinFromClip(cur.id, imageMode).catch(fail);
      return true;
    }
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "p") {
      if (!e.repeat) pin(cur);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "t" && cur?.kind === "text") {
      translateClip(cur);
      return true;
    }
    return false;
  };

  const renderListRow = (item: EnrichedClip, idx: number) => {
    const { clip: c, cls, color, src } = item;
    const isSel = idx === sel;
    return (
      <div
        key={c.id}
        data-idx={idx}
        className={`cb-item${isSel ? " selected" : ""}`}
        onMouseMove={(e) => idx !== sel && onHover(idx, e)}
        onClick={() => setSel(idx)}
        onDoubleClick={() => paste(c)}
      >
        {batchMode && <input type="checkbox" aria-label="选择此条记录" checked={selectedIds.has(c.id)} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onChange={() => toggleBatch(c.id)} />}
        <TypeBadge cls={cls} color={color} />

        <div className="cb-item-body">
          {c.kind === "image" ? (
            <div className="cb-inline-img">
              <ClipImage
                id={c.id}
                className={`cb-inline-img-el${clipThumbShouldContain(c.width, c.height, 312, 76) ? " fit-contain" : ""}`}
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
                  <PinFilledIcon size={11.5} />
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
            </div>

            <div className="cb-row-actions" inert={batchMode || managementOpen}>
              {idx < 9 && <kbd className="cb-alt-kbd row-kbd">Alt+{idx + 1}</kbd>}
              <button
                type="button"
                className="cb-act-btn"
                title="粘贴回原应用 (Enter)"
                onClick={(e) => {
                  e.stopPropagation();
                  paste(c);
                }}
              >
                <ArrowRightIcon size={13} />
              </button>
              <button
                type="button"
                className={`cb-act-btn${c.pinned ? " pinned" : ""}`}
                title={c.pinned ? "取消固定 (Ctrl+P)" : "固定 (Ctrl+P)"}
                onClick={(e) => {
                  e.stopPropagation();
                  pin(c);
                }}
              >
                {c.pinned ? <PinFilledIcon size={12.5} /> : <PinIcon size={12.5} />}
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
                <XIcon size={12.5} />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  let lastDay = "";
  const curTag = CLASS_TAG[curCls];

  return (
    <div className="view cb-view" onMouseDown={keepClipboardFocus}>
      <div className="cb-subbar" inert={editingClip !== null}>
        <div className="cb-tabs">
          {CORE_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`cb-tab${filter === f.id ? " active" : ""}`}
              aria-pressed={filter === f.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setFilter(f.id)}
            >
              <span title={`${counts[f.id]} 条`}>{f.label}</span>
            </button>
          ))}
          {activeSmartFilters.length > 0 && <span className="cb-tab-sep" />}
          {activeSmartFilters.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`cb-tab smart${filter === f.id ? " active" : ""}`}
              aria-pressed={filter === f.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setFilter(filter === f.id ? "all" : f.id)}
            >
              <span className="cb-smart-dot" style={{ background: f.dot }} />
              <span>{f.label}</span>
            </button>
          ))}
        </div>

        <div className="cb-subbar-right">
          <button type="button" className="cb-detach-btn" disabled={!controls.value} aria-expanded={managementOpen} onClick={() => {
            if (!managementOpen) setExcludedDraft(controls.value?.excluded_apps.join("\n") ?? "");
            setManagementOpen(!managementOpen);
          }}>{batchMode ? `管理 · 已选 ${selectedIds.size}` : "管理"}</button>
          <button
            type="button"
            className="cb-detach-btn"
            title="拆出为跟随光标的独立浮窗"
            onClick={() => api.openClipboard(query.trim() ? query : null).catch(fail)}
          >
            <ExternalOpenIcon size={13} />
            <span>独立浮窗</span>
          </button>
          <div className="cb-view-switch">
            <button
              type="button"
              aria-pressed={layout === "list"}
              className={layout === "list" ? "active" : ""}
              title="列表与预览视图"
              onClick={() => setLayout("list")}
            >
              <ListIcon size={14} />
            </button>
            <button
              type="button"
              aria-pressed={layout === "grid"}
              className={layout === "grid" ? "active" : ""}
              title="卡片网格视图"
              onClick={() => setLayout("grid")}
            >
              <GridIcon size={14} />
            </button>
          </div>
        </div>
      </div>

      {managementOpen && <div className="clip-management" ref={managementRef} tabIndex={-1} role="region" aria-label="剪贴板管理" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); setManagementOpen(false); focusSearch(); }
      }}>
        <div className="clip-management-head"><strong>剪贴板管理</strong><button type="button" onClick={() => { setManagementOpen(false); focusSearch(); }}>关闭</button></div>
        <div className="clip-management-grid">
          <div className="clip-management-section">
            <label htmlFor="clip-pause">记录状态</label>
            {controls.value && <select id="clip-pause" value={controls.value.paused_until === -1 ? "manual" : controls.value.paused_until > Date.now() ? "paused" : "0"} onChange={(e) => {
              const v = e.target.value;
              const paused_until = v === "manual" ? -1 : v === "0" ? 0 : Date.now() + Number(v) * 60_000;
              void controls.update({ paused_until });
            }}>
              <option value="0">记录中</option>
              {controls.value.paused_until > Date.now() && <option value="paused" disabled>暂时暂停</option>}
              <option value="5">暂停 5 分钟</option><option value="15">暂停 15 分钟</option><option value="60">暂停 60 分钟</option><option value="manual">暂停直到恢复</option>
            </select>}
            <label htmlFor="clip-exclusions">排除的应用进程名，每行一个</label>
            <textarea id="clip-exclusions" value={excludedDraft} onChange={(e) => setExcludedDraft(e.target.value)} placeholder={'例如 password.exe\nother-app.exe'} rows={4} />
            <span className="clip-management-hint">默认预置常见密码管理器；设置排除项后，无法识别来源的内容也不会记录。</span>
            <div className="clip-management-actions">
              <button type="button" disabled={!controls.value} onClick={() => {
                if (!controls.value) return;
                void controls.update({ excluded_apps: excludedDraft.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) }).then((ok) => { if (ok) notify("排除应用已保存"); });
              }}>保存排除项</button>
              <button type="button" disabled={!controls.value} onClick={() => {
                const next = mergeDefaultExcludedApps(excludedDraft.split(/\r?\n/));
                setExcludedDraft(next.join("\n"));
              }}>填入常见密码管理器</button>
            </div>
          </div>
          <div className="clip-management-section">
            <strong>批量操作</strong>
            <button type="button" onClick={() => { setBatchMode(!batchMode); setSelectedIds(new Set()); }}>{batchMode ? "退出批量选择" : "开始批量选择"}</button>
            {batchMode && <><button type="button" onClick={() => setSelectedIds(new Set(filtered.map(({ clip }) => clip.id)))}>选择当前分类全部 ({filtered.length})</button>
              <button type="button" disabled={!selectedIds.size} onClick={() => {
                if (!window.confirm(`删除选中的 ${selectedIds.size} 条记录？已固定的条目也会删除。`)) return;
                clipboardActions.remove([...selectedIds], true).then((count) => { for (const id of selectedIds) { thumbCache.delete(id); imageCache.delete(id); } setSelectedIds(new Set()); notify(`已删除 ${count} 条记录`); }, fail);
              }}>删除所选 ({selectedIds.size})</button></>}
            <strong>清理历史</strong>
            <button type="button" onClick={() => {
              if (!window.confirm("确认清理未固定的剪贴板记录？固定项会保留。")) return;
              clipboardActions.clear(false).then((count) => { thumbCache.clear(); imageCache.clear(); setSelectedIds(new Set()); notify(`已删除 ${count} 条记录`); }, fail);
            }}>清理未固定记录</button>
            <button type="button" onClick={() => {
              if (!window.confirm("确认删除全部剪贴板记录，包括已固定的记录？")) return;
              clipboardActions.clear(true).then((count) => { thumbCache.clear(); imageCache.clear(); setSelectedIds(new Set()); notify(`已删除 ${count} 条记录`); }, fail);
            }}>清理全部（含固定项）</button>
          </div>
        </div>
      </div>}
      {layout === "list" ? (
        <div className="cb-split">
          <div className="cb-list-pane" ref={listRef} onScroll={rows.onScroll} inert={editingClip !== null}>
            {visibleItems.length === 0 && (
              <div className="empty-list" role="status">{emptyMessage}</div>
            )}

            {usePinnedGroup && pinnedAll.length > 0 && (
              <div className="cb-section">
                <div className="cb-sec-title">已固定</div>
                {pinnedShown.slice(0, rows.count).map((item, i) => renderListRow(item, i))}
                {pinnedAll.length > PINNED_FOLD_LIMIT && (
                  <button
                    type="button"
                    className="cb-fold-btn"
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
                  {renderListRow(item, idx)}
                </div>
              );
            })}
          </div>

          <div className="cb-preview-pane">
            {cur && curItem ? (
              <div className="cb-preview-card">
                <div className="cb-pv-head">
                  <div className="cb-pv-meta">
                    <span className="cb-pv-kind">
                      <span
                        className="cb-tag-dot"
                        style={{ background: curTag?.dot ?? "var(--fg-3)" }}
                      />
                      {curTag?.label ?? "文本"}
                    </span>
                    {curItem.src && (
                      <>
                        <span className="cb-src-chip">
                          <span
                            className="cb-src-icon"
                            style={{ background: curItem.src.bg, color: curItem.src.fg }}
                          >
                            {curItem.src.glyph}
                          </span>
                          <span className="cb-src-name">{curItem.src.label}</span>
                        </span>
                        <span className="cb-meta-dot">·</span>
                      </>
                    )}
                    <span className="cb-pv-time">{timeAgo(cur.created_at)}</span>
                  </div>

                  <div className="cb-pv-tools" inert={editingClip !== null || batchMode || managementOpen}>
                    <button
                      type="button"
                      className="cb-tool-btn"
                      title="粘贴回原应用 (Enter)"
                      onClick={() => paste(cur)}
                    >
                      <PasteIcon size={14} />
                    </button>
                    <button
                      type="button"
                      className="cb-tool-btn"
                      title="复制 (Ctrl+C)"
                      onClick={() => copy(cur)}
                    >
                      <CopyIcon size={14} />
                    </button>
                    {cur.kind === "image" && <ClipImageActions id={cur.id} fail={fail} />}
                    {cur.kind === "text" && <button type="button" className="cb-tool-btn" title="编辑文本" onClick={() => void editText(cur)}>编辑</button>}
                    {cur.kind === "text" && (
                      <button
                        type="button"
                        className="cb-tool-btn"
                        title="翻译此文本 (Ctrl+T)"
                        onClick={() => translateClip(cur)}
                      >
                        <TranslateIcon size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`cb-tool-btn${cur.pinned ? " active" : ""}`}
                      title={cur.pinned ? "取消固定 (Ctrl+P)" : "固定 (Ctrl+P)"}
                      onClick={() => pin(cur)}
                    >
                      {cur.pinned ? <PinFilledIcon size={14} /> : <PinIcon size={14} />}
                    </button>
                    <button
                      type="button"
                      className="cb-tool-btn danger"
                      title="删除 (Ctrl+D)"
                      onClick={() => remove(cur)}
                    >
                      <TrashIcon size={14} />
                    </button>
                  </div>
                </div>

                <div className="cb-pv-body" key={cur.id}>
                  {curColor && (
                    <div className="cb-color-banner" style={{ background: curColor }}>
                      <span>{curColor}</span>
                    </div>
                  )}
                  {editingClip?.id === cur.id ? (
                    <div className="snip-form clip-text-editor" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); setEditingClip(null); focusSearch(); }
                    }}>
                      <textarea aria-label="编辑剪贴板文本" autoFocus value={editingClip.text} onChange={(e) => setEditingClip({ ...editingClip, text: e.target.value })} />
                      <div><button type="button" onClick={() => clipboardActions.edit(editingClip.id, editingClip.text).then(() => { setEditingClip(null); notify("已保存文本"); focusSearch(); }, fail)}>保存</button>{" "}<button type="button" onClick={() => { setEditingClip(null); focusSearch(); }}>取消</button></div>
                    </div>
                  ) : cur.kind === "image" ? (
                    <div className="cb-pv-img-frame">
                      <ClipImage id={cur.id} />
                    </div>
                  ) : cur.kind === "files" ? (
                    (() => {
                      const list = cur.content.split("\n").filter(Boolean);
                      const firstImg = list.find((p) => IMG_EXT_RE.test(p));
                      return (
                        <div className="cb-pv-files">
                          {firstImg && (
                            <FileImagePreview
                              key={`${showSeq}:${cur.id}:${firstImg}`}
                              path={firstImg}
                              className="pv-img-wrap"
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
                    <pre className={`cb-pv-text${curCls === "code" || curCls === "url" ? " mono" : ""}`}>
                      {preview?.text}
                    </pre>
                  )}
                </div>

                <div className="cb-pv-foot">
                  <span className="cb-pv-stat tabular">
                    {cur.kind === "text"
                      ? preview?.stats
                      : cur.kind === "image"
                        ? `${cur.width ?? "?"} × ${cur.height ?? "?"} px`
                        : summary(cur)}
                  </span>
                  <div className="cb-pv-foot-right">
                    {cur.pinned && (
                      <span className="cb-pinned-badge">
                        <PinFilledIcon size={11} />
                        已固定
                      </span>
                    )}
                    <button type="button" className="cb-paste-chip" onClick={() => paste(cur)}>
                      <span>粘贴</span>
                      <ArrowRightIcon size={12} />
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="cb-preview-empty">选择条目查看详情</div>
            )}
          </div>
        </div>
      ) : (
        <div className="cb-grid" ref={listRef} onScroll={rows.onScroll}>
          {visibleItems.length === 0 && (
            <div className="empty-list" role="status">{emptyMessage}</div>
          )}
          {visibleItems.slice(0, rows.count).map((item, i) => {
            const { clip: c, cls, color, src } = item;
            const tag = CLASS_TAG[cls];
            return (
              <div
                key={c.id}
                data-idx={i}
                className={`cb-card${i === sel ? " selected" : ""}`}
                onMouseMove={(e) => i !== sel && onHover(i, e)}
                onClick={() => setSel(i)}
                onDoubleClick={() => paste(c)}
              >
                <div className="cb-card-head">
                  {batchMode && <input type="checkbox" aria-label="选择此条记录" checked={selectedIds.has(c.id)} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onChange={() => toggleBatch(c.id)} />}
                  <div className="cb-card-head-left">
                    {src ? (
                      <span className="cb-src-chip">
                        <span className="cb-src-icon" style={{ background: src.bg, color: src.fg }}>
                          {src.glyph}
                        </span>
                        <span className="cb-src-name">{src.label}</span>
                      </span>
                    ) : (
                      <span className="cb-card-kind">{tag?.label ?? "文本"}</span>
                    )}
                  </div>
                  <div className="cb-card-head-right">
                    {c.pinned && (
                      <span className="cb-meta-pin" title="已固定">
                        <PinFilledIcon size={11} />
                      </span>
                    )}
                    <span className="cb-card-time">{timeAgo(c.created_at)}</span>
                  </div>
                </div>

                <div className="cb-card-body">
                  {c.kind === "image" ? (
                    <ClipImage
                      id={c.id}
                      className={clipThumbShouldContain(c.width, c.height, 242, 95) ? "fit-contain" : undefined}
                      thumb
                    />
                  ) : color ? (
                    <div className="card-swatch" style={{ background: color }}>
                      <span>{color}</span>
                    </div>
                  ) : c.kind === "files" ? (
                    <div className="card-files">
                      <FileIcon size={22} />
                      <span>{summary(c)}</span>
                    </div>
                  ) : (
                    <p className={cls === "code" || cls === "url" ? "mono" : ""}>
                      {c.content.trim().slice(0, 200)}
                    </p>
                  )}
                </div>

                <div className="cb-card-foot">
                  <span className="cb-card-stat tabular">
                    {c.kind === "text"
                      ? `${c.text_chars} 字符`
                      : c.kind === "image"
                        ? `${c.width}×${c.height}`
                        : "文件"}
                  </span>
                  <div className="cb-card-actions" inert={batchMode || managementOpen}>
                    {i < 9 && <kbd className="cb-alt-kbd row-kbd">Alt+{i + 1}</kbd>}
                    <button
                      type="button"
                      className="cb-act-btn"
                      title="粘贴"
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
                      title={c.pinned ? "取消固定" : "固定"}
                      onClick={(e) => {
                        e.stopPropagation();
                        pin(c);
                      }}
                    >
                      {c.pinned ? <PinFilledIcon size={12} /> : <PinIcon size={12} />}
                    </button>
                    <button
                      type="button"
                      className="cb-act-btn danger"
                      title="删除"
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
            );
          })}
        </div>
      )}

      <ActionDock
        left={
          <span className="status-pill">共 {filtered.length} 条</span>
        }
        actions={[
          { keycap: "Ctrl+T", label: "翻译", onClick: cur?.kind === "text" ? () => translateClip(cur) : undefined },
          { keycap: "Ctrl+C", label: "复制", onClick: cur ? () => copy(cur) : undefined },
          { keycap: "Ctrl+P", label: cur?.pinned ? "取消固定" : "固定", onClick: cur ? () => pin(cur) : undefined },
          { keycap: "Ctrl+D", label: "删除", danger: true, onClick: cur ? () => remove(cur) : undefined },
          { keycap: "↵", label: "粘贴", primary: true, onClick: cur ? () => paste(cur) : undefined },
          {
            keycap: "Esc",
            label: query ? "清空" : "返回",
            onClick: () => (query ? enterMode("clipboard", "") : enterMode("search")),
          },
        ]}
      />
    </div>
  );
}
