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
  clipboard_error: string | null;
}

type ZoomMode = "fit-width" | "overview" | "actual";

export default function ScrollPreview() {
  const [config, setConfig] = useState<Config | null>(null);
  const [meta, setMeta] = useState<ScrollPreviewMeta | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [zoom, setZoom] = useState<ZoomMode>("fit-width");
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [topPx, setTopPx] = useState(0);
  const [bottomPx, setBottomPx] = useState(0);
  const [leftPx, setLeftPx] = useState(0);
  const [rightPx, setRightPx] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [exported, setExported] = useState<ScrollExportResult | null>(null);
  const [segmentHeight, setSegmentHeight] = useState(4096);
  const [segments, setSegments] = useState<ScrollExportResult[]>([]);
  const [segmentProgress, setSegmentProgress] = useState(0);
  const [error, setError] = useState("");
  const [tip, setTip] = useState("");
  const [ocrText, setOcrText] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgWrapRef = useRef<HTMLDivElement>(null);
  const topLineRef = useRef<HTMLDivElement>(null);
  const bottomLineRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    edge: "top" | "bottom" | "left" | "right";
    startY: number;
    startX: number;
    startScrollTop: number;
    startScrollLeft: number;
    startPx: number;
    pxPerCss: number;
  } | null>(null);
  const tipTimerRef = useRef(0);
  const urlRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const previewIdRef = useRef<number | null>(null);
  const pendingCloseRef = useRef<number | null>(null);
  const loadingMetaRef = useRef(false);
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
    previewIdRef.current = null;
    pendingCloseRef.current = null;
    loadingMetaRef.current = true;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setImgUrl(null);
    setMeta(null);
    setLoadState("loading");
    setBusyAction(null);
    setError("");
    setExported(null);
    setSegments([]);
    setOcrText(null);
    invoke<ScrollPreviewMeta | null>("scroll_preview_get_meta")
      .then(async (m) => {
        if (seq !== loadSeqRef.current) return;
        loadingMetaRef.current = false;
        if (pendingCloseRef.current === seq) {
          pendingCloseRef.current = null;
          void invoke("scroll_preview_close", { id: m?.id ?? null });
          return;
        }
        if (!m) {
          if (urlRef.current) {
            URL.revokeObjectURL(urlRef.current);
            urlRef.current = null;
          }
          setMeta(null);
          setImgUrl(null);
          setLoadState("empty");
          setError("长截图预览数据已失效或已被关闭");
          return;
        }
        previewIdRef.current = m.id;
        setMeta(m);
        setTopPx(0);
        setBottomPx(m.height);
        setLeftPx(0);
        setRightPx(m.width);
        const buf = await invoke<ArrayBuffer>("scroll_preview_get_png", { id: m.id });
        if (seq !== loadSeqRef.current) return;
        const nextUrl = URL.createObjectURL(new Blob([buf], { type: "image/png" }));
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = nextUrl;
        setImgUrl(nextUrl);
      })
      .catch(async (e) => {
        if (seq !== loadSeqRef.current) return;
        if (previewIdRef.current === null) {
          loadingMetaRef.current = true;
          const current = await invoke<number | null>("preview_session_id").catch(() => null);
          if (seq !== loadSeqRef.current) return;
          previewIdRef.current = current;
        }
        loadingMetaRef.current = false;
        if (pendingCloseRef.current === seq) {
          pendingCloseRef.current = null;
          void invoke("scroll_preview_close", { id: previewIdRef.current });
          return;
        }
        setMeta(null);
        setImgUrl(null);
        setLoadState("error");
        setError(errText(e));
      });
  }, []);

  const closeWin = useCallback(() => {
    if (loadingMetaRef.current) pendingCloseRef.current = loadSeqRef.current;
    else void invoke("scroll_preview_close", { id: previewIdRef.current });
  }, []);

  useEffect(() => {
    const loadCfg = () => api.getConfig().then(setConfig).catch(() => {});
    loadCfg();
    loadPreview();
    const unReady = listen("scroll-preview-ready", loadPreview);
    const unClose = listen("scroll-preview-close-requested", closeWin);
    const unCfg = listen("config-changed", loadCfg);
    return () => {
      ++loadSeqRef.current;
      clearTimeout(tipTimerRef.current);
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
      unReady.then((f) => f());
      unClose.then((f) => f());
      unCfg.then((f) => f());
    };
  }, [loadPreview, closeWin]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => {
      setStageSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const doExport = useCallback(
    (action: "copy" | "save" | "save_as" | "pin" | "translate") => {
      if (!meta || busy || loadState !== "ready") return;
      const seq = loadSeqRef.current;
      setBusyAction(action);
      setError("");
      invoke<ScrollExportResult | null>("scroll_preview_export", {
        id: meta.id,
        topPx,
        bottomPx,
        leftPx,
        rightPx,
        action,
      })
        .then((res) => {
          if (!res || seq !== loadSeqRef.current) return;
          if (action === "copy") {
            setExported(res);
            flashTip(`已复制裁剪后的长截图（${res.width}×${res.height}）`);
          } else if (action === "save" || action === "save_as") {
            setExported(res);
            if (res.clipboard_error) setError(`文件已保存，但复制文件失败：${res.clipboard_error}`);
            else flashTip("长截图已保存并复制文件到剪贴板");
          }
        })
        .catch((e) => { if (seq === loadSeqRef.current) setError(errText(e)); })
        .finally(() => { if (seq === loadSeqRef.current) setBusyAction(null); });
    },
    [meta, busy, loadState, topPx, bottomPx, leftPx, rightPx, flashTip],
  );

  const runOcr = async () => {
    if (!meta || busy || loadState !== "ready") return;
    const seq = loadSeqRef.current;
    setBusyAction("ocr");
    setError("");
    setOcrText(null);
    try {
      const text = await invoke<string>("scroll_preview_ocr", { id: meta.id });
      if (seq === loadSeqRef.current) setOcrText(text);
    } catch (e) {
      if (seq === loadSeqRef.current) setError(`本机 Windows OCR 识别失败：${errText(e)}`);
    } finally {
      if (seq === loadSeqRef.current) setBusyAction(null);
    }
  };

  const saveSegments = async () => {
    if (!meta || busy || loadState !== "ready") return;
    const seq = loadSeqRef.current;
    const height = Math.max(1, Math.floor(segmentHeight));
    const total = Math.ceil((bottomPx - topPx) / height);
    const saved: ScrollExportResult[] = [];
    setBusyAction("segments");
    setSegments([]);
    setSegmentProgress(0);
    setError("");
    try {
      for (let top = topPx; top < bottomPx; top += height) {
        if (seq !== loadSeqRef.current) throw new Error("预览已更换，分段保存已停止");
        const result = await invoke<ScrollExportResult | null>("scroll_preview_export", {
          id: meta.id, topPx: top, bottomPx: Math.min(bottomPx, top + height), leftPx, rightPx, action: "save",
        });
        if (!result?.path) throw new Error("未返回保存文件路径");
        saved.push(result);
        if (seq !== loadSeqRef.current) return;
        setSegments([...saved]);
        setSegmentProgress(saved.length);
        if (result.clipboard_error) setError(`分段文件已保存，但复制文件失败：${result.clipboard_error}`);
      }
      flashTip(saved[saved.length - 1]?.clipboard_error
        ? `已保存 ${total} 段，最后一段复制失败`
        : `已保存 ${total} 段，剪贴板为最后一段文件`);
    } catch (e) {
      if (seq === loadSeqRef.current) setError(`分段保存中断，已保存 ${saved.length}/${total} 段：${errText(e)}`);
    } finally {
      if (seq === loadSeqRef.current) setBusyAction(null);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) {
        if (e.key !== "Escape") return;
      }
      if (e.target instanceof Element && e.target.closest("button") && (e.key === "Enter" || e.key === " ")) return;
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

  const startDrag = (edge: "top" | "bottom" | "left" | "right") => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!meta || !imgWrapRef.current) return;
    const rect = imgWrapRef.current.getBoundingClientRect();
    if (rect.height <= 0) return;
    dragRef.current = {
      edge,
      startY: e.clientY,
      startX: e.clientX,
      startScrollTop: stageRef.current?.scrollTop ?? 0,
      startScrollLeft: stageRef.current?.scrollLeft ?? 0,
      startPx: edge === "top" ? topPx : edge === "bottom" ? bottomPx : edge === "left" ? leftPx : rightPx,
      pxPerCss: edge === "left" || edge === "right" ? meta.width / rect.width : meta.height / rect.height,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  };

  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || !meta) return;
    const horizontal = d.edge === "left" || d.edge === "right";
    const scrollDelta = horizontal
      ? (stageRef.current?.scrollLeft ?? 0) - d.startScrollLeft
      : (stageRef.current?.scrollTop ?? 0) - d.startScrollTop;
    const deltaPx = Math.round(((horizontal ? e.clientX - d.startX : e.clientY - d.startY) + scrollDelta) * d.pxPerCss);
    const minH = Math.min(24, meta.height);
    if (d.edge === "top") {
      const next = Math.max(0, Math.min(bottomPx - minH, d.startPx + deltaPx));
      setTopPx(next);
    } else if (d.edge === "bottom") {
      setBottomPx(Math.min(meta.height, Math.max(topPx + minH, d.startPx + deltaPx)));
    } else if (d.edge === "left") {
      setLeftPx(Math.max(0, Math.min(rightPx - Math.min(24, meta.width), d.startPx + deltaPx)));
    } else {
      setRightPx(Math.min(meta.width, Math.max(leftPx + Math.min(24, meta.width), d.startPx + deltaPx)));
    }
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const croppedH = meta ? Math.max(1, bottomPx - topPx) : 0;
  const trimBottomPx = meta ? Math.max(0, meta.height - bottomPx) : 0;
  const isCropped = Boolean(meta && (topPx > 0 || bottomPx < meta.height || leftPx > 0 || rightPx < meta.width));
  const leftPct = meta ? leftPx / meta.width * 100 : 0;
  const rightPct = meta ? (meta.width - rightPx) / meta.width * 100 : 0;
  const topPct = meta && meta.height > 0 ? (topPx / meta.height) * 100 : 0;
  const bottomPct = meta && meta.height > 0 ? ((meta.height - bottomPx) / meta.height) * 100 : 0;
  const savedName = exported?.path?.split(/[\\/]/).pop() ?? "";
  const overviewScale = meta && stageSize.width > 0 && stageSize.height > 0
    ? Math.min(1, Math.max(1, stageSize.width - 2) / meta.width, Math.max(1, stageSize.height - 2) / meta.height)
    : 0;

  return (
    <div className="sp-root">
      <header className="sp-header" data-tauri-drag-region>
        <div className="sp-head-left" data-tauri-drag-region>
          <span className="sp-badge" data-tauri-drag-region>长截图</span>
          <strong data-tauri-drag-region>预览与裁剪</strong>
          {meta && loadState === "ready" && (
            <span className="sp-meta-pill tabular" data-tauri-drag-region>
              {isCropped
                ? `${rightPx - leftPx}×${croppedH}（原图 ${meta.width}×${meta.height}）· ${meta.stitched_frames} 帧`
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
        {meta && imgUrl && loadState === "loading" && <div className="sp-loading">正在渲染长截图预览…</div>}
        {meta && imgUrl ? (
          <div className="sp-img-wrap" ref={imgWrapRef} style={{ visibility: loadState === "ready" ? "visible" : "hidden" }}>
            <img src={imgUrl} alt="长截图预览" draggable={false}
              onLoad={() => { if (urlRef.current === imgUrl) setLoadState("ready"); }}
              onError={() => {
                if (urlRef.current !== imgUrl) return;
                URL.revokeObjectURL(imgUrl);
                urlRef.current = null;
                setImgUrl(null);
                setMeta(null);
                setLoadState("error");
                setError("长截图图片加载失败，请重新加载");
              }}
              style={zoom === "overview" && overviewScale ? { width: meta.width * overviewScale, height: meta.height * overviewScale } : undefined} />

            {/* Top discarded scrim */}
            <div className="sp-scrim sp-scrim-top" style={{ height: `${topPct}%` }} />
            {/* Bottom discarded scrim */}
            <div className="sp-scrim sp-scrim-bottom" style={{ height: `${bottomPct}%` }} />

            <div className="sp-scrim sp-scrim-left" style={{ width: `${leftPct}%` }} />
            <div className="sp-scrim sp-scrim-right" style={{ width: `${rightPct}%` }} />
            {(["left", "right"] as const).map((edge) => (
              <div key={edge} className={`sp-cut-line sp-cut-vertical sp-cut-${edge}`}
                style={edge === "left" ? { left: `${leftPct}%` } : { right: `${rightPct}%` }}
                onPointerDown={startDrag(edge)} onPointerMove={onDragMove}
                onPointerUp={endDrag} onPointerCancel={endDrag}
                title={edge === "left" ? "拖动左裁切线" : "拖动右裁切线"} />
            ))}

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
      {meta && loadState === "ready" && (
        <div className="sp-controls">
          <div className="sp-crop-row">
            <span className="sp-label">四边裁切</span>
            <label className="sp-num-field"><span>左裁</span><input type="number" min={0} max={rightPx - Math.min(24, meta.width)} value={leftPx} onChange={(e) => setLeftPx(Math.max(0, Math.min(rightPx - Math.min(24, meta.width), Math.floor(Number(e.target.value) || 0))))} /><span>px</span></label>
            <label className="sp-num-field"><span>右裁</span><input type="number" min={0} max={meta.width - leftPx - Math.min(24, meta.width)} value={meta.width - rightPx} onChange={(e) => setRightPx(meta.width - Math.max(0, Math.min(meta.width - leftPx - Math.min(24, meta.width), Math.floor(Number(e.target.value) || 0))))} /><span>px</span></label>
            <label className="sp-num-field">
              <span>顶裁</span>
              <input
                type="number"
                min={0}
                max={Math.max(0, bottomPx - 24)}
                step={20}
                value={topPx}
                onChange={(e) => {
                  const v = Math.max(0, Math.min(bottomPx - Math.min(24, meta.height), Math.floor(Number(e.target.value) || 0)));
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
                  const cut = Math.max(0, Math.min(meta.height - topPx - Math.min(24, meta.height), Math.floor(Number(e.target.value) || 0)));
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
                  setLeftPx(0);
                  setRightPx(meta.width);
                }}
              >
                重置裁剪
              </button>
            )}
            <span className="sp-hint-right">拖动图上四边裁切线，或输入像素值</span>
          </div>

          <div className="sp-segments">
            <label>每段高度 <input type="number" min={256} max={65536} step={256} value={segmentHeight} disabled={busy} onChange={(e) => setSegmentHeight(Math.max(256, Math.min(65536, Math.floor(Number(e.target.value) || 256))))} /> px</label>
            <button type="button" disabled={busy || loadState !== "ready"} onClick={() => void saveSegments()}>
              {busyAction === "segments" ? `已保存 ${segmentProgress} 段…` : `分段保存（${Math.ceil(croppedH / segmentHeight)} 段）`}
            </button>
            <span>保存到默认目录，剪贴板为最后一段</span>
          </div>
          {segments.length > 0 && (
            <div className="sp-segment-results" aria-live="polite">
              已保存 {segments.length} 段：{segments.map((segment, index) => (
                <button key={segment.path} type="button" title={segment.path ?? ""} onClick={() => segment.path && api.revealPath(segment.path).catch((e) => setError(errText(e)))}>
                  第 {index + 1} 段
                </button>
              ))}
            </div>
          )}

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

          {ocrText !== null && (
            <section className="sp-ocr-result" aria-label="本机 Windows OCR 识别结果">
              <div className="sp-ocr-head">
                <span>本机 Windows OCR · 整张长截图</span>
                <button type="button" disabled={!ocrText} onClick={() => {
                  api.copyText(ocrText).then(() => flashTip("已复制识别文字"), (e) => setError(errText(e)));
                }}>复制文字</button>
              </div>
              <textarea readOnly aria-label="识别文字预览" value={ocrText} placeholder="未识别到文字" />
            </section>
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
              <button type="button" disabled={busy || loadState !== "ready"} title="使用本机 Windows OCR 识别整张长截图，不受裁剪影响" onClick={() => void runOcr()}>
                {busyAction === "ocr" ? "本机识别中…" : "本机 Windows OCR"}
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
