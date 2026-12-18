import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { AI_MODES, errText } from "./api";
import type { Config } from "./api";
import { ChevronDownIcon, RefreshIcon, StopIcon } from "./ui";
import "./AiTranslation.css";

type TranslationMeta = {
  id: string; service: string; model: string; elapsed_ms: number;
  prompt_tokens: number | null; completion_tokens: number | null; total_tokens: number | null; complete: boolean;
};
type AiState = { key: string; text: string; loading: boolean; error: string; complete: boolean; meta: TranslationMeta | null };
type CachedTranslation = { text: string; meta: TranslationMeta | null };
const cache = new Map<string, CachedTranslation>();

/** Shared streaming state for a single AI translation surface. */
export function useAiTranslation(config: Config | null, source: string, target: string, enabled: boolean, refresh = 0) {
  const [mode, setMode] = useState("smart");
  const [trigger, setTrigger] = useState<"auto" | "manual">("auto");
  const [state, setState] = useState<AiState>({ key: "", text: "", loading: false, error: "", complete: false, meta: null });
  const request = useRef(0);
  const cancelRef = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!config) return;
    setMode(config.ai_mode || "smart");
    setTrigger(config.ai_trigger === "manual" ? "manual" : "auto");
  }, [config?.ai_mode, config?.ai_trigger, refresh]);

  const provider = config?.ai_providers?.find((p) => p.id === config.ai_translate_provider);
  const key = JSON.stringify([source, target, mode, config?.ai_custom_prompt, provider?.id, provider?.base_url, provider?.model]);
  // A credential change invalidates cached results without putting secrets in cache keys.
  useEffect(() => { cache.clear(); }, [provider?.api_key]);
  const stop = useCallback(() => {
    request.current++;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  const run = useCallback((force = true) => {
    stop();
    if (!enabled || !source.trim()) return;
    const cached = force ? undefined : cache.get(key);
    if (cached !== undefined) {
      setState({ key, ...cached, loading: false, error: "", complete: true });
      return;
    }
    const seq = request.current;
    const id = crypto.randomUUID();
    let cancelled = false;
    let running = false;
    setState({ key, text: "", loading: true, error: "", complete: false, meta: null });
    cancelRef.current = () => {
      cancelled = true;
      if (running) void invoke("ai_cancel", { requestId: id }).catch(() => {});
    };
    void (async () => {
      const unlisten: Array<() => void> = [];
      let meta: TranslationMeta | null = null;
      try {
        const window = getCurrentWebviewWindow();
        unlisten.push(await window.listen<{ id: string; delta: string }>("ai-translation", ({ payload }) => {
          if (!cancelled && payload.id === id && request.current === seq) {
            setState((s) => s.key === key ? { ...s, text: s.text + payload.delta } : s);
          }
        }));
        if (cancelled) return;
        unlisten.push(await window.listen<TranslationMeta>("ai-translation-meta", ({ payload }) => {
          if (!cancelled && payload.id === id && request.current === seq) {
            meta = payload;
            setState((s) => s.key === key ? { ...s, meta: payload } : s);
          }
        }));
        if (cancelled) return;
        running = true;
        const text = await invoke<string>("ai_translate", { requestId: id, text: source, target, mode });
        if (request.current !== seq || cancelled) return;
        const cachedResult = { text, meta };
        cache.set(key, cachedResult);
        if (cache.size > 100) cache.delete(cache.keys().next().value!);
        setState((s) => ({ key, text, loading: false, error: "", complete: true, meta: meta ?? (s.key === key ? s.meta : null) }));
      } catch (error) {
        if (request.current !== seq || cancelled) return;
        setState((s) => ({ key, text: s.key === key ? s.text : "", loading: false, error: errText(error), complete: false, meta: meta ?? (s.key === key ? s.meta : null) }));
      } finally {
        running = false;
        unlisten.forEach((fn) => fn());
        if (request.current === seq) cancelRef.current = null;
      }
    })();
  }, [enabled, source, target, mode, key, stop]);

  useEffect(() => {
    stop();
    setState({ key, text: "", loading: false, error: "", complete: false, meta: null });
    if (enabled && source.trim() && trigger === "auto") timer.current = setTimeout(() => run(false), 400);
    return stop;
  }, [key, enabled, trigger, run, stop, refresh, provider?.api_key]);

  const cancel = useCallback(() => {
    stop();
    setState((s) => ({ ...s, loading: false }));
  }, [stop]);

  return { mode, setMode, trigger, setTrigger, text: state.key === key ? state.text : "", complete: state.key === key && state.complete, loading: state.key === key && state.loading, error: state.key === key ? state.error : "", meta: state.key === key ? state.meta : null, run, cancel };
}

export function AiTranslationHeaderControls({ ai }: { ai: ReturnType<typeof useAiTranslation> }) {
  const retry = Boolean(ai.error || (ai.text && !ai.complete));
  return (
    <div className="ai-head-controls" onClick={(e) => e.stopPropagation()}>
      <label className="ai-mode-wrap" title="仅影响当前窗口的 AI 翻译模式，不会更改默认设置">
        <select
          className="ai-mode-select"
          aria-label="AI 翻译模式（当前窗口）"
          value={ai.mode}
          onChange={(e) => ai.setMode(e.target.value)}
        >
          {Object.entries(AI_MODES).map(([id, label]) => (
            <option key={id} value={id}>{label}</option>
          ))}
        </select>
        <span className="ai-mode-chev">
          <ChevronDownIcon size={10.5} />
        </span>
      </label>
      {ai.loading ? (
        <button
          type="button"
          className="trp-mini-act ai-stop-btn"
          title="停止生成"
          aria-label="停止"
          onClick={ai.cancel}
        >
          <StopIcon size={11.5} />
        </button>
      ) : (
        <button
          type="button"
          className="trp-mini-act ai-run-btn"
          title={retry ? "重新翻译" : "重新生成"}
          aria-label={retry ? "重新翻译" : "翻译"}
          onClick={() => ai.run()}
        >
          <RefreshIcon size={12} />
        </button>
      )}
    </div>
  );
}

export function AiTranslationFooterMeta({ ai }: { ai: ReturnType<typeof useAiTranslation> }) {
  const meta = ai.meta;
  const partial = !ai.loading && Boolean(ai.text) && !ai.complete;
  const streaming = ai.loading && Boolean(ai.text);
  if (!partial && !streaming && !meta) return null;

  const elapsed = meta
    ? (meta.elapsed_ms < 1000 ? `${meta.elapsed_ms}ms` : `${(meta.elapsed_ms / 1000).toFixed(1)}s`)
    : "";
  const totalTokens = meta
    ? (meta.total_tokens ??
      (meta.prompt_tokens != null && meta.completion_tokens != null
        ? meta.prompt_tokens + meta.completion_tokens
        : null))
    : null;
  const summary = meta
    ? [elapsed, totalTokens != null && `${totalTokens} tok`, !meta.complete && !partial && "未完成"]
      .filter(Boolean)
      .join(" · ")
    : "";
  const detail = meta
    ? [
      meta.service,
      meta.model,
      `${(meta.elapsed_ms / 1000).toFixed(2)} 秒`,
      meta.prompt_tokens != null && `输入 ${meta.prompt_tokens}`,
      meta.completion_tokens != null && `输出 ${meta.completion_tokens}`,
      meta.total_tokens != null && `总计 ${meta.total_tokens}`,
      !meta.complete && "未完成",
    ]
      .filter(Boolean)
      .join(" · ")
    : "";

  return (
    <div className="ai-translation-foot" onClick={(e) => e.stopPropagation()}>
      <div className="ai-foot-status">
        {streaming && <span className="ai-streaming-tag">生成中…</span>}
        {partial && (
          <>
            <span className="ai-partial-tag">译文未完成</span>
            <button type="button" className="ai-inline-retry" onClick={() => ai.run()}>
              重新翻译
            </button>
          </>
        )}
      </div>
      {summary && (
        <span className="ai-meta-summary tabular" title={detail}>
          {summary}
        </span>
      )}
    </div>
  );
}
