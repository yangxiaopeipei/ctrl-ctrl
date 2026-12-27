import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { AI_MODES, aiEngineIdFromProviderKey, errText, resolveAiEngine } from "./api";
import type { Config } from "./api";
import { ChevronDownIcon, RefreshIcon, StopIcon } from "./ui";
import "./AiTranslation.css";

export type TranslationMeta = {
  id: string;
  service: string;
  model: string;
  elapsed_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  complete: boolean;
};

type AiState = {
  key: string;
  text: string;
  loading: boolean;
  error: string;
  complete: boolean;
  meta: TranslationMeta | null;
};

type CachedTranslation = { text: string; meta: TranslationMeta | null };
type JobState = { seq: number; cancel: (() => void) | null; timer: ReturnType<typeof setTimeout> | null };
type EngineDescriptor = {
  engineKey: string;
  engineId: string;
  mode: string;
  cacheKey: string;
};

export interface AiEngineControl {
  engineKey: string;
  mode: string;
  setMode: (mode: string) => void;
  text: string;
  complete: boolean;
  loading: boolean;
  error: string;
  meta: TranslationMeta | null;
  run: (force?: boolean) => void;
  cancel: () => void;
}

const cache = new Map<string, CachedTranslation>();

/** Shared streaming state supporting multiple concurrent AI translation engines. */
export function useAiTranslations(
  config: Config | null,
  engineKeys: string[],
  source: string,
  target: string,
  refresh = 0,
) {
  const [trigger, setTrigger] = useState<"auto" | "manual">("auto");
  const [modeOverrides, setModeOverrides] = useState<Record<string, string>>({});
  const [states, setStates] = useState<Record<string, AiState>>({});

  const jobsRef = useRef<Map<string, JobState>>(new Map());
  const prevKeysRef = useRef<Map<string, string>>(new Map());
  const prevTriggerRef = useRef<"auto" | "manual">("auto");
  const prevRefreshRef = useRef(refresh);

  useEffect(() => {
    if (!config) return;
    setTrigger(config.ai_trigger === "manual" ? "manual" : "auto");
  }, [config?.ai_trigger, refresh]);

  useEffect(() => {
    setModeOverrides({});
  }, [refresh]);

  // A credential change invalidates cached results without putting secrets in cache keys.
  const secretSignature = (config?.ai_providers ?? []).map((p) => `${p.id}:${p.api_key}`).join("\u0000");
  const prevSecretRef = useRef(secretSignature);
  const [secretVersion, setSecretVersion] = useState(0);
  useEffect(() => {
    if (prevSecretRef.current !== secretSignature) {
      prevSecretRef.current = secretSignature;
      cache.clear();
      setSecretVersion((v) => v + 1);
    }
  }, [secretSignature]);

  const descriptors = useMemo(() => {
    const map = new Map<string, EngineDescriptor>();
    for (const engineKey of engineKeys) {
      const resolved = resolveAiEngine(engineKey, config);
      const mode = modeOverrides[engineKey] ?? resolved.effectiveMode;
      const engineId = resolved.engine?.id ?? aiEngineIdFromProviderKey(engineKey) ?? "";
      const cacheKey = JSON.stringify([
        source,
        target,
        mode,
        resolved.systemPrompt,
        resolved.customPrompt,
        engineId,
        resolved.provider?.id ?? "",
        resolved.provider?.base_url ?? "",
        resolved.effectiveModel,
        secretVersion,
      ]);
      map.set(engineKey, { engineKey, engineId, mode, cacheKey });
    }
    return map;
  }, [config, engineKeys, source, target, modeOverrides, secretVersion]);

  const descriptorsRef = useRef(descriptors);
  descriptorsRef.current = descriptors;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const targetRef = useRef(target);
  targetRef.current = target;

  const stopJob = useCallback((engineKey: string) => {
    const job = jobsRef.current.get(engineKey);
    if (!job) return;
    job.seq++;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    job.cancel?.();
    job.cancel = null;
  }, []);

  const stopAllJobs = useCallback(() => {
    for (const key of Array.from(jobsRef.current.keys())) {
      stopJob(key);
    }
  }, [stopJob]);

  useEffect(() => stopAllJobs, [stopAllJobs]);

  const runOne = useCallback(
    (engineKey: string, force = true) => {
      stopJob(engineKey);
      const desc = descriptorsRef.current.get(engineKey);
      const currentSource = sourceRef.current;
      const currentTarget = targetRef.current;
      if (!desc || !currentSource.trim()) return;

      const cached = force ? undefined : cache.get(desc.cacheKey);
      if (cached !== undefined) {
        setStates((prev) => ({
          ...prev,
          [engineKey]: { key: desc.cacheKey, ...cached, loading: false, error: "", complete: true },
        }));
        return;
      }

      let job = jobsRef.current.get(engineKey);
      if (!job) {
        job = { seq: 0, cancel: null, timer: null };
        jobsRef.current.set(engineKey, job);
      }
      const seq = ++job.seq;
      const id = crypto.randomUUID();
      let cancelled = false;
      let running = false;

      setStates((prev) => ({
        ...prev,
        [engineKey]: { key: desc.cacheKey, text: "", loading: true, error: "", complete: false, meta: null },
      }));

      job.cancel = () => {
        cancelled = true;
        if (running) void invoke("ai_cancel", { requestId: id }).catch(() => {});
      };

      void (async () => {
        const unlisten: Array<() => void> = [];
        let meta: TranslationMeta | null = null;
        try {
          const win = getCurrentWebviewWindow();
          unlisten.push(
            await win.listen<{ id: string; delta: string }>("ai-translation", ({ payload }) => {
              if (!cancelled && payload.id === id && jobsRef.current.get(engineKey)?.seq === seq) {
                setStates((prev) => {
                  const cur = prev[engineKey];
                  if (!cur || cur.key !== desc.cacheKey) return prev;
                  return { ...prev, [engineKey]: { ...cur, text: cur.text + payload.delta } };
                });
              }
            }),
          );
          if (cancelled) return;
          unlisten.push(
            await win.listen<TranslationMeta>("ai-translation-meta", ({ payload }) => {
              if (!cancelled && payload.id === id && jobsRef.current.get(engineKey)?.seq === seq) {
                meta = payload;
                setStates((prev) => {
                  const cur = prev[engineKey];
                  if (!cur || cur.key !== desc.cacheKey) return prev;
                  return { ...prev, [engineKey]: { ...cur, meta: payload } };
                });
              }
            }),
          );
          if (cancelled) return;
          running = true;
          const text = await invoke<string>("ai_translate", {
            requestId: id,
            text: currentSource,
            target: currentTarget,
            mode: desc.mode,
            engineId: desc.engineId || null,
          });
          if (jobsRef.current.get(engineKey)?.seq !== seq || cancelled) return;
          const cachedResult = { text, meta };
          cache.set(desc.cacheKey, cachedResult);
          if (cache.size > 100) cache.delete(cache.keys().next().value!);
          setStates((prev) => {
            const cur = prev[engineKey];
            return {
              ...prev,
              [engineKey]: {
                key: desc.cacheKey,
                text,
                loading: false,
                error: "",
                complete: true,
                meta: meta ?? (cur?.key === desc.cacheKey ? cur.meta : null),
              },
            };
          });
        } catch (error) {
          if (jobsRef.current.get(engineKey)?.seq !== seq || cancelled) return;
          setStates((prev) => {
            const cur = prev[engineKey];
            return {
              ...prev,
              [engineKey]: {
                key: desc.cacheKey,
                text: cur?.key === desc.cacheKey ? cur.text : "",
                loading: false,
                error: errText(error),
                complete: false,
                meta: meta ?? (cur?.key === desc.cacheKey ? cur.meta : null),
              },
            };
          });
        } finally {
          running = false;
          unlisten.forEach((fn) => fn());
          const currentJob = jobsRef.current.get(engineKey);
          if (currentJob && currentJob.seq === seq) currentJob.cancel = null;
        }
      })();
    },
    [stopJob],
  );

  useEffect(() => {
    const triggerChanged = prevTriggerRef.current !== trigger;
    const refreshChanged = prevRefreshRef.current !== refresh;
    prevTriggerRef.current = trigger;
    prevRefreshRef.current = refresh;

    const activeSet = new Set(descriptors.keys());
    const removed: string[] = [];
    for (const prevKey of Array.from(prevKeysRef.current.keys())) {
      if (!activeSet.has(prevKey)) {
        stopJob(prevKey);
        jobsRef.current.delete(prevKey);
        prevKeysRef.current.delete(prevKey);
        removed.push(prevKey);
      }
    }

    const changed: EngineDescriptor[] = [];
    for (const desc of descriptors.values()) {
      const prevCacheKey = prevKeysRef.current.get(desc.engineKey);
      if (triggerChanged || refreshChanged || prevCacheKey !== desc.cacheKey) {
        stopJob(desc.engineKey);
        prevKeysRef.current.set(desc.engineKey, desc.cacheKey);
        changed.push(desc);
      }
    }

    if (removed.length > 0 || changed.length > 0) {
      setStates((prev) => {
        const next = { ...prev };
        for (const k of removed) delete next[k];
        for (const desc of changed) {
          next[desc.engineKey] = {
            key: desc.cacheKey,
            text: "",
            loading: false,
            error: "",
            complete: false,
            meta: null,
          };
        }
        return next;
      });
    }

    if (source.trim() && trigger === "auto") {
      for (const desc of changed) {
        let job = jobsRef.current.get(desc.engineKey);
        if (!job) {
          job = { seq: 0, cancel: null, timer: null };
          jobsRef.current.set(desc.engineKey, job);
        }
        job.timer = setTimeout(() => runOne(desc.engineKey, false), 400);
      }
    }
  }, [descriptors, source, trigger, refresh, runOne, stopJob]);

  const cancelOne = useCallback(
    (engineKey: string) => {
      stopJob(engineKey);
      setStates((prev) => {
        const cur = prev[engineKey];
        if (!cur || !cur.loading) return prev;
        return { ...prev, [engineKey]: { ...cur, loading: false } };
      });
    },
    [stopJob],
  );

  const cancelAll = useCallback(() => {
    stopAllJobs();
    setStates((prev) => {
      let changed = false;
      const next: Record<string, AiState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.loading) {
          next[k] = { ...v, loading: false };
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, [stopAllJobs]);

  const runAll = useCallback(
    (force = true) => {
      for (const key of descriptorsRef.current.keys()) {
        runOne(key, force);
      }
    },
    [runOne],
  );

  const setEngineMode = useCallback((engineKey: string, nextMode: string) => {
    setModeOverrides((prev) => ({ ...prev, [engineKey]: nextMode }));
  }, []);

  const controls = useMemo(() => {
    const map = new Map<string, AiEngineControl>();
    for (const [engineKey, desc] of descriptors.entries()) {
      const st = states[engineKey];
      const matches = st?.key === desc.cacheKey;
      map.set(engineKey, {
        engineKey,
        mode: desc.mode,
        setMode: (nextMode: string) => setEngineMode(engineKey, nextMode),
        text: matches ? st.text : "",
        complete: matches && st.complete,
        loading: matches && st.loading,
        error: matches ? st.error : "",
        meta: matches ? st.meta : null,
        run: (force = true) => runOne(engineKey, force),
        cancel: () => cancelOne(engineKey),
      });
    }
    return map;
  }, [descriptors, states, setEngineMode, runOne, cancelOne]);

  return {
    trigger,
    setTrigger,
    controls,
    get: (engineKey: string) => controls.get(engineKey),
    runAll,
    cancelAll,
    hasAnyState: Array.from(controls.values()).some((c) => c.loading || Boolean(c.text) || Boolean(c.error)),
  };
}

export function AiTranslationHeaderControls({ ai }: { ai: AiEngineControl }) {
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

export function AiTranslationFooterMeta({ ai }: { ai: AiEngineControl }) {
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
