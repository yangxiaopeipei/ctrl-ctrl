import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errText, formatBytes, type Config } from "./api";
import { useFonts, useTheme, XIcon } from "./ui";
import "./ScrollPreview.css";

interface ScrollPreviewMeta {
  id: number;
  width: number;
  height: number;
  stitched_frames: number;
}

interface ScrollExportResult {
  path: string | null;
  size_bytes: number | null;
  width: number;
  height: number;
}

type ZoomMode = "fit-width" | "overview" | "actual";

export default function ScrollPreview() {
  const [config, setConfig] = useState<Config | null>(null);
  const [meta, setMeta] = useState<ScrollPreviewMeta | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [zoom, setZoom] = useState<ZoomMode>("fit-width");
  const [topPx, setTopPx] = useState(0);
  const [bottomPx, setBottomPx] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [exported, setExported] = useState<ScrollExportResult | null>(null);
  const [error, setError] = useState("");
  const [tip, setTip] = useState("");

  const stageRef = useRef<HTMLDivElement>(null);
  const imgWrapRef = useRef<HTMLDivElement>(null);
  const topLineRef = useRef<HTMLDivElement>(null);
  const bottomLineRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    edge: "top" | "bottom";
    startY: number;
    startScrollTop: number;
    startPx: number;
    pxPerCss: number;
  } | null>(null);
  const tipTimerRef = useRef(0);
  const urlRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const busy = busyAction !== null;

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const flashTip = useCallback((msg: string) => {
    setTip(msg);
    clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setTip(""), 2200);
  }, []);

  const loadPreview = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setLoadState("loading");
    setError("");
    setExported(null);
    invoke<ScrollPreviewMeta | null>("scroll_preview_get_meta")
      .then(async (m) => {
        if (seq !== loadSeqRef.current) return;
        if (!m) {
          setMeta(null);
          setImgUrl(null);
          setLoadState("empty");
          setError("长截图预览数据已失效或已被关闭");
          return;
        }
        setMeta(m);
        setTopPx(0);
        setBottomPx(m.height);
        const buf = await invoke<ArrayBuffer>("scroll_preview_get_png");
        if (seq !== loadSeqRef.current) return;
        const nextUrl = URL.createObjectURL(new Blob([buf], { type: "image/png" }));
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = nextUrl;
        setImgUrl(nextUrl);
        setLoadState("ready");
      })
      .catch((e) => {
        if (seq !== loadSeqRef.current) return;
        setLoadState("error");
        setError(errText(e));
      });
  }, []);

  useEffect(() => {
    const loadCfg = () => api.getConfig().then(setConfig).catch(() => {});
    loadCfg();
    loadPreview();
    const unReady = listen("scroll-preview-ready", loadPreview);
    const unCfg = listen("config-changed", loadCfg);
    return () => {
      clearTimeout(tipTimerRef.current);
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
      unReady.then((f) => f());
      unCfg.then((f) => f());
    };
  }, [loadPreview]);

  const closeWin = useCallback(() => {
    void invoke("scroll_preview_close");
  }, []);

  const doExport = useCallback(
    (action: "copy" | "save" | "save_as" | "pin" | "ocr" | "translate") => {
      if (!meta || busy) return;
      setBusyAction(action);
      setError("");
      invoke<ScrollExportResult | null>("scroll_preview_export", {
        topPx,
        bottomPx,
        action,
      })
        .then((res) => {
          if (!res) return;
          if (action === "copy") {
            setExported(res);
            flashTip(`已复制裁剪后的长截图（${res.width}×${res.height}）`);
          } else if (action === "save" || action === "save_as") {
            setExported(res);
            flashTip("长截图已保存并复制文件到剪贴板");
          }
        })
        .catch((e) => setError(errText(e)))
        .finally(() => setBusyAction(null));
    },
    [meta, busy, topPx, bottomPx, flashTip],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) {
        if (e.key !== "Escape") return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeWin();
      } else if (e.key === "Enter" && !busy && meta) {
        e.preventDefault();
        doExport("copy");
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && !busy && meta) {
        e.preventDefault();
        doExport(e.shiftKey ? "save_as" : "save");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeWin, doExport, busy, meta]);

  const startDrag = (edge: "top" | "bottom") => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!meta || !imgWrapRef.current) return;
    const rect = imgWrapRef.current.getBoundingClientRect();
    if (rect.height <= 0) return;
    dragRef.current = {
      edge,
      startY: e.clientY,
      startScrollTop: stageRef.current?.scrollTop ?? 0,
      startPx: edge === "top" ? topPx : bottomPx,
      pxPerCss: meta.height / rect.height,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  };

  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || !meta) return;
    const scrollDelta = (stageRef.current?.scrollTop ?? 0) - d.startScrollTop;
    const deltaPx = Math.round((e.clientY - d.startY + scrollDelta) * d.pxPerCss);
    const minH = Math.min(24, meta.height);
    if (d.edge === "top") {
      const next = Math.max(0, Math.min(bottomPx - minH, d.startPx + deltaPx));
      setTopPx(next);
    } else {
      const next = Math.min(meta.height, Math.max(topPx + minH, d.startPx + deltaPx));
      setBottomPx(next);
    }
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const croppedH = meta ? Math.max(1, bottomPx - topPx) : 0;
  const trimBottomPx = meta ? Math.max(0, meta.height - bottomPx) : 0;
  const isCropped = Boolean(meta && (topPx > 0 || bottomPx < meta.height));
  const topPct = meta && meta.height > 0 ? (topPx / meta.height) * 100 : 0;
  const bottomPct = meta && meta.height > 0 ? ((meta.height - bottomPx) / meta.height) * 100 : 0;
  const savedName = exported?.path?.split(/[\\/]/).pop() ?? "";

  return (
    <div className="sp-root">
      <header className="sp-header" data-tauri-drag-region>
        <div className="sp-head-left" data-tauri-drag-region>
          <span className="sp-badge" data-tauri-drag-region>长截图</span>
          <strong data-tauri-drag-region>预览与裁剪</strong>
          {meta && (
            <span className="sp-meta-pill tabular" data-tauri-drag-region>
              {isCropped
                ? `${meta.width}×${croppedH}（原高 ${meta.height}）· ${meta.stitched_frames} 帧`
                : `${meta.width}×${meta.height} · ${meta.stitched_frames} 帧`}
            </span>
          )}
        </div>

        <div className="sp-head-right">
          <div className="sp-seg">
            {([
              ["fit-width", "适应宽度"],
              ["overview", "全景裁剪"],
              ["actual", "100%"],
            ] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                className={zoom === v ? "active" : undefined}
                onClick={() => setZoom(v)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="sp-head-close"
            title="关闭预览 (Esc)"
            aria-label="关闭"
            onClick={closeWin}
          >
            <XIcon size={13} />
          </button>
        </div>
      </header>

      {/* Scrollable Preview & Interactive Crop Stage */}
      <div className={`sp-stage zoom-${zoom}`} ref={stageRef}>
        {meta && imgUrl ? (
          <div className="sp-img-wrap" ref={imgWrapRef}>
            <img src={imgUrl} alt="长截图预览" draggable={false} />

            {/* Top discarded scrim */}
            <div className="sp-scrim sp-scrim-top" style={{ height: `${topPct}%` }} />
            {/* Bottom discarded scrim */}
            <div className="sp-scrim sp-scrim-bottom" style={{ height: `${bottomPct}%` }} />

            {/* Draggable Top Cut Line */}
            <div
              ref={topLineRef}
              className="sp-cut-line sp-cut-top"
              style={{ top: `${topPct}%` }}
              onPointerDown={startDrag("top")}
              onPointerMove={onDragMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <span className="sp-cut-pill tabular">
                ↕ 顶裁 {topPx}px
              </span>
            </div>

            {/* Draggable Bottom Cut Line */}
            <div
              ref={bottomLineRef}
              className="sp-cut-line sp-cut-bottom"
              style={{ bottom: `${bottomPct}%` }}
              onPointerDown={startDrag("bottom")}
              onPointerMove={onDragMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <span className="sp-cut-pill tabular">
                ↕ 底裁 {trimBottomPx}px
              </span>
            </div>
          </div>
        ) : loadState === "error" || loadState === "empty" ? (
          <div className="sp-state-card">
            <div className="sp-state-title">{loadState === "empty" ? "长截图预览已失效" : "渲染预览失败"}</div>
            {error && <div className="sp-state-msg">{error}</div>}
            <div className="sp-state-acts">
              <button type="button" onClick={loadPreview}>重新加载</button>
              <button type="button" className="primary" onClick={closeWin}>关闭窗口 (Esc)</button>
            </div>
          </div>
        ) : (
          <div className="sp-loading">正在渲染长截图预览…</div>
        )}
      </div>

      {/* Controls & Export Footer */}
      {meta && (
        <div className="sp-controls">
          <div className="sp-crop-row">
            <span className="sp-label">上下裁切</span>
            <label className="sp-num-field">
              <span>顶裁</span>
              <input
                type="number"
                min={0}
                max={Math.max(0, bottomPx - 24)}
                step={20}
                value={topPx}
                onChange={(e) => {
                  const v = Math.max(0, Math.min(bottomPx - 24, Number(e.target.value) || 0));
                  setTopPx(v);
                }}
              />
              <span>px</span>
            </label>
            <label className="sp-num-field">
              <span>底裁</span>
              <input
                type="number"
                min={0}
                max={Math.max(0, meta.height - topPx - 24)}
                step={20}
                value={trimBottomPx}
                onChange={(e) => {
                  const cut = Math.max(0, Math.min(meta.height - topPx - 24, Number(e.target.value) || 0));
                  setBottomPx(meta.height - cut);
                }}
              />
              <span>px</span>
            </label>
            <button
              type="button"
              className="sp-mini-btn"
              onClick={() => topLineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })}
            >
              看顶线
            </button>
            <button
              type="button"
              className="sp-mini-btn"
              onClick={() => bottomLineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })}
            >
              看底线
            </button>
            {isCropped && (
              <button
                type="button"
                className="sp-mini-btn"
                onClick={() => {
                  setTopPx(0);
                  setBottomPx(meta.height);
                }}
              >
                重置裁剪
              </button>
            )}
            <span className="sp-hint-right">拖动图上横线可实时裁掉多余顶栏或页脚</span>
          </div>

          {exported && (
            <div className="sp-success-bar">
              <span className="sp-success-text" title={exported.path ?? undefined}>
                {exported.path
                  ? `✓ ${savedName}${exported.size_bytes ? ` (${formatBytes(exported.size_bytes)})` : ""} · ${exported.width}×${exported.height}`
                  : `✓ 已复制裁剪长图（${exported.width}×${exported.height}）`}
              </span>
              {exported.path && (
                <div className="sp-success-acts">
                  <button
                    type="button"
                    onClick={() => api.revealPath(exported.path!).catch((e) => setError(errText(e)))}
                  >
                    打开目录
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .copyFileEntity(exported.path!)
                        .then(() => flashTip("已重新复制文件"))
                        .catch((e) => setError(errText(e)))
                    }
                  >
                    复制文件
                  </button>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="sp-error-bar" onClick={() => setError("")}>
              {error}
            </div>
          )}

          <footer className="sp-footer">
            <div className="sp-foot-left">
              <button type="button" disabled={busy} title="以裁剪结果创建桌面贴图" onClick={() => doExport("pin")}>
                贴图
              </button>
              <button type="button" disabled={busy} title="识别裁剪区域文字" onClick={() => doExport("ocr")}>
                OCR
              </button>
              <button type="button" disabled={busy} title="翻译裁剪区域文字" onClick={() => doExport("translate")}>
                翻译
              </button>
              {busyAction === "save_as" ? (
                <span className="sp-tip">请在保存对话框中选择保存位置…</span>
              ) : (
                tip && <span className="sp-tip">{tip}</span>
              )}
            </div>

            <div className="sp-foot-right">
              <button type="button" disabled={busy} title="另存为 (Ctrl+Shift+S)" onClick={() => doExport("save_as")}>
                {busyAction === "save_as" ? "等待保存…" : "另存为…"}
              </button>
              <button type="button" disabled={busy} title="快速保存并复制文件 (Ctrl+S)" onClick={() => doExport("save")}>
                保存
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                title="复制图片到剪贴板 (Enter)"
                onClick={() => doExport("copy")}
              >
                {busy ? "处理中…" : "复制图片"}
              </button>
              <button type="button" onClick={closeWin}>
                {exported ? "完成" : "关闭"}
              </button>
            </div>
          </footer>
        </div>
      )}
    </div>
  );
}
