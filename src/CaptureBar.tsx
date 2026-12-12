import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, type Config } from "./api";
import {
  CheckIcon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  useFonts,
  useTheme,
  VideoIcon,
  XIcon,
} from "./ui";
import "./CaptureBar.css";

interface LiveState {
  id: number;
  kind: "scroll" | "gif";
  phase: "ready" | "countdown" | "recording" | "paused";
  width: number;
  height: number;
  frames: number;
  skipped_frames: number;
  scroll_problem_y: number | null;
  can_undo: boolean;
  elapsed_ms: number;
  fps: number;
  paused: boolean;
  auto_scroll: boolean;
  scroll_dir: number;
  encoding: boolean;
  countdown: number;
  countdown_secs: number;
  capture_cursor: boolean;
  countdown_enabled: boolean;
  hotkey: string;
  approx_mb: number;
  hint: string;
  error: string | null;
}

const FPS_CYCLE = [8, 12, 15, 20];

function fmtTime(ms: number): string {
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export default function CaptureBar() {
  const [config, setConfig] = useState<Config | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const stateRef = useRef<LiveState | null>(null);
  const busyRef = useRef(false);
  stateRef.current = state;
  busyRef.current = busy;

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  useEffect(() => {
    const loadCfg = () => {
      api.getConfig().then(setConfig).catch(() => {});
    };
    loadCfg();
    const unCfg = listen("config-changed", loadCfg);
    return () => {
      unCfg.then((f) => f());
    };
  }, []);

  // Subscribe once without tearing down on state changes.
  useEffect(() => {
    let alive = true;
    let retryTimer = 0;
    const fetchState = (allowRetry: boolean) => {
      invoke<LiveState | null>("live_get_state")
        .then((st) => {
          if (!alive) return;
          if (st) {
            setState(st);
          } else if (allowRetry) {
            retryTimer = window.setTimeout(() => fetchState(false), 250);
          } else if (!stateRef.current) {
            void invoke("live_cancel");
          }
        })
        .catch(() => {
          if (!alive) return;
          if (allowRetry) {
            retryTimer = window.setTimeout(() => fetchState(false), 250);
          } else if (!stateRef.current) {
            void invoke("live_cancel");
          }
        });
    };
    fetchState(true);
    const un = listen<LiveState>("capture-live-state", ({ payload }) => {
      if (alive) {
        setState(payload);
        if (payload.error) setLocalError(payload.error);
      }
    });
    const onKey = (e: KeyboardEvent) => {
      const cur = stateRef.current;
      if (e.key === "Escape") {
        e.preventDefault();
        if (!cur?.encoding) void invoke("live_cancel");
        return;
      }
      if (!cur) return;
      if (e.key === "Enter" && e.target instanceof HTMLButtonElement) return;
      if (e.key === "Enter" && !busyRef.current && !cur.encoding) {
        e.preventDefault();
        if (cur.kind === "gif") {
          if (cur.phase === "ready") {
            void invoke("live_gif_begin").catch((err) => setLocalError(String(err)));
          } else if (cur.phase === "recording" || cur.phase === "paused") {
            setBusy(true);
            void invoke("live_gif_stop_to_preview")
              .catch((err) => setLocalError(String(err)))
              .finally(() => setBusy(false));
          }
        } else {
          setBusy(true);
          void invoke("live_scroll_stop_to_preview")
            .catch((err) => setLocalError(String(err)))
            .finally(() => setBusy(false));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      clearTimeout(retryTimer);
      un.then((f) => f());
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const finishScroll = (action: string) => {
    if (busy || state?.encoding) return;
    setLocalError("");
    setBusy(true);
    invoke("live_finish", { action })
      .catch((e) => setLocalError(String(e)))
      .finally(() => setBusy(false));
  };

  const stopScrollToPreview = () => {
    if (busy || state?.encoding) return;
    setLocalError("");
    setBusy(true);
    invoke("live_scroll_stop_to_preview")
      .catch((e) => setLocalError(String(e)))
      .finally(() => setBusy(false));
  };

  const undoScroll = () => {
    if (busy || state?.encoding || !state?.can_undo) return;
    setLocalError("");
    setBusy(true);
    invoke<LiveState>("live_scroll_undo")
      .then(setState)
      .catch((e) => setLocalError(String(e)))
      .finally(() => setBusy(false));
  };

  const stopGifToPreview = () => {
    if (busy || state?.encoding) return;
    setLocalError("");
    setBusy(true);
    invoke("live_gif_stop_to_preview")
      .catch((e) => setLocalError(String(e)))
      .finally(() => setBusy(false));
  };

  const cancel = () => {
    if (state?.encoding) return;
    void invoke("live_cancel");
  };

  const disabled = busy || Boolean(state?.encoding);

  if (!state) {
    return (
      <div className="cb-bar" data-tauri-drag-region>
        <div className="cb-main" data-tauri-drag-region>
          <span className="cb-meta" data-tauri-drag-region>准备中…</span>
          <div className="cb-btns">
            <button type="button" className="danger" title="取消 (Esc)" onClick={cancel}>
              <XIcon size={12.5} />
              <span>取消</span>
            </button>
          </div>
        </div>
        <div className="cb-guide" data-tauri-drag-region>
          <span className="cb-guide-left" data-tauri-drag-region>正在初始化控制条…</span>
          <span className="cb-guide-right" data-tauri-drag-region>按 Esc 可随时取消</span>
        </div>
      </div>
    );
  }

  const nextFps = FPS_CYCLE[(FPS_CYCLE.indexOf(state.fps) + 1) % FPS_CYCLE.length];
  const errMsg = localError || state.error || "";
  const hk = state.hotkey?.trim() || "";

  const dotClass =
    state.kind === "scroll"
      ? "green"
      : state.phase === "ready"
        ? "cyan"
        : state.phase === "countdown" || state.phase === "paused"
          ? "amber"
          : "red";

  const isLimitPaused = state.kind === "gif" && state.phase === "paused" && state.hint.includes("上限");
  const isScrollWarning = state.kind === "scroll" &&
    (state.hint.includes("底部") || state.hint.includes("顶部") || state.hint.includes("最大") || state.hint.includes("无法匹配"));

  const isScrollAutoPaused =
    state.kind === "scroll" &&
    !state.auto_scroll &&
    (state.hint.includes("暂停自动滚动") || state.hint.includes("已停止自动滚动") || state.hint.includes("撤销") || state.scroll_problem_y != null);

  const scrollUp = state.scroll_dir < 0;
  const remainingFrames = Math.max(0, Math.min(600 - state.frames, Math.floor((512 - state.approx_mb) * 1024 * 1024 / Math.max(1, state.width * state.height * 4))));
  const remainingSeconds = Math.floor(remainingFrames / Math.max(1, state.fps));
  const skipped = state.skipped_frames > 0 ? ` · 跳过 ${state.skipped_frames} 帧` : "";
  const budget = `剩余约 ${remainingFrames} 帧 / ${remainingSeconds} 秒${skipped} · 内存 ${state.approx_mb.toFixed(0)}/512 MB（静止画面可更久）`;
  const scrollHint = state.scroll_problem_y != null
    ? `位置约 ${state.scroll_problem_y} px · ${state.hint}`
    : state.hint;
  const isResourceWarning = state.kind === "gif" && state.phase === "recording" && remainingSeconds <= 10;
  const isScrollSizeWarning = state.kind === "scroll" && state.height >= 18_000;
  const isWarnGuide = isLimitPaused || isScrollWarning || isResourceWarning || isScrollSizeWarning;

  const guideLeft = errMsg
    ? errMsg
    : state.encoding
      ? state.hint || "正在处理导出，请稍候…"
      : isLimitPaused || isScrollWarning || isScrollAutoPaused
        ? state.kind === "scroll" ? scrollHint : `${state.hint}${skipped}`
        : isResourceWarning
          ? `即将达到录制上限 · ${budget}`
        : isScrollSizeWarning
          ? `长图高度 ${state.height} / 20000 px，即将达到拼接上限 · 可完成预览或直接保存`
        : state.kind === "scroll"
          ? state.auto_scroll
            ? `自动${scrollUp ? "向上" : "向下"}滚动拼接中 · 移动鼠标、点击任意处或点「停止滚动」可停下`
            : "限高 20000 px；动画、固定栏或滚动过快可能无法拼接。可手动滚动或自动滚动"
          : state.phase === "ready"
            ? `最长边录制前缩至 1280 px · 上限 600 帧 / 512 MB · ${budget}`
            : state.phase === "countdown"
              ? "倒计时中：请准备好目标窗口，马上开始录制"
              : state.paused
                ? `已暂停 · ${budget}`
                : budget;

  const guideRight =
    state.kind === "scroll"
      ? "点「完成并预览」结束 · Esc 取消"
      : state.phase === "ready" || state.phase === "countdown"
        ? "Esc 取消 · 可拖动左侧挪位"
        : "拖动左侧可挪开控制条";

  const stopTip = hk
    ? `结束录制并进入预览剪辑 (${hk})`
    : "结束录制并进入预览剪辑";

  return (
    <div className="cb-bar" data-tauri-drag-region>
      <div className="cb-main" data-tauri-drag-region>
        <div className="cb-left" title="按住此处可拖动控制条位置" data-tauri-drag-region>
          <span className={`cb-dot ${dotClass}`} data-tauri-drag-region />
          {state.encoding ? (
            <span className="cb-meta" data-tauri-drag-region>
              <strong>处理中</strong> {state.hint || "请稍候…"}
            </span>
          ) : state.kind === "scroll" ? (
            <span className="cb-meta tabular" data-tauri-drag-region>
              <strong>长截图</strong> {state.width}×{state.height} · {state.frames} 帧
            </span>
          ) : state.phase === "ready" ? (
            <span className="cb-meta tabular" data-tauri-drag-region>
              <strong>GIF 准备</strong> {state.width}×{state.height}
            </span>
          ) : state.phase === "countdown" ? (
            <span className="cb-meta cb-countdown" data-tauri-drag-region>
              <strong>{state.countdown}</strong> 秒后开始录制…
            </span>
          ) : (
            <span className="cb-meta tabular" data-tauri-drag-region>
              <strong>{state.paused ? "已暂停" : "录制中"}</strong> {fmtTime(state.elapsed_ms)} · {state.frames} 帧
            </span>
          )}
        </div>

        <div className="cb-btns">
          {state.kind === "scroll" ? (
            <>
              <button
                type="button"
                disabled={disabled}
                title={scrollUp ? "当前自动滚动方向：向上（点击切换为向下）" : "当前自动滚动方向：向下（点击切换为向上）"}
                onClick={() => void invoke("live_set_scroll_dir", { dir: scrollUp ? 1 : -1 })}
              >
                {scrollUp ? "↑ 上滚" : "↓ 下滚"}
              </button>
              <button
                type="button"
                disabled={disabled}
                className={state.auto_scroll ? "active" : undefined}
                title={scrollUp ? "自动在绿框内向上滚轮拼接，到顶自动停止" : "自动在绿框内向下滚轮拼接，到底自动停止"}
                onClick={() => void invoke("live_toggle_auto_scroll")}
              >
                {state.auto_scroll ? "停止滚动" : isScrollWarning ? "重试滚动" : "自动滚动"}
              </button>
              <button type="button" disabled={disabled || !state.can_undo} title="撤销最后一次拼接" onClick={undoScroll}>
                撤销
              </button>
              <button type="button" disabled={disabled} title="结束拼接并直接复制到剪贴板" onClick={() => finishScroll("copy")}>
                复制
              </button>
              <button type="button" disabled={disabled} title="结束拼接并直接保存到图片目录" onClick={() => finishScroll("save")}>
                保存
              </button>
              <button
                type="button"
                disabled={disabled}
                className="primary"
                title="结束滚动拼接并进入预览与上下裁剪窗口"
                onClick={stopScrollToPreview}
              >
                <CheckIcon size={13} />
                <span>完成并预览</span>
              </button>
            </>
          ) : state.phase === "ready" ? (
            <>
              <button
                type="button"
                disabled={disabled}
                title="切换录制帧率 (8 / 12 / 15 / 20 fps)"
                onClick={() => void invoke("live_gif_set_options", { fps: nextFps })}
              >
                {state.fps}fps
              </button>
              <button
                type="button"
                disabled={disabled}
                className={state.capture_cursor ? "active" : undefined}
                title="录制时是否包含鼠标光标"
                onClick={() =>
                  void invoke("live_gif_set_options", { captureCursor: !state.capture_cursor })
                }
              >
                {state.capture_cursor ? "光标:开" : "光标:关"}
              </button>
              <button
                type="button"
                disabled={disabled}
                className={state.countdown_enabled ? "active" : undefined}
                title={`开始前 ${state.countdown_secs} 秒倒计时，可在设置中调整`}
                onClick={() =>
                  void invoke("live_gif_set_options", { countdownEnabled: !state.countdown_enabled })
                }
              >
                {state.countdown_enabled ? `${state.countdown_secs}秒倒计时` : "立即开录"}
              </button>
              <button
                type="button"
                disabled={disabled}
                title="重新框选录制区域"
                onClick={() => void invoke("live_gif_reselect")}
              >
                重选
              </button>
              <button
                type="button"
                disabled={disabled}
                className="rec"
                title={hk ? `开始录制 (${hk})` : "开始录制"}
                onClick={() => void invoke("live_gif_begin").catch((e) => setLocalError(String(e)))}
              >
                <VideoIcon size={13} />
                <span>开始录制</span>
              </button>
            </>
          ) : state.phase === "countdown" ? (
            <button type="button" onClick={cancel}>
              取消倒计时
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={disabled}
                className={state.paused ? "active" : undefined}
                title={state.paused ? "继续录制" : "暂停录制"}
                onClick={() => void invoke("live_toggle_pause")}
              >
                {state.paused ? <PlayIcon size={12.5} /> : <PauseIcon size={12.5} />}
                <span>{state.paused ? "继续" : "暂停"}</span>
              </button>
              <button
                type="button"
                disabled={disabled}
                className={state.capture_cursor ? "active" : undefined}
                title="切换录制时是否捕获鼠标光标"
                onClick={() =>
                  void invoke("live_gif_set_options", { captureCursor: !state.capture_cursor })
                }
              >
                {state.capture_cursor ? "光标:开" : "光标:关"}
              </button>
              <button
                type="button"
                disabled={disabled}
                title="切换录制帧率"
                onClick={() => void invoke("live_set_fps", { fps: nextFps })}
              >
                {state.fps}fps
              </button>
              <button
                type="button"
                disabled={disabled || state.frames === 0}
                className="rec"
                title={stopTip}
                onClick={stopGifToPreview}
              >
                <StopIcon size={11.5} />
                <span>结束录制</span>
              </button>
            </>
          )}
          {state.phase !== "countdown" && (
            <button
              type="button"
              disabled={Boolean(state.encoding)}
              className="danger"
              title={state.kind === "scroll" ? "取消长截图 (Esc)" : "放弃本次录制 (Esc)"}
              aria-label="取消"
              onClick={cancel}
            >
              <XIcon size={12.5} />
              <span>取消</span>
            </button>
          )}
        </div>
      </div>

      <div
        className={`cb-guide${errMsg ? " err" : isWarnGuide ? " warn" : ""}`}
        data-tauri-drag-region={errMsg ? undefined : true}
        onClick={errMsg ? () => setLocalError("") : undefined}
        title={errMsg ? `${errMsg}（点击关闭提示）` : undefined}
      >
        <span className="cb-guide-left" title={guideLeft} data-tauri-drag-region={errMsg ? undefined : true}>
          {guideLeft}
        </span>
        {!errMsg && !isWarnGuide && !isScrollAutoPaused && (state.kind === "scroll" || state.phase === "countdown") && (
          <span className="cb-guide-right" data-tauri-drag-region>
            {guideRight}
          </span>
        )}
      </div>
    </div>
  );
}
