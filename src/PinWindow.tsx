import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, type Config } from "./api";
import { useFonts, useTheme } from "./ui";
import { AnnotationEditor, type AnnotationEditorHandle } from "./screenshot/AnnotationEditor";
import type { Annotation } from "./screenshot/annotation";
import { ToolIcon } from "./screenshot/ToolIcon";
import PinText, { type PinTextCache } from "./screenshot/PinText";
import "./PinWindow.css";

type Mode = "pin" | "ocr" | "translate";
type Geometry = { x: number; y: number; width: number; height: number };
type PinCapacity = { active_count: number; active_count_limit: number; active_bytes: number; active_bytes_limit: number };
type BulkCloseResult = { closed: number; locked: number; failed: number };
type PinView = {
  rotation: number;
  flip_x: boolean;
  flip_y: boolean;
  gray: boolean;
  invert: boolean;
  previous: Geometry | null;
};
type Init = {
  kind: "image" | "text";
  mode: Mode;
  text: string | null;
  image_width: number;
  image_height: number;
  x: number;
  y: number;
  width: number;
  height: number;
  work_x: number;
  work_y: number;
  work_w: number;
  work_h: number;
  scale_factor: number;
  opacity: number;
  locked: boolean;
  dock: boolean;
  view: PinView;
};

const PANEL_PREF_KEY = "pipe.pinTextPanelOpen";
const APPEARANCE_KEY = "pipe.pinAppearance";

type Appearance = { border: boolean; shadow: boolean; zoomStep: number };
function loadAppearance(): Appearance {
  try {
    const value = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "{}");
    return {
      border: value.border !== false,
      shadow: value.shadow !== false,
      zoomStep: [1.05, 1.1, 1.2].includes(value.zoomStep) ? value.zoomStep : 1.1,
    };
  } catch {
    return { border: true, shadow: true, zoomStep: 1.1 };
  }
}

function loadPanelPref(): boolean {
  try {
    const v = localStorage.getItem(PANEL_PREF_KEY);
    return v === null ? true : v === "1";
  } catch {
    return true;
  }
}

function computeTextWindowGeom(
  base: Geometry,
  imgW: number,
  imgH: number,
  workW: number,
  workH: number,
  scale: number,
  panelOpen: boolean,
): Geometry {
  const s = Math.max(1, scale || window.devicePixelRatio || 1);
  const maxW = Math.max(520, Math.floor((workW / s) * 0.86));
  const maxH = Math.max(360, Math.floor((workH / s) * 0.84));
  const natW = imgW / s;
  const natH = imgH / s;
  const isWide = imgW / Math.max(1, imgH) >= 2.2 || imgH < 140;

  let logW: number;
  let logH: number;
  if (!panelOpen) {
    // External 38px header + 40px footer; image never obscured.
    logW = Math.min(maxW, Math.max(460, Math.round(natW + 16)));
    logH = Math.min(maxH, Math.max(220, Math.round(natH + 94)));
  } else if (isWide) {
    const stageH = Math.min(220, Math.max(82, Math.round(natH + 22)));
    logW = Math.min(maxW, Math.max(580, Math.round(natW + 24)));
    logH = Math.min(maxH, Math.max(400, stageH + 310 + 40));
  } else {
    const stageW = Math.min(Math.round(maxW * 0.48), Math.max(250, Math.round(natW + 24)));
    const panelW = Math.min(Math.round(maxW * 0.48), 390);
    logW = Math.min(maxW, Math.max(660, stageW + panelW));
    logH = Math.min(maxH, Math.max(420, Math.round(Math.max(natH + 24, 380) + 42)));
  }
  return {
    x: base.x,
    y: base.y,
    width: Math.round(logW * s),
    height: Math.round(logH * s),
  };
}

export default function PinWindow({ pinId }: { pinId: string }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [init, setInit] = useState<Init | null>(null);
  const [image, setImage] = useState<HTMLCanvasElement | null>(null);
  const [mode, setMode] = useState<Mode>("pin");
  const [panelOpen, setPanelOpen] = useState<boolean>(loadPanelPref);
  const [appearance, setAppearance] = useState<Appearance>(loadAppearance);
  useEffect(() => {
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance)); } catch {}
  }, [appearance]);
  const [opacity, setOpacity] = useState(1);
  const [locked, setLocked] = useState(false);
  const [dock, setDock] = useState(false);
  const [dockHidden, setDockHidden] = useState(false);
  const [through, setThrough] = useState(false);
  const [editing, setEditing] = useState(false);
  const [annotationActive, setAnnotationActive] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [flipX, setFlipX] = useState(false);
  const [flipY, setFlipY] = useState(false);
  const [gray, setGray] = useState(false);
  const [invert, setInvert] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [noteSize, setNoteSize] = useState(13.5);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [viewSize, setViewSize] = useState({ width: 1, height: 1 });
  const geometryRef = useRef<Geometry>({ x: 0, y: 0, width: 1, height: 1 });
  const geometrySeq = useRef(0);
  const previous = useRef<Geometry | null>(null);
  const editGeometry = useRef<{ before: Geometry; fitted: Geometry } | null>(null);
  const pinGeometry = useRef<Geometry | null>(null);
  const hoveredRef = useRef(false);
  const canShowBarRef = useRef(false);
  const barCmdRef = useRef<(cmd: string) => void>(() => {});
  const textCacheRef = useRef<PinTextCache | null>(null);
  const imageCanvas = useRef<HTMLCanvasElement | null>(null);
  const originalImage = useRef<HTMLCanvasElement | null>(null);
  const annotations = useRef<Annotation[]>([]);
  const annotationNextStep = useRef<number | null>(null);
  const readyRef = useRef(false);
  const toastTimer = useRef(0);
  const editor = useRef<AnnotationEditorHandle>(null);
  const surface = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const hidden = useRef(false);
  const report = (e: unknown) => setError(String(e));

  useTheme(config?.theme, false);
  useFonts(config?.ui_font);

  const notify = useCallback((msg: string, ms = 1700) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), ms);
  }, []);

  useEffect(() => {
    const loadCfg = () => {
      api.getConfig().then(setConfig).catch(() => {});
    };
    loadCfg();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen("config-changed", loadCfg)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
      clearTimeout(toastTimer.current);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    readyRef.current = false;
    (async () => {
      const data = await invoke<Init>("pin_get_init");
      let canvas: HTMLCanvasElement | null = null;
      if (data.kind === "image") {
        const bytes = new Uint8ClampedArray(await invoke<ArrayBuffer>("pin_get_image"));
        canvas = document.createElement("canvas");
        canvas.width = data.image_width;
        canvas.height = data.image_height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("无法显示图片");
        ctx.putImageData(new ImageData(bytes, canvas.width, canvas.height), 0, 0);
      }
      if (!alive) return;
      const origGeom: Geometry = { x: data.x, y: data.y, width: data.width, height: data.height };
      let nextGeom = origGeom;
      if (data.kind === "image" && data.mode !== "pin") {
        pinGeometry.current = origGeom;
        const want = computeTextWindowGeom(
          origGeom,
          data.image_width,
          data.image_height,
          data.work_w,
          data.work_h,
          data.scale_factor,
          panelOpen,
        );
        nextGeom = await invoke<Geometry>("pin_fit_geometry", want);
        await invoke("pin_set_resizable", { resizable: true }).catch(() => {});
      }
      originalImage.current = canvas;
      annotations.current = [];
      annotationNextStep.current = null;
      setInit(data);
      setImage(canvas);
      geometryRef.current = nextGeom;
      setMode(data.mode);
      setOpacity(data.opacity);
      setLocked(data.locked);
      setDock(data.dock);
      setRotation(data.view.rotation);
      setFlipX(data.view.flip_x);
      setFlipY(data.view.flip_y);
      setGray(data.view.gray);
      setInvert(data.view.invert);
      previous.current = data.view.previous;
      setCollapsed(data.view.previous !== null);
      if (data.opacity < 1) await invoke("pin_set_opacity", { opacity: data.opacity });
      await invoke("pin_ready");
      readyRef.current = true;
      if (hoveredRef.current && canShowBarRef.current) {
        void invoke("pin_bar_show").catch(() => {});
      }
    })().catch((e) => {
      if (!alive) return;
      if (!readyRef.current) {
        void invoke("pin_abort_init", { reason: String(e) }).catch(() => {});
      } else {
        report(e);
      }
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId]);

  useEffect(() => {
    const el = imageCanvas.current;
    if (!el || !image) return;
    const frame = editing ? originalImage.current ?? image : image;
    el.width = frame.width;
    el.height = frame.height;
    el.getContext("2d")?.drawImage(frame, 0, 0);
  }, [image, mode, editing]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenBlocked: (() => void) | undefined;
    let unlistenMoved: (() => void) | undefined;
    let unlistenBarCmd: (() => void) | undefined;
    listen<boolean>("pin-click-through-changed", (e) => {
      setThrough((prev) => {
        if (prev && !e.payload) notify("已退出鼠标穿透");
        return e.payload;
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(report);
    listen("pin-close-blocked", () => {
      notify("贴图已锁定，请先按 L 或点「解锁」后再关闭", 2400);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenBlocked = fn;
      })
      .catch(report);
    listen<{ x: number; y: number }>("pin-moved", (e) => {
      geometryRef.current = { ...geometryRef.current, x: e.payload.x, y: e.payload.y };
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenMoved = fn;
      })
      .catch(report);
    listen<string>("pin-bar-command", (e) => {
      barCmdRef.current(e.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenBarCmd = fn;
      })
      .catch(report);
    return () => {
      disposed = true;
      unlisten?.();
      unlistenBlocked?.();
      unlistenMoved?.();
      unlistenBarCmd?.();
    };
  }, [notify]);

  useEffect(() => {
    if (!init) return;
    const view: PinView = {
      rotation: ((rotation % 360) + 360) % 360,
      flip_x: flipX,
      flip_y: flipY,
      gray,
      invert,
      previous: collapsed ? previous.current : null,
    };
    invoke("pin_set_view", { view }).catch(report);
  }, [init, rotation, flipX, flipY, gray, invert, collapsed]);

  useEffect(() => {
    const el = surface.current;
    if (!el) return;
    const sync = () =>
      setViewSize((prev) =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth, height: el.clientHeight },
      );
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    const bar = toolbarRef.current;
    let mutation: MutationObserver | null = null;
    if (bar) {
      mutation = new MutationObserver(sync);
      mutation.observe(bar, { childList: true, subtree: true, attributes: true });
    }
    return () => {
      observer.disconnect();
      mutation?.disconnect();
    };
  }, [init, mode, editing]);

  // Sync window geometry into Rust whenever the user resizes a dual-pane text window.
  useEffect(() => {
    if (mode === "pin") return;
    let timer = 0;
    const onResize = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        invoke<Geometry>("pin_sync_geometry")
          .then((g) => {
            geometryRef.current = g;
          })
          .catch(() => {});
      }, 150);
    };
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, [mode]);

  const move = useCallback(async (next: Geometry) => {
    const seq = ++geometrySeq.current;
    const safe = {
      x: Math.round(next.x),
      y: Math.round(next.y),
      width: Math.max(1, Math.round(next.width)),
      height: Math.max(1, Math.round(next.height)),
    };
    geometryRef.current = safe;
    const applied = await invoke<Geometry>("pin_set_geometry", safe);
    if (seq === geometrySeq.current) {
      geometryRef.current = applied;
    }
    return applied;
  }, []);

  const resize = useCallback(async (width: number, height: number) => {
    const seq = ++geometrySeq.current;
    const safeW = Math.max(1, Math.round(width));
    const safeH = Math.max(1, Math.round(height));
    geometryRef.current = { ...geometryRef.current, width: safeW, height: safeH };
    const applied = await invoke<Geometry>("pin_set_geometry", {
      width: safeW,
      height: safeH,
    });
    if (seq === geometrySeq.current) {
      geometryRef.current = applied;
    }
    return applied;
  }, []);

  const fitMove = useCallback(async (next: { x?: number; y?: number; width: number; height: number }) => {
    const seq = ++geometrySeq.current;
    const applied = await invoke<Geometry>("pin_fit_geometry", {
      x: next.x !== undefined ? Math.round(next.x) : undefined,
      y: next.y !== undefined ? Math.round(next.y) : undefined,
      width: Math.max(1, Math.round(next.width)),
      height: Math.max(1, Math.round(next.height)),
    });
    if (seq === geometrySeq.current) {
      geometryRef.current = applied;
    }
    return applied;
  }, []);

  const snap = useCallback(async () => {
    const [x, y] = await invoke<[number, number]>("pin_snap");
    geometryRef.current = { ...geometryRef.current, x, y };
  }, []);

  const options = useCallback((l: boolean, d: boolean) => {
    setLocked(l);
    setDock(d);
    if (!d) {
      hidden.current = false;
      setDockHidden(false);
    }
    invoke("pin_set_options", { locked: l, dock: d }).catch(report);
  }, []);

  const fold = useCallback(() => {
    if (collapsed && previous.current) {
      resize(previous.current.width, previous.current.height).catch(report);
      previous.current = null;
      setCollapsed(false);
    } else if (!collapsed) {
      const cur = geometryRef.current;
      previous.current = cur;
      const factor = Math.min(1, 120 / Math.max(cur.width, cur.height));
      resize(cur.width * factor, cur.height * factor).catch(report);
      setCollapsed(true);
    }
  }, [collapsed, resize]);

  const toggleThrough = useCallback(() => {
    const next = !through;
    if (next && !window.confirm("开启后此贴图将无法接收鼠标操作。可右键系统托盘图标，选择「关闭全部贴图的鼠标穿透」来恢复。继续吗？")) return;
    invoke("pin_set_click_through", { enabled: next })
      .then(() => {
        setThrough(next);
        notify(next ? "已开启鼠标穿透（右键托盘图标可恢复）" : "已退出鼠标穿透", next ? 2600 : 1500);
      })
      .catch(report);
  }, [through, notify]);

  const close = useCallback(() => {
    if (locked) {
      notify("贴图已锁定，请先按 L 或点「解锁」后再关闭", 2400);
      return;
    }
    invoke("pin_close").catch(report);
  }, [locked, notify]);

  const restoreLast = useCallback(async () => {
    try {
      await invoke("pin_restore_last");
    } catch (e) {
      const message = String(e);
      if (message.includes("上限")) {
        setError("贴图数量或内存已达上限。请关闭部分贴图后重试；调整窗口显示尺寸不会减少图片占用的内存。");
      } else report(e);
    }
  }, []);

  const showCapacity = useCallback(async () => {
    try {
      const c = await invoke<PinCapacity>("pin_capacity");
      const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
      window.alert(`当前贴图：${c.active_count} / ${c.active_count_limit} 个\n图片内存：${mb(c.active_bytes)} / ${mb(c.active_bytes_limit)} MiB\n关闭贴图可释放容量。`);
    } catch (e) { report(e); }
  }, []);

  const closeAll = useCallback(async () => {
    if (!window.confirm("确定关闭全部未锁定的贴图吗？已锁定的贴图会保留。")) return;
    try {
      const result = await invoke<BulkCloseResult>("pin_close_all");
      notify(`已关闭 ${result.closed} 个，保留 ${result.locked} 个锁定贴图${result.failed ? `，${result.failed} 个关闭失败` : ""}`, 3500);
    } catch (e) { report(e); }
  }, [notify]);

  const hideAll = useCallback(async () => {
    if (!window.confirm("隐藏全部贴图后，可从系统托盘恢复。确定隐藏吗？")) return;
    try { await invoke("pin_set_all_hidden", { hidden: true }); }
    catch (e) { report(e); }
  }, []);

  const beginEdit = useCallback(async () => {
    if (editing || !image) return;
    setMode("pin");
    setMenu(false);
    setAnnotationActive(false);
    hidden.current = false;
    setDockHidden(false);
    void invoke("pin_bar_leave").catch(() => {});
    await invoke("pin_set_resizable", { resizable: false }).catch(() => {});
    const cur = geometryRef.current;
    const dpr = Math.max(1, init?.scale_factor || window.devicePixelRatio || 1);
    const minWidth = Math.round(760 * dpr);
    const extraH = Math.round(84 * dpr);
    const minHeight = Math.round(200 * dpr);
    const fitted = await fitMove({
      width: Math.max(minWidth, cur.width),
      height: Math.max(minHeight, cur.height + extraH),
    });
    editGeometry.current = { before: cur, fitted };
    setEditing(true);
  }, [editing, image, fitMove, init]);

  const endEdit = useCallback(async () => {
    setEditing(false);
    setAnnotationActive(false);
    if (editGeometry.current) {
      const { before, fitted } = editGeometry.current;
      editGeometry.current = null;
      const cur = geometryRef.current;
      const userMoved = cur.x !== fitted.x || cur.y !== fitted.y;
      if (userMoved) {
        await move({
          x: cur.x,
          y: cur.y,
          width: before.width,
          height: before.height,
        });
      } else {
        await move(before);
      }
    }
  }, [move]);

  const finishEdit = useCallback(async () => {
    if (!image || !editor.current) return;
    const rgba = editor.current.exportRgba();
    const nextAnnotations = editor.current.getAnnotations();
    const nextStep = editor.current.getNextStep();
    await invoke("pin_update_image", rgba);
    annotations.current = nextAnnotations;
    annotationNextStep.current = nextStep;
    const next = document.createElement("canvas");
    next.width = image.width;
    next.height = image.height;
    next
      .getContext("2d", { willReadFrequently: true })
      ?.putImageData(new ImageData(new Uint8ClampedArray(rgba), image.width, image.height), 0, 0);
    textCacheRef.current = null;
    setImage(next);
    await endEdit();
    notify("标注已应用");
  }, [image, endEdit, notify]);

  const switchMode = useCallback(
    async (m: Mode) => {
      setEditing(false);
      setAnnotationActive(false);
      setMenu(false);
      hidden.current = false;
      setDockHidden(false);
      if (m !== "pin") {
        void invoke("pin_bar_leave").catch(() => {});
      }
      const cur = geometryRef.current;
      if (m !== "pin" && mode === "pin" && init && image) {
        pinGeometry.current = cur;
        const want = computeTextWindowGeom(
          cur,
          image.width,
          image.height,
          init.work_w,
          init.work_h,
          init.scale_factor,
          panelOpen,
        );
        await fitMove({ width: want.width, height: want.height }).catch(report);
        await invoke("pin_set_resizable", { resizable: true }).catch(() => {});
      } else if (m === "pin" && mode !== "pin") {
        await invoke("pin_set_resizable", { resizable: false }).catch(() => {});
        const orig = pinGeometry.current ?? (init ? { x: cur.x, y: cur.y, width: init.width, height: init.height } : null);
        pinGeometry.current = null;
        if (orig) {
          await fitMove({ width: orig.width, height: orig.height }).catch(report);
        }
      }
      setMode(m);
    },
    [mode, init, image, panelOpen, fitMove],
  );

  const togglePanel = useCallback(() => {
    const next = !panelOpen;
    setPanelOpen(next);
    try {
      localStorage.setItem(PANEL_PREF_KEY, next ? "1" : "0");
    } catch {}
    if (mode !== "pin" && init && image) {
      const want = computeTextWindowGeom(
        geometryRef.current,
        image.width,
        image.height,
        init.work_w,
        init.work_h,
        init.scale_factor,
        next,
      );
      void fitMove({ width: want.width, height: want.height }).catch(report);
    }
  }, [panelOpen, mode, init, image, fitMove]);

  const copyPin = useCallback(() => {
    invoke("pin_copy").then(() => notify(image ? "已复制原图" : "已复制文本"), report);
  }, [image, notify]);

  const savePin = useCallback(
    (saveAs: boolean) => {
      invoke<string | null>("pin_save", { saveAs }).then((p) => {
        if (p) notify("图片已保存");
      }, report);
    },
    [notify],
  );

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const inEditable =
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName));
      if (e.key === "Escape") {
        if (editing) {
          endEdit().catch(report);
          e.preventDefault();
          return;
        }
        close();
        return;
      }
      if (inEditable) return;
      if (e.target instanceof HTMLElement && e.target.closest("button") && e.key === " ") return;
      if (editing) {
        if (!annotationActive && e.key.startsWith("Arrow")) {
          e.preventDefault();
          const d = e.shiftKey ? 10 : 1;
          const cur = geometryRef.current;
          move({
            ...cur,
            x: cur.x + (e.key === "ArrowRight" ? d : e.key === "ArrowLeft" ? -d : 0),
            y: cur.y + (e.key === "ArrowDown" ? d : e.key === "ArrowUp" ? -d : 0),
          }).catch(report);
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (e.ctrlKey && k === "3") {
        e.preventDefault();
        if (!e.repeat) void restoreLast();
        return;
      }
      if (e.ctrlKey && !e.shiftKey && k === "c") {
        if (mode === "pin" && !window.getSelection()?.toString()) {
          e.preventDefault();
          copyPin();
        }
        return;
      }
      if (e.ctrlKey && k === "s" && image) {
        e.preventDefault();
        savePin(e.shiftKey);
        return;
      }
      if (e.ctrlKey && k === "t" && mode === "pin") {
        e.preventDefault();
        toggleThrough();
        return;
      }
      if (k === "l" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        options(!locked, dock);
        notify(!locked ? "贴图已锁定" : "已解锁贴图");
        return;
      }
      if (k === "o" && image) {
        void switchMode(mode === "ocr" ? "pin" : "ocr");
        return;
      }
      if (k === "t" && image) {
        void switchMode(mode === "translate" ? "pin" : "translate");
        return;
      }
      if (mode !== "pin") return;
      if (k === "r" && !locked) {
        fold();
        return;
      }
      if (e.key === " " && image) {
        e.preventDefault();
        beginEdit().catch(report);
        return;
      }
      if (!image && (e.key === "=" || e.key === "+")) {
        setNoteSize((s) => Math.min(24, s + 1.5));
        return;
      }
      if (!image && e.key === "-") {
        setNoteSize((s) => Math.max(11, s - 1.5));
        return;
      }
      if (image) {
        if (k === "1" || k === "2") {
          setRotation((r) => r + (k === "1" ? 90 : -90));
          return;
        }
        if (k === "3") {
          setFlipX((v) => !v);
          return;
        }
        if (k === "4") {
          setFlipY((v) => !v);
          return;
        }
        if (k === "5") {
          setGray((v) => !v);
          return;
        }
        if (k === "6") {
          setInvert((v) => !v);
          return;
        }
        if (k === "0") {
          setRotation(0);
          setFlipX(false);
          setFlipY(false);
          setGray(false);
          setInvert(false);
          return;
        }
      }
      if (!locked && e.key.startsWith("Arrow")) {
        e.preventDefault();
        const d = e.shiftKey ? 10 : 1;
        const cur = geometryRef.current;
        move({
          ...cur,
          x: cur.x + (e.key === "ArrowRight" ? d : e.key === "ArrowLeft" ? -d : 0),
          y: cur.y + (e.key === "ArrowDown" ? d : e.key === "ArrowUp" ? -d : 0),
        }).catch(report);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [
    editing,
    annotationActive,
    toggleThrough,
    close,
    locked,
    dock,
    options,
    fold,
    image,
    mode,
    move,
    collapsed,
    rotation,
    beginEdit,
    endEdit,
    switchMode,
    copyPin,
    savePin,
    notify,
    restoreLast,
  ]);

  const wheel = (e: React.WheelEvent) => {
    if (mode !== "pin") {
      if (e.ctrlKey) {
        e.preventDefault();
        const next = Math.max(0.25, Math.min(1, opacity + (e.deltaY < 0 ? 0.05 : -0.05)));
        setOpacity(next);
        invoke("pin_set_opacity", { opacity: next }).catch(report);
      }
      return;
    }
    if (!e.ctrlKey) {
      const target = e.target as HTMLElement;
      if (target.closest(".pin-note, .pin-toolbar-editing, .pin-menu")) return;
      const toolbar = target.closest(".pin-toolbar");
      if (toolbar && toolbar.scrollHeight > toolbar.clientHeight) return;
    }
    e.preventDefault();
    if (e.ctrlKey) {
      const next = Math.max(0.2, Math.min(1, opacity + (e.deltaY < 0 ? 0.05 : -0.05)));
      setOpacity(next);
      invoke("pin_set_opacity", { opacity: next }).catch(report);
    } else if (!locked && !collapsed && !editing) {
      const step = e.altKey ? 1.025 : appearance.zoomStep;
      const factor = e.deltaY < 0 ? step : 1 / step;
      const cur = geometryRef.current;
      const baseW = init?.width || cur.width;
      const baseH = init?.height || cur.height;
      const nextW = Math.max(baseW * 0.25, Math.min(baseW * 4, cur.width * factor));
      const nextH = nextW * (baseH / Math.max(1, baseW));
      resize(nextW, nextH).catch(report);
    }
  };

  const canShowExternalBar = Boolean(
    init && mode === "pin" && !editing && !menu && !dockHidden && !through,
  );
  canShowBarRef.current = canShowExternalBar;

  useEffect(() => {
    if (!readyRef.current) return;
    if (!canShowExternalBar) {
      void invoke("pin_bar_leave").catch(() => {});
    } else if (hoveredRef.current) {
      void invoke("pin_bar_show").catch(() => {});
    }
  }, [canShowExternalBar]);

  barCmdRef.current = (cmd: string) => {
    switch (cmd) {
      case "copy":
        copyPin();
        break;
      case "ocr":
        void switchMode("ocr");
        break;
      case "translate":
        void switchMode("translate");
        break;
      case "translate_text":
        if (init?.text) api.openTranslate(init.text, true).catch(report);
        break;
      case "edit":
        beginEdit().catch(report);
        break;
      case "toggle_lock":
        options(!locked, dock);
        notify(!locked ? "贴图已锁定" : "已解锁贴图");
        break;
      case "close":
        close();
        break;
    }
  };

  const runWindowDrag = useCallback(() => {
    if (locked && !editing) return;
    invoke<boolean>("pin_start_drag")
      .then((moved) => (moved ? snap() : undefined))
      .then(() => {
        if (hoveredRef.current && canShowBarRef.current) {
          void invoke("pin_bar_show").catch(() => {});
        }
      })
      .catch(report);
  }, [locked, editing, snap]);

  const startWindowDrag = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0 || (locked && !editing)) return;
      if ((e.target as HTMLElement).closest("button,textarea,input,select,label")) return;
      runWindowDrag();
    },
    [locked, editing, runWindowDrag],
  );

  const drag = (e: React.MouseEvent) => {
    if (mode !== "pin") return;
    if (e.button === 1 && init && !locked && !editing) e.preventDefault();
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button,textarea,input,select,label,.pin-note-text,.pin-menu")) {
      return;
    }
    if (editing) {
      if (annotationActive && target.closest(".pin-image-frame")) {
        return;
      }
      runWindowDrag();
      return;
    }
    if (locked) return;
    runWindowDrag();
  };

  const dockHide = () => {
    if (dock && mode === "pin" && !editing && !menu) {
      hidden.current = true;
      setDockHidden(true);
      invoke("pin_set_docked", { hidden: true }).catch(report);
    }
  };
  const dockShow = () => {
    if (hidden.current) {
      hidden.current = false;
      setDockHidden(false);
      invoke("pin_set_docked", { hidden: false }).catch(report);
    }
  };

  const rotated = !editing && Math.abs(rotation / 90) % 2 === 1;
  const scale = image
    ? Math.min(
        viewSize.width / (rotated ? image.height : image.width),
        viewSize.height / (rotated ? image.width : image.height),
      )
    : 1;

  const isTextWorkspace = Boolean(image && mode !== "pin" && !editing);

  return (
    <div
      className={`pin-window${!appearance.border ? " pin-no-border" : ""}${appearance.shadow ? " pin-shadow" : ""}${through ? " pin-through" : ""}${locked ? " pin-locked" : ""}${dockHidden ? " pin-docked-hidden" : ""}${!image ? " pin-kind-text" : ""}${isTextWorkspace ? " pin-text-mode" : ""}${editing ? " pin-editing" : ""}`}
      onWheel={wheel}
      onMouseDown={drag}
      onAuxClick={(e) => {
        if (e.button !== 1 || !init || locked || editing || mode !== "pin") return;
        if ((e.target as HTMLElement).closest("button, input, textarea, select, .pin-menu")) return;
        e.preventDefault();
        resize(init.width, init.height)
          .then(() => {
            previous.current = null;
            setCollapsed(false);
            notify("已还原贴图尺寸");
          })
          .catch(report);
      }}
      onMouseEnter={() => {
        hoveredRef.current = true;
        dockShow();
        if (canShowBarRef.current) {
          void invoke("pin_bar_show").catch(() => {});
        }
      }}
      onMouseMove={() => {
        if (!hoveredRef.current) {
          hoveredRef.current = true;
          if (canShowBarRef.current) {
            void invoke("pin_bar_show").catch(() => {});
          }
        }
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        dockHide();
      }}
      onContextMenu={(e) => {
        if (isTextWorkspace) return;
        e.preventDefault();
        setMenu((v) => !v);
      }}
      onDoubleClick={(e) => {
        if (mode === "pin" && e.shiftKey && !locked && !editing) fold();
      }}
    >
      {isTextWorkspace && image ? (
        <PinText
          pinId={pinId}
          image={image}
          mode={mode as "ocr" | "translate"}
          panelOpen={panelOpen}
          locked={locked}
          cacheRef={textCacheRef}
          onTogglePanel={togglePanel}
          onUnlock={() => {
            options(false, dock);
            notify("已解锁贴图");
          }}
          onModeChange={(m) => void switchMode(m)}
          onSwitchToPin={() => void switchMode("pin")}
          onCloseWindow={close}
          onStartDrag={startWindowDrag}
        />
      ) : (
        <>
          <div className="pin-surface" ref={surface}>
            {image ? (
              <div
                className="pin-image-frame"
                style={{
                  width: image.width,
                  height: image.height,
                  transform: `translate(-50%, -50%) scale(${scale}) rotate(${editing ? 0 : rotation}deg) scale(${!editing && flipX ? -1 : 1}, ${!editing && flipY ? -1 : 1})`,
                  filter: `${!editing && gray ? "grayscale(1)" : ""} ${!editing && invert ? "invert(1)" : ""}`,
                }}
              >
                <canvas ref={imageCanvas} />
                {editing && (
                  <AnnotationEditor
                    ref={editor}
                    frame={originalImage.current ?? image}
                    initialAnnotations={annotations.current}
                    initialNextStep={annotationNextStep.current}
                    rect={{ x: 0, y: 0, width: image.width, height: image.height }}
                    toolbarHost={host}
                    pinWidth={viewSize.width}
                    onActiveChange={setAnnotationActive}
                  />
                )}
              </div>
            ) : (
              <div className="pin-note" style={{ fontSize: `${noteSize}px` }}>
                <div className="pin-note-text">{init?.text}</div>
              </div>
            )}
          </div>

          {editing && (
            <div
              ref={toolbarRef}
              className="pin-toolbar pin-toolbar-editing"
              onMouseDownCapture={(e) => {
                if (e.button !== 0) return;
                const target = e.target as HTMLElement;
                if (
                  target.closest(
                    "button, input, textarea, select, label, a, [role='menuitem'], [role='slider'], .ann-prop-field, .ann-prop-toggle, .ann-more-panel",
                  )
                ) {
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                runWindowDrag();
              }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <span className="pin-edit-grip" title="按住拖动窗口">
                <ToolIcon name="grip" />
              </span>
              <div ref={setHost} className="pin-editing-tools" />
              <div className="pin-editing-actions">
                <button
                  type="button"
                  className="pin-btn-primary"
                  onClick={() => finishEdit().catch(report)}
                >
                  完成
                </button>
                <button type="button" onClick={() => endEdit().catch(report)}>
                  取消
                </button>
              </div>
            </div>
          )}

          {menu && (
            <div className="pin-menu" onMouseDown={(e) => e.stopPropagation()}>
              {[
                [image ? "复制原图 (Ctrl+C)" : "复制文本 (Ctrl+C)", copyPin],
                ...(image
                  ? [
                      ["原地补标注 (Space)", () => beginEdit()],
                      ["OCR 提取文字 (O)", () => switchMode("ocr")],
                      ["截图翻译 (T)", () => switchMode("translate")],
                      ["快速保存原图 (Ctrl+S)", () => savePin(false)],
                      ["原图另存为… (Ctrl+Shift+S)", () => savePin(true)],
                    ]
                  : init?.text
                    ? [["送入 Ctrl Ctrl 翻译", () => api.openTranslate(init.text!, true)]]
                    : []),
                ["恢复上次关闭 (Ctrl+3)", restoreLast],
                ["贴图容量", showCapacity],
                ["隐藏全部贴图", hideAll],
                ["恢复全部隐藏的贴图", () => invoke("pin_set_all_hidden", { hidden: false })],
                ["关闭全部贴图…", closeAll],
                [collapsed ? "还原尺寸 (R)" : "缩略图折叠 (R)", () => fold()],
                [
                  dock ? "关闭贴边自动隐藏" : "开启贴边自动隐藏",
                  () => {
                    options(locked, !dock);
                    notify(!dock ? "拖至屏幕左右边缘即可自动隐藏" : "已关闭贴边自动隐藏", 2200);
                  },
                ],
                [appearance.border ? "隐藏边框" : "显示边框", () => setAppearance((a) => ({ ...a, border: !a.border }))],
                [appearance.shadow ? "关闭阴影" : "显示阴影", () => setAppearance((a) => ({ ...a, shadow: !a.shadow }))],
                [`缩放步长：${Math.round((appearance.zoomStep - 1) * 100)}%`, () => setAppearance((a) => ({ ...a, zoomStep: a.zoomStep === 1.05 ? 1.1 : a.zoomStep === 1.1 ? 1.2 : 1.05 }))],
                [through ? "退出鼠标穿透" : "鼠标穿透 (Ctrl+T)", toggleThrough],
                [
                  locked ? "解锁贴图 (L)" : "锁定贴图 (L)",
                  () => {
                    options(!locked, dock);
                    notify(!locked ? "贴图已锁定" : "已解锁贴图");
                  },
                ],
                ["关闭 (Esc)", close],
              ].map(([label, action]) => (
                <button
                  key={label as string}
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    Promise.resolve((action as () => unknown)()).catch(report);
                  }}
                >
                  {label as string}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {toast && <div className="pin-toast">{toast}</div>}
      {error && (
        <div className="pin-error" onClick={() => setError("")}>
          {error}
        </div>
      )}
    </div>
  );
}
