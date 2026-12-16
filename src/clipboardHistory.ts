import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { api, errText } from "./api";
import type { Clip } from "./api";

export interface ClipboardControls { paused_until: number; excluded_apps: string[] }

export const DEFAULT_EXCLUDED_APPS = [
  "1Password.exe",
  "Bitwarden.exe",
  "KeePass.exe",
  "KeePassXC.exe",
  "Enpass.exe",
  "Dashlane.exe",
  "LastPass.exe",
  "NordPass.exe",
  "Proton Pass.exe",
  "RoboForm.exe",
] as const;

function normalizeExcludedApp(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.trim().toLowerCase().replace(/\.exe$/i, "");
}

export function mergeDefaultExcludedApps(current: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...current, ...DEFAULT_EXCLUDED_APPS]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeExcludedApp(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export const clipboardActions = {
  controls: () => invoke<ClipboardControls>("clipboard_controls_get"),
  setControls: (controls: Partial<ClipboardControls>) => invoke<void>("clipboard_controls_set", { pausedUntil: controls.paused_until, excludedApps: controls.excluded_apps }),
  clear: (includePinned: boolean) => invoke<number>("clipboard_clear_scope", { includePinned }),
  remove: (ids: number[], includePinned: boolean) => invoke<number>("clipboard_remove_items", { ids, includePinned }),
  edit: (id: number, text: string) => invoke<void>("clipboard_edit_text", { id, text }),
};

export function useClipboardControls(notify: (message: string) => void) {
  const [value, setValue] = useState<ClipboardControls | null>(null);
  const request = useRef(0);
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    const load = () => {
      const id = ++request.current;
      void clipboardActions.controls().then((v) => { if (alive && id === request.current) setValue(v); }).catch((e) => { if (alive && id === request.current) notify(errText(e)); });
    };
    reload.current = load;
    load();
    const unlisten = listen("clipboard-controls-changed", load);
    return () => { alive = false; ++request.current; void unlisten.then((f) => f()); };
  }, [notify]);
  useEffect(() => {
    if (!value || value.paused_until <= Date.now()) return;
    const timer = window.setTimeout(() => setValue((v) => v && v.paused_until === value.paused_until ? { ...v, paused_until: 0 } : v), value.paused_until - Date.now() + 10);
    return () => clearTimeout(timer);
  }, [value]);
  const update = async (next: Partial<ClipboardControls>) => {
    ++request.current;
    try { await clipboardActions.setControls(next); reload.current(); return true; }
    catch (e) { notify(errText(e)); return false; }
  };
  return { value, update };
}

type HistoryStatus = "loading" | "ready" | "failed";
const EMPTY_CLIPS: Clip[] = [];

// PNG data URLs are ASCII. Limit retained characters as well as entry count.
export const thumbCache = new Map<number, string>();
export const imageCache = new Map<number, string>();
const MAX_CACHE_CHARS = 8 * 1024 * 1024;

export function cacheClipImage(cache: Map<number, string>, id: number, url: string) {
  if (url.length > MAX_CACHE_CHARS) return;
  cache.delete(id);
  cache.set(id, url);
  const maxEntries = cache === thumbCache ? 80 : 16;
  let chars = 0;
  for (const value of cache.values()) chars += value.length;
  for (const [key, value] of cache) {
    if (chars <= MAX_CACHE_CHARS && cache.size <= maxEntries) break;
    cache.delete(key);
    chars -= value.length;
  }
}

export function useClipboardHistory(query: string, showSeq: number, notify: (message: string) => void, visible = true) {
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [result, setResult] = useState<{ query: string; clips: Clip[]; status: HistoryStatus }>({
    query, clips: EMPTY_CLIPS, status: "loading",
  });
  if (result.query !== query || (!visible && result.clips !== EMPTY_CLIPS)) setResult({ query, clips: EMPTY_CLIPS, status: "loading" });

  useEffect(() => {
    if (!visible) return;
    let active = true;
    const unlisten = listen("clipboard-changed", () => {
      if (active) setRefreshSeq((seq) => seq + 1);
    });
    return () => {
      active = false;
      thumbCache.clear();
      imageCache.clear();
      void unlisten.then((dispose) => dispose());
    };
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible) return;
    let active = true;
    const timer = window.setTimeout(() => {
      api.clipList(query).then((clips) => {
        if (active) setResult({ query, clips, status: "ready" });
      }).catch((error) => {
        if (!active) return;
        setResult({ query, clips: EMPTY_CLIPS, status: "failed" });
        notify(errText(error));
      });
    }, 45);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, showSeq, refreshSeq, notify, visible]);

  const current = result.query === query ? result : null;
  return { clips: current?.clips ?? EMPTY_CLIPS, status: current?.status ?? "loading" };
}

export function clipIsTruncated(clip: Clip) {
  return clip.kind === "text" && clip.text_chars != null && clip.text_chars > Array.from(clip.content).length;
}

export function clipIsUrl(clip: Clip, fullText?: string): boolean {
  const url = /^https?:\/\/[^\s]+$/i;
  return clip.kind === "text" && url.test(clip.content.trim()) &&
    (!clipIsTruncated(clip) || (fullText !== undefined && url.test(fullText.trim())));
}

export async function clipboardTranslationText(clip: Clip): Promise<string> {
  const text = clipIsTruncated(clip) ? await api.clipText(clip.id) : clip.content;
  return text.trim().slice(0, 2000);
}

export function useClipPreview(clip?: Clip) {
  const [detail, setDetail] = useState<{ id: number; version: number; text: string | null } | null>(null);
  const id = clip?.kind === "text" && (clip.text_chars ?? 0) > Array.from(clip.content).length ? clip.id : null;
  const version = clip?.created_at ?? 0;
  useEffect(() => {
    if (id === null) {
      setDetail(null);
      return;
    }
    let active = true;
    api.clipText(id).then(
      (text) => { if (active) setDetail({ id, version, text }); },
      () => { if (active) setDetail({ id, version, text: null }); },
    );
    return () => { active = false; };
  }, [id, clip?.content, clip?.text_chars, version]);
  if (clip?.kind !== "text") return null;
  const text = id === null ? clip.content : detail?.id === id && detail.version === version ? detail.text : undefined;
  const chars = clip.text_chars ?? Array.from(clip.content).length;
  return {
    text: text === undefined ? "正在读取完整文本…" : text ?? "无法读取完整文本",
    stats: `${chars} 字符` + (text != null ? ` · ${text.split("\n").length} 行` : ""),
  };
}

export function useHistoryRows(sel: number, total: number, query: string, filter: string, showSeq: number) {
  const [limit, setLimit] = useState(90);
  useLayoutEffect(() => setLimit(90), [query, filter, showSeq]);
  const count = Math.max(limit, sel + 1);
  const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (count < total && el.scrollHeight - el.scrollTop - el.clientHeight < 300) setLimit(count + 90);
  };
  return { count, onScroll };
}

export function keepClipboardFocus(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("button, [data-idx]")) event.preventDefault();
}

export function clipboardEmptyMessage(status: HistoryStatus, query: string, filtered: boolean) {
  if (status === "loading") return query ? "正在搜索剪贴板…" : "正在读取剪贴板历史…";
  if (status === "failed") return "无法读取剪贴板历史";
  if (query) return "没有匹配的剪贴板记录";
  if (filtered) return "此分类暂无记录";
  return "暂无记录，复制点什么试试";
}

export function useClipboardSelection(items: { clip: Clip }[], query: string, filter: string, showSeq: number) {
  const [selection, setSelection] = useState({ query, filter, showSeq, index: 0, id: null as number | null });
  const sameView = selection.query === query && selection.filter === filter && selection.showSeq === showSeq;
  const match = sameView && selection.id !== null ? items.findIndex(({ clip }) => clip.id === selection.id) : -1;
  const sel = match >= 0 ? match : Math.min(sameView ? selection.index : 0, Math.max(items.length - 1, 0));
  const id = items[sel]?.clip.id ?? null;

  // Keep the same record selected when a clipboard event inserts or reorders rows.
  useLayoutEffect(() => {
    setSelection((previous) => {
      if (previous.query === query && previous.filter === filter && previous.showSeq === showSeq &&
          previous.index === sel && previous.id === id) return previous;
      return { query, filter, showSeq, index: sel, id };
    });
  }, [query, filter, showSeq, sel, id]);

  const setSel = (index: number) => {
    const next = Math.max(0, Math.min(index, items.length - 1));
    setSelection({ query, filter, showSeq, index: next, id: items[next]?.clip.id ?? null });
  };
  return { sel, setSel };
}

/**
 * Use scale-down instead of cover when an image is smaller than the thumbnail box's physical
 * pixels or is an ultra-wide strip, preventing blurry upscaling and excessive cropping.
 */
export function clipThumbShouldContain(
  width: number | null,
  height: number | null,
  boxW: number,
  boxH: number,
): boolean {
  if (!width || !height) return false;
  const dpr = typeof window !== "undefined" ? Math.max(window.devicePixelRatio || 1, 1) : 1;
  return width < boxW * dpr * 0.85 || height < boxH * dpr * 0.85 || width / height > 5;
}
