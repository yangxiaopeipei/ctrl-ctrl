import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, detectColor, type Config } from "./api";
import { useFonts, useTheme, XIcon } from "./ui";
import "./CaptureToast.css";

interface ToastAction {
  id: string;
  label: string;
  primary: boolean;
}

interface ToastPayload {
  id: number;
  kind: "success" | "warn" | "info";
  title: string;
  body: string;
  duration_ms: number;
  actions: ToastAction[];
}

export default function CaptureToast() {
  const [config, setConfig] = useState<Config | null>(null);
  const [toast, setToast] = useState<ToastPayload | null>(null);
  const [hovered, setHovered] = useState(false);
  const [runKey, setRunKey] = useState(0);
  const hoveredRef = useRef(false);
  const timerRef = useRef(0);

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const scheduleDismiss = (payload: ToastPayload) => {
    clearTimeout(timerRef.current);
    const ms = Math.max(2000, payload.duration_ms || 3800);
    timerRef.current = window.setTimeout(() => {
      if (!hoveredRef.current) {
        void invoke("toast_dismiss", { id: payload.id });
      }
    }, ms);
  };

  useEffect(() => {
    let alive = true;
    const loadCfg = () => api.getConfig().then((c) => alive && setConfig(c)).catch(() => {});
    loadCfg();
    invoke<ToastPayload | null>("toast_get_state")
      .then((p) => {
        if (alive && p) {
          setToast(p);
          setRunKey((k) => k + 1);
          scheduleDismiss(p);
        }
      })
      .catch(() => {});
    const un = listen<ToastPayload>("capture-toast-update", ({ payload }) => {
      if (alive) {
        setToast(payload);
        setRunKey((k) => k + 1);
        scheduleDismiss(payload);
      }
    });
    const unCfg = listen("config-changed", loadCfg);
    return () => {
      alive = false;
      clearTimeout(timerRef.current);
      un.then((f) => f());
      unCfg.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!toast) return null;

  const durationMs = Math.max(2000, toast.duration_ms || 3800);
  const colorSwatch = detectColor(toast.body);

  const dismiss = () => {
    clearTimeout(timerRef.current);
    void invoke("toast_dismiss", { id: toast.id });
  };

  const runAction = (action: string) => {
    clearTimeout(timerRef.current);
    void invoke("toast_action", { id: toast.id, action });
  };

  return (
    <div
      className={`ct-card ct-${toast.kind}${hovered ? " hovered" : ""}`}
      onMouseEnter={() => {
        hoveredRef.current = true;
        setHovered(true);
        clearTimeout(timerRef.current);
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        setHovered(false);
        setRunKey((k) => k + 1);
        scheduleDismiss(toast);
      }}
    >
      <div className="ct-head">
        <span className="ct-icon" aria-hidden="true">
          {toast.kind === "warn" ? (
            <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 8v5" />
              <circle cx="12" cy="16.5" r="1" fill="currentColor" stroke="none" />
            </svg>
          ) : (
            <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12.5 9.5 17 19 7.5" />
            </svg>
          )}
        </span>
        <strong className="ct-title">{toast.title}</strong>
        <button type="button" className="ct-close" aria-label="关闭" onClick={dismiss}>
          <XIcon size={12} />
        </button>
      </div>

      {toast.body && (
        <div className={`ct-body${colorSwatch ? " ct-body-color" : ""}`}>
          {colorSwatch && <i className="ct-swatch" style={{ background: colorSwatch }} aria-hidden="true" />}
          <span className={colorSwatch ? "mono" : undefined}>{toast.body}</span>
        </div>
      )}

      {toast.actions.length > 0 && (
        <div className="ct-actions">
          {toast.actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className={a.primary ? "primary" : undefined}
              onClick={() => runAction(a.id)}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}

      <div className="ct-progress" aria-hidden="true">
        <div
          key={`${toast.id}-${runKey}`}
          className="ct-progress-fill"
          style={{ animationDuration: `${durationMs}ms` }}
        />
      </div>
    </div>
  );
}
