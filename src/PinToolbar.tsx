import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, type Config } from "./api";
import { useFonts, useTheme, XIcon } from "./ui";
import "./PinToolbar.css";

export interface PinBarPayload {
  pin_id: string;
  kind: "image" | "text";
  has_text: boolean;
  locked: boolean;
}

export default function PinToolbar() {
  const [config, setConfig] = useState<Config | null>(null);
  const [state, setState] = useState<PinBarPayload | null>(null);
  const innerRef = useRef<HTMLDivElement>(null);

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  useEffect(() => {
    let alive = true;
    const loadCfg = () => {
      api
        .getConfig()
        .then((c) => {
          if (alive) setConfig(c);
        })
        .catch(() => {});
    };
    loadCfg();
    invoke<PinBarPayload | null>("pin_bar_get_state")
      .then((p) => {
        if (alive && p) setState(p);
      })
      .catch(() => {});
    const unUpdate = listen<PinBarPayload>("pin-bar-update", ({ payload }) => {
      if (alive) setState(payload);
    });
    const unCfg = listen("config-changed", loadCfg);
    const clearHover = () => {
      void invoke("pin_bar_hover", { hovered: false }).catch(() => {});
    };
    window.addEventListener("blur", clearHover);
    return () => {
      alive = false;
      clearHover();
      window.removeEventListener("blur", clearHover);
      unUpdate.then((fn) => fn());
      unCfg.then((fn) => fn());
    };
  }, []);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el || !state) return;
    const syncSize = () => {
      const width = Math.ceil(el.offsetWidth + 2);
      const height = Math.ceil(el.offsetHeight + 2);
      if (width >= 80 && height >= 24) {
        void invoke("pin_bar_resize", { width, height }).catch(() => {});
      }
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state]);

  if (!state) return null;

  const run = (action: string) => {
    void invoke("pin_bar_action", { pinId: state.pin_id, action }).catch(() => {});
  };

  return (
    <div
      className="pin-bar-shell"
      onMouseEnter={() => {
        void invoke("pin_bar_hover", { hovered: true }).catch(() => {});
      }}
      onMouseLeave={() => {
        void invoke("pin_bar_hover", { hovered: false }).catch(() => {});
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={innerRef} className="pin-bar-inner" role="toolbar" aria-label="贴图操作栏">
        <button
          type="button"
          title={state.kind === "image" ? "复制原图 (Ctrl+C)" : "复制文本 (Ctrl+C)"}
          onClick={() => run("copy")}
        >
          复制
        </button>
        {state.kind === "image" ? (
          <>
            <button type="button" title="OCR 提取文字 (O)" onClick={() => run("ocr")}>
              OCR
            </button>
            <button type="button" title="截图翻译 (T)" onClick={() => run("translate")}>
              翻译
            </button>
            <button type="button" title="原地补标注 (Space)" onClick={() => run("edit")}>
              标注
            </button>
          </>
        ) : (
          state.has_text && (
            <button
              type="button"
              title="送入 Ctrl Ctrl 翻译面板"
              onClick={() => run("translate_text")}
            >
              翻译
            </button>
          )
        )}
        <button
          type="button"
          title={state.locked ? "解锁贴图 (L)" : "锁定贴图防误触 (L)"}
          onClick={() => run("toggle_lock")}
        >
          {state.locked ? "解锁" : "锁定"}
        </button>
        <button
          type="button"
          className="pin-bar-close"
          title={state.locked ? "贴图已锁定，请先解锁再关闭" : "关闭贴图 (Esc)"}
          aria-label="关闭贴图"
          onClick={() => run("close")}
        >
          <XIcon size={12} />
        </button>
      </div>
    </div>
  );
}
