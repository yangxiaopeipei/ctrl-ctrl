import { useEffect, useLayoutEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errText } from "./api";
import type { Clip } from "./api";

type HistoryStatus = "loading" | "ready" | "failed";
const EMPTY_CLIPS: Clip[] = [];

export function useClipboardHistory(query: string, showSeq: number, notify: (message: string) => void) {
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [result, setResult] = useState<{ query: string; clips: Clip[]; status: HistoryStatus }>({
    query, clips: EMPTY_CLIPS, status: "loading",
  });
  if (result.query !== query) setResult({ query, clips: EMPTY_CLIPS, status: "loading" });

  useEffect(() => {
    let active = true;
    const unlisten = listen("clipboard-changed", () => {
      if (active) setRefreshSeq((seq) => seq + 1);
    });
    return () => {
      active = false;
      void unlisten.then((dispose) => dispose());
    };
  }, []);

  useLayoutEffect(() => {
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
  }, [query, showSeq, refreshSeq, notify]);

  const current = result.query === query ? result : null;
  return { clips: current?.clips ?? EMPTY_CLIPS, status: current?.status ?? "loading" };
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
