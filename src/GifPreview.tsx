import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errText, formatBytes, type Config } from "./api";
import { useFonts, useTheme, XIcon } from "./ui";
import "./GifPreview.css";

interface GifPreviewMeta {
  id: number;
  width: number;
  height: number;
  preview_width: number;
  preview_height: number;
  frame_count: number;
  delays_cs: number[];
  total_ms: number;
  fps: number;
}

interface GifEncodeProgress {
  done: number;
  total: number;
}

interface GifExportResult {
  path: string;
  size_bytes: number;
}

function fmtSec(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const m = Math.floor(tenths / 600);
  const rem = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
  return `${m}:${rem}`;
}

function scaledDelayMs(rawCs: number, speedMul: number): number {
  return Math.max(2, Math.min(500, Math.round(rawCs / speedMul))) * 10;
}

export default function GifPreview() {
  const [config, setConfig] = useState<Config | null>(null);
  const [meta, setMeta] = useState<GifPreviewMeta | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [startFrame, setStartFrame] = useState(0);
  const [endFrame, setEndFrame] = useState(0);
  const [maxDim, setMaxDim] = useState<number>(0);
  const [speedMul, setSpeedMul] = useState<number>(1);
  const [quality, setQuality] = useState<"high" | "medium" | "small">("medium");
  const [exportAction, setExportAction] = useState<"save" | "save_as" | null>(null);
  const [progress, setProgress] = useState<GifEncodeProgress | null>(null);
  const [exported, setExported] = useState<GifExportResult | null>(null);
  const [error, setError] = useState("");
  const [tip, setTip] = useState("");
  const exporting = exportAction !== null;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<"start" | "end" | "playhead" | null>(null);
  const frameCacheRef = useRef<Map<number, ImageData>>(new Map());
  const inflightRef = useRef<Map<number, Promise<ImageData | null>>>(new Map());
  const sessionIdRef = useRef<number>(0);
  const tipTimerRef = useRef(0);

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const flashTip = useCallback((msg: string) => {
    setTip(msg);
    clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setTip(""), 2000);
  }, []);

  const loadMeta = useCallback(() => {
    frameCacheRef.current.clear();
    inflightRef.current.clear();
    setLoadState("loading");
    setExported(null);
    setError("");
    setProgress(null);
    invoke<GifPreviewMeta | null>("gif_preview_get_meta")
      .then((m) => {
        if (!m) {
          sessionIdRef.current = 0;
          setMeta(null);
          setLoadState("empty");
          setError("GIF 预览数据已失效或已被关闭");
          return;
        }
        sessionIdRef.current = m.id;
        setMeta(m);
        setFrameIdx(0);
        setStartFrame(0);
        setEndFrame(Math.max(0, m.frame_count - 1));
        setPlaying(true);
        setLoadState("ready");
      })
      .catch((e) => {
        setLoadState("error");
        setError(errText(e));
      });
  }, []);

  useEffect(() => {
    const loadCfg = () => api.getConfig().then(setConfig).catch(() => {});
    loadCfg();
    loadMeta();
    const unReady = listen("gif-preview-ready", loadMeta);
    const unProg = listen<GifEncodeProgress>("gif-encode-progress", ({ payload }) => {
      setProgress(payload);
    });
    const unCfg = listen("config-changed", loadCfg);
    return () => {
      clearTimeout(tipTimerRef.current);
      unReady.then((f) => f());
      unProg.then((f) => f());
      unCfg.then((f) => f());
    };
  }, [loadMeta]);

  const fetchFrame = useCallback(
    (idx: number): Promise<ImageData | null> => {
      if (!meta || idx < 0 || idx >= meta.frame_count) return Promise.resolve(null);
      const cached = frameCacheRef.current.get(idx);
      if (cached) return Promise.resolve(cached);
      const pending = inflightRef.current.get(idx);
      if (pending) return pending;
      const pw = meta.preview_width;
      const ph = meta.preview_height;
      const reqSessionId = meta.id;
      const p = invoke<ArrayBuffer>("gif_preview_get_frame", { index: idx })
        .then((buf) => {
          if (sessionIdRef.current !== reqSessionId) return null;
          const bytes = new Uint8ClampedArray(buf);
          if (bytes.length !== pw * ph * 4) return null;
          const img = new ImageData(bytes, pw, ph);
          frameCacheRef.current.set(idx, img);
          return img;
        })
        .catch(() => null)
        .finally(() => {
          if (sessionIdRef.current === reqSessionId) {
            inflightRef.current.delete(idx);
          }
        });
      inflightRef.current.set(idx, p);
      return p;
    },
    [meta],
  );

  // Draw current frame and prefetch ahead for smooth playback.
  useEffect(() => {
    if (!meta) return;
    let alive = true;
    const canvas = canvasRef.current;
    if (canvas && (canvas.width !== meta.preview_width || canvas.height !== meta.preview_height)) {
      canvas.width = meta.preview_width;
      canvas.height = meta.preview_height;
    }
    void fetchFrame(frameIdx).then((img) => {
      if (!alive || !img || !canvasRef.current) return;
      canvasRef.current.getContext("2d")?.putImageData(img, 0, 0);
    });
    const next1 = frameIdx + 1 > endFrame ? startFrame : frameIdx + 1;
    const next2 = next1 + 1 > endFrame ? startFrame : next1 + 1;
    void fetchFrame(next1);
    void fetchFrame(next2);
    return () => {
      alive = false;
    };
  }, [meta, frameIdx, startFrame, endFrame, fetchFrame]);

  // Playback timer respecting per-frame delays and exported speed clamping.
  useEffect(() => {
    if (!meta || !playing || meta.frame_count <= 1 || endFrame <= startFrame) return;
    const rawCs = meta.delays_cs[frameIdx] ?? Math.round(100 / Math.max(1, meta.fps));
    const waitMs = scaledDelayMs(rawCs, speedMul);
    const timer = window.setTimeout(() => {
      setFrameIdx((cur) => (cur >= endFrame || cur < startFrame ? startFrame : cur + 1));
    }, waitMs);
    return () => clearTimeout(timer);
  }, [meta, playing, frameIdx, startFrame, endFrame, speedMul]);

  useEffect(() => {
    if (frameIdx < startFrame) setFrameIdx(startFrame);
    else if (frameIdx > endFrame) setFrameIdx(endFrame);
  }, [frameIdx, startFrame, endFrame]);

  const closeWin = useCallback(() => {
    if (exporting) {
      void invoke("gif_preview_cancel_encode");
    }
    void invoke("gif_preview_close");
  }, [exporting]);

  const trimmedMs = useMemo(() => {
    if (!meta) return 0;
    let sum = 0;
    for (let i = startFrame; i <= endFrame && i < meta.delays_cs.length; i++) {
      sum += scaledDelayMs(meta.delays_cs[i], speedMul);
    }
    return sum;
  }, [meta, startFrame, endFrame, speedMul]);

  const trimmedCount = meta ? Math.max(1, endFrame - startFrame + 1) : 0;

  const doExport = useCallback(
    (action: "save" | "save_as") => {
      if (!meta || exporting) return;
      setError("");
      setExported(null);
      setExportAction(action);
      setProgress({ done: 0, total: trimmedCount });
      invoke<GifExportResult | null>("gif_preview_export", {
        startFrame,
        endFrame,
        maxDim,
        speedMul,
        quality,
        action,
      })
        .then((res) => {
          if (res) {
            setExported(res);
            flashTip("已保存并复制 GIF 文件到剪贴板");
          }
        })
        .catch((e) => {
          const msg = errText(e);
          if (msg.includes("已取消导出")) {
            flashTip("已取消编码");
          } else {
            setError(msg);
          }
        })
        .finally(() => {
          setExportAction(null);
          setProgress(null);
        });
    },
    [meta, exporting, trimmedCount, startFrame, endFrame, maxDim, speedMul, quality, flashTip],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) {
        if (e.key !== "Escape") return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeWin();
      } else if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === "Enter" && !exporting && meta) {
        e.preventDefault();
        doExport("save");
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && !exporting && meta) {
        e.preventDefault();
        doExport(e.shiftKey ? "save_as" : "save");
      } else if (e.key === "ArrowLeft" && meta) {
        e.preventDefault();
        setPlaying(false);
        setFrameIdx((i) => Math.max(startFrame, i - 1));
      } else if (e.key === "ArrowRight" && meta) {
        e.preventDefault();
        setPlaying(false);
        setFrameIdx((i) => Math.min(endFrame, i + 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeWin, doExport, exporting, meta, startFrame, endFrame]);

  const maxIdx = meta ? Math.max(0, meta.frame_count - 1) : 0;

  const frameFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || maxIdx <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(ratio * maxIdx);
  };

  const onTrackPointerDown = (kind: "start" | "end" | "playhead") => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!meta || maxIdx <= 0) return;
    dragHandleRef.current = kind;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    const idx = frameFromClientX(e.clientX);
    if (kind === "start") {
      const next = Math.min(idx, endFrame);
      setStartFrame(next);
      setFrameIdx(next);
    } else if (kind === "end") {
      const next = Math.max(idx, startFrame);
      setEndFrame(next);
      setFrameIdx(next);
    } else {
      setFrameIdx(Math.max(startFrame, Math.min(endFrame, idx)));
    }
  };

  const onTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const kind = dragHandleRef.current;
    if (!kind || !meta) return;
    const idx = frameFromClientX(e.clientX);
    if (kind === "start") {
      const next = Math.min(idx, endFrame);
      setStartFrame(next);
      setFrameIdx(next);
    } else if (kind === "end") {
      const next = Math.max(idx, startFrame);
      setEndFrame(next);
      setFrameIdx(next);
    } else {
      setFrameIdx(Math.max(startFrame, Math.min(endFrame, idx)));
    }
  };

  const onTrackPointerUp = () => {
    dragHandleRef.current = null;
  };

  const rerecord = () => {
    if (exporting) return;
    void invoke("gif_preview_rerecord").catch((e) => setError(errText(e)));
  };

  const fileName = exported?.path.split(/[\\/]/).pop() ?? "";
  const isTrimmed = Boolean(meta && (startFrame > 0 || endFrame < meta.frame_count - 1));
  const pct = (i: number) => (maxIdx > 0 ? (i / maxIdx) * 100 : 0);

  return (
    <div className="gp-root">
      <header className="gp-header" data-tauri-drag-region>
        <div className="gp-head-left" data-tauri-drag-region>
          <span className="gp-badge" data-tauri-drag-region>GIF</span>
          <strong data-tauri-drag-region>预览与剪辑导出</strong>
          {meta && (
            <span className="gp-meta-pill tabular" data-tauri-drag-region>
              {meta.width}×{meta.height} · {trimmedCount}/{meta.frame_count} 帧 · {fmtSec(trimmedMs)}
            </span>
          )}
        </div>
        <div className="gp-head-right">
          <button type="button" className="gp-head-btn" disabled={exporting} onClick={rerecord}>
            重新录制
          </button>
          <button type="button" className="gp-head-close" title="关闭预览 (Esc)" aria-label="关闭" onClick={closeWin}>
            <XIcon size={13} />
          </button>
        </div>
      </header>

      <div className="gp-stage">
        {meta ? (
          <canvas
            ref={canvasRef}
            className="gp-canvas"
            onClick={() => setPlaying((p) => !p)}
            title={playing ? "点击暂停 (Space)" : "点击播放 (Space)"}
          />
        ) : loadState === "error" || loadState === "empty" ? (
          <div className="gp-state-card">
            <div className="gp-state-title">{loadState === "empty" ? "GIF 预览已失效" : "加载录制画面失败"}</div>
            {error && <div className="gp-state-msg">{error}</div>}
            <div className="gp-state-acts">
              <button type="button" onClick={loadMeta}>重新加载</button>
              <button type="button" className="primary" onClick={closeWin}>关闭窗口 (Esc)</button>
            </div>
          </div>
        ) : (
          <div className="gp-empty">正在加载录制画面…</div>
        )}
      </div>

      {meta && (
        <div className="gp-controls">
          {/* Interactive Dual-Handle Trim Timeline */}
          <div className="gp-timeline-row">
            <button
              type="button"
              className="gp-play-btn"
              title="播放 / 暂停 (Space)"
              onClick={() => setPlaying((p) => !p)}
            >
              {playing ? "暂停" : "播放"}
            </button>
            <button
              type="button"
              className="gp-step-btn"
              title="上一帧 (←)"
              disabled={frameIdx <= startFrame}
              onClick={() => {
                setPlaying(false);
                setFrameIdx((i) => Math.max(startFrame, i - 1));
              }}
            >
              ‹
            </button>
            <button
              type="button"
              className="gp-step-btn"
              title="下一帧 (→)"
              disabled={frameIdx >= endFrame}
              onClick={() => {
                setPlaying(false);
                setFrameIdx((i) => Math.min(endFrame, i + 1));
              }}
            >
              ›
            </button>

            <div
              className="gp-range-bar"
              ref={trackRef}
              onPointerDown={onTrackPointerDown("playhead")}
              onPointerMove={onTrackPointerMove}
              onPointerUp={onTrackPointerUp}
              onPointerCancel={onTrackPointerUp}
            >
              <div className="gp-range-rail" />
              <div
                className="gp-range-selected"
                style={{
                  left: `${pct(startFrame)}%`,
                  width: `${Math.max(1.5, pct(endFrame) - pct(startFrame))}%`,
                }}
              />
              <div
                className="gp-playhead"
                style={{ left: `${pct(frameIdx)}%` }}
              />
              <div
                className="gp-trim-handle gp-handle-start"
                title={`拖动设置起点帧 (#${startFrame + 1})`}
                style={{ left: `${pct(startFrame)}%` }}
                onPointerDown={onTrackPointerDown("start")}
                onPointerMove={onTrackPointerMove}
                onPointerUp={onTrackPointerUp}
                onPointerCancel={onTrackPointerUp}
              />
              <div
                className="gp-trim-handle gp-handle-end"
                title={`拖动设置终点帧 (#${endFrame + 1})`}
                style={{ left: `${pct(endFrame)}%` }}
                onPointerDown={onTrackPointerDown("end")}
                onPointerMove={onTrackPointerMove}
                onPointerUp={onTrackPointerUp}
                onPointerCancel={onTrackPointerUp}
              />
            </div>

            <span className="gp-frame-num tabular">
              {frameIdx + 1} / {meta.frame_count}
            </span>
          </div>

          {/* Compact Trim Quick Actions */}
          <div className="gp-trim-row">
            <span className="gp-label">
              裁剪范围 <b className="tabular">#{startFrame + 1} – #{endFrame + 1}</b>
            </span>
            <button
              type="button"
              className="gp-mini-btn"
              title="将当前帧设为起点"
              onClick={() => setStartFrame(Math.min(frameIdx, endFrame))}
            >
              设当前为起点
            </button>
            <button
              type="button"
              className="gp-mini-btn"
              title="将当前帧设为终点"
              onClick={() => setEndFrame(Math.max(frameIdx, startFrame))}
            >
              设当前为终点
            </button>
            {isTrimmed && (
              <button
                type="button"
                className="gp-mini-btn"
                onClick={() => {
                  setStartFrame(0);
                  setEndFrame(maxIdx);
                }}
              >
                重置裁剪
              </button>
            )}
            <span className="gp-kbd-hints">
              <kbd>Space</kbd> 播放 · <kbd>←/→</kbd> 逐帧 · 拖动两侧竖柄可裁剪
            </span>
          </div>

          {/* Export Options (Segmented Pills) */}
          <div className="gp-opts-row">
            <div className="gp-opt-group">
              <span className="gp-label">尺寸</span>
              <div className="gp-seg">
                {([
                  [0, "原尺寸"],
                  [720, "720p"],
                  [480, "480p"],
                ] as const).map(([v, label]) => (
                  <button
                    key={v}
                    type="button"
                    disabled={exporting}
                    className={maxDim === v ? "active" : undefined}
                    onClick={() => setMaxDim(v)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="gp-opt-group">
              <span className="gp-label">倍速</span>
              <div className="gp-seg">
                {([0.5, 1, 1.5, 2] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    disabled={exporting}
                    className={speedMul === v ? "active" : undefined}
                    onClick={() => setSpeedMul(v)}
                  >
                    {v}×
                  </button>
                ))}
              </div>
            </div>

            <div className="gp-opt-group">
              <span className="gp-label">画质</span>
              <div className="gp-seg">
                {([
                  ["high", "高"],
                  ["medium", "标准"],
                  ["small", "小体积"],
                ] as const).map(([v, label]) => (
                  <button
                    key={v}
                    type="button"
                    disabled={exporting}
                    className={quality === v ? "active" : undefined}
                    onClick={() => setQuality(v)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Progress or Result Feedback */}
          {exporting && progress && (
            <div className="gp-progress-bar">
              <div className="gp-progress-track">
                <div
                  className="gp-progress-fill"
                  style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }}
                />
              </div>
              <span className="tabular">
                {exportAction === "save_as" && progress.done >= progress.total
                  ? "编码完成，请在保存对话框中选择位置…"
                  : `编码中 ${progress.done} / ${progress.total} 帧`}
              </span>
              {!(exportAction === "save_as" && progress.done >= progress.total) && (
                <button type="button" onClick={() => void invoke("gif_preview_cancel_encode")}>
                  取消编码
                </button>
              )}
            </div>
          )}

          {exported && !exporting && (
            <div className="gp-success-bar">
              <span className="gp-success-text" title={exported.path}>
                ✓ {fileName} ({formatBytes(exported.size_bytes)}) · 已复制文件到剪贴板
              </span>
              <div className="gp-success-acts">
                <button type="button" onClick={() => api.revealPath(exported.path).catch((e) => setError(errText(e)))}>
                  打开目录
                </button>
                <button
                  type="button"
                  onClick={() =>
                    api
                      .copyFileEntity(exported.path)
                      .then(() => flashTip("已重新复制 GIF 文件"))
                      .catch((e) => {
          const msg = errText(e);
          if (msg.includes("已取消导出")) {
            flashTip("已取消编码");
          } else {
            setError(msg);
          }
        })
                  }
                >
                  再次复制
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="gp-error-bar" onClick={() => setError("")}>
              {error}
            </div>
          )}

          {/* Footer Export Buttons */}
          <footer className="gp-footer">
            <span className="gp-tip">{tip || "保存后自动复制文件到剪贴板，可直接粘贴到聊天或文档"}</span>
            <div className="gp-foot-btns">
              <button type="button" disabled={exporting} onClick={() => doExport("save_as")}>
                另存为…
              </button>
              <button
                type="button"
                className="primary"
                disabled={exporting}
                title="保存并复制 GIF 文件 (Enter)"
                onClick={() => doExport("save")}
              >
                {exporting ? "编码中…" : "保存并复制"}
              </button>
              <button type="button" onClick={closeWin}>
                {exported ? "完成关闭" : "丢弃"}
              </button>
            </div>
          </footer>
        </div>
      )}
    </div>
  );
}
