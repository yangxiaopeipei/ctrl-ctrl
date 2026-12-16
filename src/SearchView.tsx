import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, errText, formatBytes, formatDate } from "./api";
import type {
  AppItem,
  BookmarkItem,
  EverythingStatus,
  FileHit,
  FilePreview,
  FxRatesSnapshot,
  OpenWindow,
  ProcItem,
  Snippet,
  UpdateState,
} from "./api";
import { evaluateSmart } from "./calc";
import type { CalcResult } from "./calc";
import { MAIN_SEARCH_MAX_HEIGHT } from "./Launcher";
import type { ViewProps } from "./Launcher";
import { resolveTheme } from "./themes";
import {
  ActionDock,
  AppIcon,
  BinaryIcon,
  BookmarkIcon,
  CalcIcon,
  CaptureIcon,
  ClipboardIcon,
  ClockIcon,
  CodeIcon,
  CopyIcon,
  CpuIcon,
  CurrencyIcon,
  FileIcon,
  FloatPinIcon,
  FolderIcon,
  GlobeIcon,
  GridIcon,
  HighlightText,
  LinkIcon,
  LockIcon,
  MoonIcon,
  PaletteIcon,
  PinIcon,
  PipetteIcon,
  PowerIcon,
  RefreshIcon,
  RulerIcon,
  ScanTextIcon,
  ScrollIcon,
  SettingsIcon,
  SnippetIcon,
  SunIcon,
  TerminalIcon,
  TranslateIcon,
  TrashIcon,
  useHoverSelect,
  useScrollIntoView,
  VideoIcon,
  VolumeIcon,
  WindowIcon,
  XIcon,
} from "./ui";
import type { DockAction } from "./ui";

export type SearchScope = "all" | "files" | "windows" | "kill" | "bookmarks" | "catalog";

type ItemKind =
  | "app"
  | "file"
  | "command"
  | "web"
  | "calc"
  | "url"
  | "translate"
  | "window"
  | "proc"
  | "bookmark"
  | "snippet"
  | "system"
  | "update";

interface Item {
  key: string;
  section: string;
  kind: ItemKind;
  title: string;
  subtitle?: string;
  icon: ReactNode;
  tone?: string;
  badge: string;
  trigger?: string;
  confirmNeeded?: boolean;
  app?: AppItem;
  file?: FileHit;
  calc?: CalcResult;
  url?: string;
  cmdHint?: string;
  win?: OpenWindow;
  proc?: ProcItem;
  bookmark?: BookmarkItem;
  snippet?: Snippet;
  run: () => void;
  alt?: () => void;
  copy?: () => void;
  tab?: () => void;
  pinned?: boolean;
}

interface PanelAction {
  id: string;
  label: string;
  kbd?: string;
  danger?: boolean;
  icon: ReactNode;
  run: () => void;
}

interface Command {
  id: string;
  title: string;
  subtitle: string;
  detail: string;
  trigger?: string;
  tone: string;
  keys: string[];
  icon: ReactNode;
  run: () => void;
  enterable?: boolean;
  hiddenWhenEmpty?: boolean;
  confirmNeeded?: boolean;
  section?: string;
  kind?: ItemKind;
}

const URL_RE = /^(https?:\/\/)?([\w-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i;

function PreviewPane({
  item,
  preview,
  loading,
  onCopy,
  onTrigger,
  onTogglePin,
}: {
  item: Item | undefined;
  preview: FilePreview | null;
  loading: boolean;
  onCopy: (text: string, msg?: string) => void;
  onTrigger: (it: Item) => void;
  onTogglePin: (key: string, title: string) => void;
}) {
  if (!item) {
    return (
      <div className="preview-pane empty-preview">
        <div className="empty-orb">
          <FolderIcon size={24} />
        </div>
        <div className="empty-title">文件实时预览</div>
        <div className="empty-sub">输入文件名关键词，即可在此预览代码、图片、文件夹内容与完整路径</div>
      </div>
    );
  }

  const canPin = (item.kind === "app" || item.kind === "command" || item.kind === "system") && item.key !== "cmd:catalog";

  return (
    <div className="preview-pane">
      <div className="pv-header">
        <span className="pv-pill">{item.badge}</span>
        <span className="pv-title">{item.title}</span>
        {item.alt && (
          <button type="button" className="chip-mini" title="Ctrl+Enter" onClick={item.alt}>
            打开所在文件夹
          </button>
        )}
      </div>

      <div className="pv-body">
        {item.kind === "calc" && item.calc && (
          <div className="pv-calc">
            {item.calc.color && (
              <div className="color-banner" style={{ background: item.calc.color, width: "100%" }}>
                <span>{item.calc.color}</span>
              </div>
            )}
            <div className="pv-calc-expr">{item.calc.expr}</div>
            <div className="pv-calc-val">{item.calc.value}</div>
            {item.calc.rows.length > 0 && (
              <div className="pv-meta-table compact" style={{ width: "100%" }}>
                {item.calc.rows.map(([k, v]) => (
                  <div
                    key={k}
                    className="pv-meta-row clickable"
                    title="点击复制"
                    onClick={() => onCopy(v, `已复制 ${k}`)}
                  >
                    <span>{k}</span>
                    <span className="mono">{v}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="pv-calc-btns">
              <button type="button" className="pv-cta" onClick={item.run}>
                复制结果
              </button>
              {item.tab && (
                <button type="button" className="pv-cta secondary" title="Tab" onClick={item.tab}>
                  在换算面板打开
                </button>
              )}
            </div>
          </div>
        )}

        {item.kind === "snippet" && item.snippet && (
          <div className="pv-file">
            <div className="pv-meta-table compact" style={{ marginTop: 0, marginBottom: 10 }}>
              <div className="pv-meta-row">
                <span>片段名称</span>
                <span>{item.snippet.name}</span>
              </div>
              {item.snippet.keyword && (
                <div className="pv-meta-row">
                  <span>自动展开缩写</span>
                  <span className="mono">{item.snippet.keyword}</span>
                </div>
              )}
            </div>
            <pre className="clip-pre">{item.snippet.content}</pre>
          </div>
        )}

        {item.kind === "file" && item.file && (
          <div className="pv-file">
            {loading && (
              <div className="pv-skeleton">
                <div className="skel-line w60" />
                <div className="skel-line w90" />
                <div className="skel-line w75" />
                <div className="skel-line w85" />
              </div>
            )}
            {!loading && preview?.kind === "image" && preview.image && (
              <div className="pv-img-wrap">
                <img src={preview.image} alt={preview.name} draggable={false} />
              </div>
            )}
            {!loading && preview?.kind === "text" && preview.text != null && (() => {
              const allLines = preview.text.split("\n");
              const shown = allLines.slice(0, 80);
              const isTruncated = allLines.length > 80 || (preview.size ?? 0) > 12_000;
              return (
                <div className="pv-code-wrap">
                  <pre className="pv-code">
                    {shown.map((line, idx) => (
                      <div key={idx} className="code-line">
                        <span className="code-ln">{idx + 1}</span>
                        <span className="code-txt">{line || " "}</span>
                      </div>
                    ))}
                  </pre>
                  {isTruncated && (
                    <div className="pv-trunc-note">
                      仅预览前 {shown.length} 行（上限 12 KB）
                    </div>
                  )}
                </div>
              );
            })()}
            {!loading && preview?.kind === "dir" && (
              <div className="pv-dir">
                <div className="pv-dir-count">
                  共 {preview.child_count}
                  {preview.child_count >= 500 ? "+" : ""} 个项目
                </div>
                <ul className="pv-dir-list">
                  {preview.children.map((ch) => {
                    const isSub = ch.endsWith("/");
                    return (
                      <li key={ch}>
                        {isSub ? <FolderIcon size={14} /> : <FileIcon size={14} />}
                        <span>{isSub ? ch.slice(0, -1) : ch}</span>
                      </li>
                    );
                  })}
                  {preview.children.length === 0 && <li className="muted">空文件夹</li>}
                </ul>
              </div>
            )}
            {!loading && (!preview || preview.kind === "binary") && (
              <div className="pv-hero compact">
                <div className="pv-hero-icon">{item.icon}</div>
                <div className="pv-hero-name">{item.file.name}</div>
                {preview?.ext && <div className="pv-hero-tag">{preview.ext.toUpperCase()} 文件</div>}
              </div>
            )}

            <div className="pv-meta-table compact">
              {!item.file.is_dir && (
                <div className="pv-meta-row">
                  <span>大小</span>
                  <span className="tabular">{formatBytes(preview?.size)}</span>
                </div>
              )}
              <div className="pv-meta-row">
                <span>修改时间</span>
                <span className="tabular">{formatDate(preview?.modified_ms)}</span>
              </div>
              <div className="pv-meta-row">
                <span>路径</span>
                <span className="mono">{item.file.path}</span>
              </div>
            </div>
          </div>
        )}

        {item.kind !== "calc" && item.kind !== "snippet" && item.kind !== "file" && (
          <div className="pv-generic">
            <div className="pv-hero compact">
              <div className={`pv-hero-icon${item.tone === "rose" ? " tone-rose" : ""}`}>{item.icon}</div>
              <div className="pv-hero-name">{item.title}</div>
              {item.trigger && <div className="pv-hero-tag mono">快捷指令：{item.trigger}</div>}
              {item.cmdHint && <div className="pv-hero-desc">{item.cmdHint}</div>}
            </div>

            <div className="pv-meta-table compact">
              {item.app?.path && (
                <div
                  className="pv-meta-row clickable"
                  title="点击复制路径"
                  onClick={() => onCopy(item.app!.path!, "已复制应用路径")}
                >
                  <span>安装路径</span>
                  <span className="mono">{item.app.path}</span>
                </div>
              )}
              {item.win && (
                <>
                  <div className="pv-meta-row">
                    <span>所属进程</span>
                    <span className="mono">{item.win.process || "—"}</span>
                  </div>
                  {item.win.exe && (
                    <div
                      className="pv-meta-row clickable"
                      title="点击复制路径"
                      onClick={() => onCopy(item.win!.exe!, "已复制程序路径")}
                    >
                      <span>程序路径</span>
                      <span className="mono">{item.win.exe}</span>
                    </div>
                  )}
                </>
              )}
              {item.bookmark && (
                <>
                  <div className="pv-meta-row">
                    <span>来源浏览器</span>
                    <span>{item.bookmark.browser}{item.bookmark.folder ? ` · ${item.bookmark.folder}` : ""}</span>
                  </div>
                  <div
                    className="pv-meta-row clickable"
                    title="点击复制链接"
                    onClick={() => onCopy(item.bookmark!.url, "已复制书签链接")}
                  >
                    <span>网址</span>
                    <span className="mono">{item.bookmark.url}</span>
                  </div>
                </>
              )}
              {!item.bookmark && item.url && (
                <div
                  className="pv-meta-row clickable"
                  title="点击复制链接"
                  onClick={() => onCopy(item.url!, "已复制链接")}
                >
                  <span>目标地址</span>
                  <span className="mono">{item.url}</span>
                </div>
              )}
              {item.proc && (
                <>
                  <div className="pv-meta-row">
                    <span>进程 PID</span>
                    <span className="mono">{item.proc.pid}</span>
                  </div>
                  <div className="pv-meta-row">
                    <span>内存占用</span>
                    <span className="tabular">{item.proc.mem_mb} MB</span>
                  </div>
                </>
              )}
              {!item.app?.path && !item.win && !item.bookmark && !item.url && !item.proc && item.subtitle && (
                <div className="pv-meta-row">
                  <span>说明</span>
                  <span>{item.subtitle}</span>
                </div>
              )}
            </div>

            <div className="pv-generic-actions">
              <button type="button" className="pv-cta" onClick={() => onTrigger(item)}>
                {item.kind === "app"
                    ? "启动应用"
                    : item.kind === "window"
                      ? "切换到该窗口"
                      : item.kind === "translate"
                        ? "打开翻译浮窗"
                        : item.kind === "web" || item.kind === "url" || item.kind === "bookmark"
                          ? "在浏览器打开"
                          : "立即执行"}
              </button>
              {canPin && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => onTogglePin(item.key, item.title)}
                >
                  {item.pinned ? "取消首页置顶" : "置顶到首页 (Ctrl+P)"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function SearchView({
  query,
  config,
  keyRef,
  showSeq,
  notify,
  enterMode,
  focusSearch,
  scope,
  systemDark = false,
  updateState = null,
  onSkipUpdate,
  peekDropdown = false,
  onCollapseDropdown,
  onDesiredHeight,
}: ViewProps & {
  scope: SearchScope;
  systemDark?: boolean;
  updateState?: UpdateState | null;
  onSkipUpdate?: (version: string) => void;
  peekDropdown?: boolean;
  onCollapseDropdown?: () => void;
  onDesiredHeight?: (height: number, settled: boolean) => void;
}) {
  const [apps, setApps] = useState<AppItem[]>([]);
  const [files, setFiles] = useState<FileHit[]>([]);
  const [fileSearchStatus, setFileSearchStatus] = useState<"loading" | "failed" | "done">("loading");
  const [windows, setWindows] = useState<OpenWindow[]>([]);
  const [procs, setProcs] = useState<ProcItem[]>([]);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [fxSnapshot, setFxSnapshot] = useState<FxRatesSnapshot | null>(null);
  const fxRates = fxSnapshot?.rates;
  const fxDate = fxSnapshot?.provider_updated_at || fxSnapshot?.updated_at;
  const fxLabel = fxSnapshot
    ? ({ live: "实时", cache: "缓存", stale: "过期缓存", fallback: "内置汇率" } as const)[fxSnapshot.source]
    : "内置汇率";
  const [alias, setAlias] = useState<{ id: string; name: string; text: string } | null>(null);
  const [pendingAction, setPendingAction] = useState<{ target: string; label: string; run: () => void; shortcut?: string } | null>(null);
  const [actOpen, setActOpen] = useState(false);
  const [actFilter, setActFilter] = useState("");
  const [actSel, setActSel] = useState(0);
  const actInputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const actListRef = useRef<HTMLDivElement>(null);

  const [sel, setSel] = useState(0);
  const selFromHoverRef = useRef(false);
  const setSelByHover = useCallback((idx: number) => {
    selFromHoverRef.current = true;
    setSel(idx);
  }, []);
  const setSelByKey = useCallback((updater: number | ((prev: number) => number)) => {
    selFromHoverRef.current = false;
    setSel(updater);
  }, []);
  const onHoverRow = useHoverSelect(setSelByHover);
  const onHoverAct = useHoverSelect(setActSel);
  const [evStatus, setEvStatus] = useState<EverythingStatus>({ running: false, installed: false, exe_path: null });
  const [evLaunching, setEvLaunching] = useState(false);
  const [evDismissed, setEvDismissed] = useState(false);
  const [evSeq, setEvSeq] = useState(0);
  const [indexStatus, setIndexStatus] = useState<{ building: boolean; scanned: number; generation: number; error: string | null } | null>(null);
  const indexGeneration = useRef<number | null>(null);
  const watchIndex = (scope === "files" || (scope === "all" && query.trim().length >= 2)) && !(config.use_everything && evStatus.running);
  useEffect(() => {
    if (!watchIndex) return;
    let alive = true;
    const poll = () => invoke<{ building: boolean; scanned: number; generation: number; error: string | null }>("file_index_status").then((status) => {
      if (!alive) return;
      if (indexGeneration.current !== null && indexGeneration.current !== status.generation) setEvSeq((n) => n + 1);
      indexGeneration.current = status.generation;
      setIndexStatus(status);
    }).catch(() => {});
    poll();
    const timer = window.setInterval(() => { if (document.hasFocus()) void poll(); }, 1000);
    window.addEventListener("focus", poll);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", poll);
    };
  }, [watchIndex, showSeq]);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [pvLoading, setPvLoading] = useState(false);
  const previewCache = useRef<Map<string, FilePreview>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);
  const [settledKey, setSettledKey] = useState("");
  const q = query.trim();
  const filesOnly = scope === "files";
  const ctxKey = `${scope}\0${q}\0${showSeq}`;
  const [resultContext, setResultContext] = useState({ q, scope });
  if (resultContext.q !== q || resultContext.scope !== scope) {
    setResultContext({ q, scope });
    setApps([]);
    setFiles([]);
    setWindows([]);
    setProcs([]);
    setBookmarks([]);
    setSnippets([]);
    setSel(0);
    setActOpen(false);
  }

  const currencyIntent = useMemo(() => scope === "all" && evaluateSmart(q)?.kind === "currency", [scope, q]);
  useEffect(() => {
    if (!currencyIntent) return;
    let alive = true;
    api.getFxRates().then((snap) => { if (alive) setFxSnapshot(snap); }).catch(() => {});
    return () => { alive = false; };
  }, [currencyIntent, showSeq]);

  const checkEverything = useCallback(() => {
    api.everythingStatus().then(setEvStatus).catch(() => {});
  }, []);

  useEffect(() => {
    checkEverything();
    setEvDismissed(false);
  }, [showSeq, scope, checkEverything]);

  const startEverything = () => {
    if (evLaunching) return;
    setEvLaunching(true);
    api
      .launchEverything()
      .then((ok) => {
        checkEverything();
        if (ok) setEvSeq((s) => s + 1);
        notify(ok ? "Everything 已启动，现已支持全盘极速搜索" : "已触发启动 Everything，请稍候片刻");
      })
      .catch((e) => notify(errText(e)))
      .finally(() => setEvLaunching(false));
  };

  // Cancel requests before paint when the input or scope changes.
  // Apps
  useLayoutEffect(() => {
    if (scope !== "all") return setApps([]);
    let alive = true;
    api
      .searchApps(q)
      .then((r) => {
        if (!alive) return;
        setApps(r);
      })
      .catch(console.error)
      .finally(() => {
        if (alive) setSettledKey(ctxKey);
      });
    return () => {
      alive = false;
    };
  }, [q, scope, showSeq, ctxKey, config.app_aliases, config.pinned_ids]);

  // Files
  useLayoutEffect(() => {
    if ((scope !== "all" && !filesOnly) || q.length < (filesOnly ? 1 : 2)) return;
    let alive = true;
    if (filesOnly) setFileSearchStatus("loading");
    const t = setTimeout(() => {
      api.searchFiles(q, filesOnly ? 40 : 6).then((r) => {
        if (!alive) return;
        setFiles(r);
        if (filesOnly) setFileSearchStatus("done");
      }).catch((e) => {
        if (!alive) return;
        console.error(e);
        if (filesOnly) setFileSearchStatus("failed");
      });
    }, 100);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, scope, filesOnly, showSeq, evSeq]);

  // Open Windows (debounced during main search to avoid Win32 EnumWindows on every keystroke)
  useLayoutEffect(() => {
    if (scope !== "windows" && !(scope === "all" && q.length >= 2)) return setWindows([]);
    let alive = true;
    const delay = scope === "windows" ? 0 : 80;
    const t = setTimeout(() => {
      api
        .listWindows(q)
        .then((r) => alive && setWindows(scope === "windows" ? r : r.slice(0, 4)))
        .catch(console.error)
        .finally(() => {
          if (alive && scope === "windows") setSettledKey(ctxKey);
        });
    }, delay);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, scope, showSeq, ctxKey]);

  // Running Processes (kill mode)
  useLayoutEffect(() => {
    if (scope !== "kill") return setProcs([]);
    let alive = true;
    const search = () => {
      api
        .listProcesses(q)
        .then((r) => alive && setProcs(r))
        .catch(console.error)
        .finally(() => {
          if (alive) setSettledKey(ctxKey);
        });
    };
    const t = q ? setTimeout(search, 80) : undefined;
    if (!q) search();
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, scope, showSeq, ctxKey]);

  // Bookmarks
  useLayoutEffect(() => {
    if (!config.bookmarks_enabled || (scope !== "bookmarks" && !(scope === "all" && q.length >= 2))) {
      return setBookmarks([]);
    }
    let alive = true;
    api
      .searchBookmarks(q, scope === "bookmarks" ? 40 : 5)
      .then((r) => alive && setBookmarks(r))
      .catch(console.error)
      .finally(() => {
        if (alive && scope === "bookmarks") setSettledKey(ctxKey);
      });
    return () => {
      alive = false;
    };
  }, [q, scope, config.bookmarks_enabled, showSeq, ctxKey]);

  // Snippets in main search
  useLayoutEffect(() => {
    if (scope !== "all" || !q) return setSnippets([]);
    let alive = true;
    api.snippetList(q).then((r) => alive && setSnippets(r.slice(0, 4))).catch(console.error);
    return () => {
      alive = false;
    };
  }, [q, scope, showSeq]);

  useEffect(() => {
    setSelByKey(0);
    setActOpen(false);
  }, [q, scope, showSeq, setSelByKey]);
  useEffect(() => {
    if (selFromHoverRef.current) return;
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const fail = (e: unknown) => notify(errText(e));
  const openUrl = (url: string) => api.openUrl(url).catch(fail);
  const webUrl = (tpl: string, text: string) => tpl.replace("{query}", encodeURIComponent(text));
  const copyStr = (text: string, msg = "已复制到剪贴板") =>
    api.copyText(text).then(() => notify(msg), fail);
  const reveal = (p: string) => api.revealPath(p).catch(fail);

  const openDirInShell = (dir: string, external = false) => {
    if (external) {
      api.openShellTerminal("", config.default_shell || "sh", dir).catch(fail);
      return;
    }
    api
      .updateConfig({ shell_cwd: dir })
      .catch(() => {})
      .finally(() => {
        enterMode("shell", "");
        notify(`终端目录已切至：${dir}`);
      });
  };

  const togglePinItem = (key: string, title: string) => {
    api.getConfig().then((fresh) => {
      const curPins = fresh.pinned_ids ?? [];
      const exists = curPins.includes(key);
      const next = exists ? curPins.filter((x) => x !== key) : [key, ...curPins];
      return api.updateConfig({ pinned_ids: next }).then(() => notify(exists ? `已取消置顶：${title}` : `已置顶到首页：${title}`));
    }).catch(fail);
  };

  const execSystem = useCallback(
    (action: string) => {
      api.runSystemAction(action).then((msg) => notify(msg), fail);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [notify],
  );

  const commands: Command[] = useMemo(
    () => [
      {
        id: "capture",
        title: "区域截图",
        subtitle: "框选区域或吸附窗口 · ss",
        detail: "支持像素微调、放大镜取色、标注和保存。",
        tone: "emerald",
        section: "截图与贴图",
        keys: ["ss", "jt", "截图", "screenshot"],
        icon: <CaptureIcon size={17} />,
        run: () => api.startScreenshot("capture").catch(fail),
      },
      {
        id: "capture-ocr",
        title: "截图 OCR",
        subtitle: "图文双栏提取文字 · ocr",
        detail: "支持左图右文校对编辑、实况划选，以及 HapiGo 风格静默复制模式。",
        tone: "emerald",
        section: "截图与贴图",
        keys: ["ocr", "识字", "截图 OCR"],
        icon: <ScanTextIcon size={17} />,
        run: () => api.startScreenshot("ocr").catch(fail),
      },
      {
        id: "capture-translate",
        title: "截图翻译",
        subtitle: "图文对照与原位翻译 · ssfy",
        detail: "默认独立文案框展示清晰译文，支持原文编辑重译、多引擎对比与原位覆盖切换。",
        tone: "emerald",
        section: "截图与贴图",
        keys: ["ssfy", "截图翻译"],
        icon: <TranslateIcon size={17} />,
        run: () => api.startScreenshot("translate").catch(fail),
      },
      {
        id: "capture-scroll",
        title: "长截图（滚动拼接）",
        subtitle: "框选区域后上下滚轮或自动滚动拼接，点「完成并预览」裁剪 · long",
        detail: "① 框选可滚动区域 → ② 在绿框内上下滚轮或点「自动滚动」（支持上滚/下滚）→ ③ 点「完成并预览」裁剪保存。",
        tone: "emerald",
        section: "截图与贴图",
        keys: ["long", "scroll", "cjt", "changjietu", "长截图", "滚动截图", "长图"],
        icon: <ScrollIcon size={17} />,
        run: () => api.startScreenshot("scroll").catch(fail),
      },
      {
        id: "capture-gif",
        title: "录制 GIF 动图",
        subtitle: "框选区域 → 点「开始录制」→ 点「结束录制」剪辑导出 · gif",
        detail: "进入浮动控制条后可设帧率、光标与 3 秒倒计时；录完点「结束录制」（或再按录制快捷键）即可裁剪首尾与压缩导出。",
        tone: "emerald",
        section: "截图与贴图",
        keys: ["gif", "luping", "lp", "录屏", "动图", "录制 GIF"],
        icon: <VideoIcon size={17} />,
        run: () => api.startScreenshot("gif").catch(fail),
      },
      {
        id: "capture-color",
        title: "屏幕取色器",
        subtitle: `放大镜逐像素取色并复制 HEX / RGB / HSL · pick${config.color_picker_hotkey ? ` / ${config.color_picker_hotkey}` : ""}`,
        detail: "无暗色遮罩还原真实色彩，左键取色复制，滚轮 / Shift / 1-3 切换格式，方向键 / WASD 逐像素微调。",
        tone: "amber",
        section: "截图与贴图",
        keys: ["pick", "eyedropper", "colorpicker", "quse", "qs", "xg", "取色", "取色器", "屏幕取色", "吸管", "拾色器"],
        icon: <PipetteIcon size={17} />,
        run: () => api.startScreenshot("color").catch(fail),
      },
      {
        id: "pin-clipboard",
        title: "剪贴板贴图",
        subtitle: "将剪贴板图片或文字置顶 · pin",
        detail: "可移动、缩放并调整透明度。",
        tone: "violet",
        section: "截图与贴图",
        keys: ["pin", "贴图", "剪贴板贴图"],
        icon: <FloatPinIcon size={17} />,
        run: () => api.pinFromClipboard().then(() => api.hide()).catch(fail),
      },
      {
        id: "files",
        title: "文件搜索",
        subtitle: config.use_everything
          ? evStatus.running
            ? "Everything 全盘毫秒检索 · 指令 f / Ctrl+1"
            : "Everything 未运行（当前使用内置索引）· 指令 f / Ctrl+1"
          : "本地目录文件检索 · 指令 f / Ctrl+1",
        detail: "输入 f + 空格（或 Ctrl+1）进入纯文件搜索，支持右侧实时预览代码、图片与目录。",
        trigger: "f",
        tone: "violet",
        keys: ["f", "/f", "find", "files", "wenjian", "wj", "文件"],
        icon: <FolderIcon size={17} />,
        run: () => enterMode("files"),
        enterable: true,
      },
      {
        id: "clipboard",
        title: "剪贴板历史",
        subtitle: `文本 / 图片 / 色值 / 文件双视图 · 指令 cb / Ctrl+2${config.clipboard_hotkey ? ` / ${config.clipboard_hotkey}` : ""}`,
        detail: "输入 cb + 空格（或 Ctrl+2）进入剪贴板历史，支持自动定时过期清理。",
        trigger: "cb",
        tone: "amber",
        keys: ["cb", "/cb", "/c", "clip", "clipboard", "jianqieban", "jqb", "剪贴板", "历史"],
        icon: <ClipboardIcon size={17} />,
        run: () => enterMode("clipboard"),
        enterable: true,
      },
      {
        id: "translate",
        title: "聚合翻译",
        subtitle: `Google / 微软 / 火山 / DeepL / DeepLX / AI 多引擎对比 · 指令 fy / Ctrl+3${config.translate_hotkey ? ` / ${config.translate_hotkey}` : ""}`,
        detail: "输入 fy + 空格（或 Ctrl+3）打开独立翻译浮窗，或任意软件划词按翻译快捷键。",
        trigger: "fy",
        tone: "emerald",
        keys: ["fy", "/fy", "/t", "tr", "translate", "fanyi", "翻译", "微软翻译", "Bing", "火山翻译", "DeepLX", "AI 翻译", "Magpie"],
        icon: <TranslateIcon size={17} />,
        run: () => enterMode("translate"),
        enterable: true,
      },
      {
        id: "calc",
        title: "计算与换算中心",
        subtitle: "全能计算、实时汇率、单位换算、进制与色值可视化面板 · 指令 = / Ctrl+9",
        detail: "点击即可选择币种、单位或四向进制联动；主搜索框也直接支持中文输入（如 100美元、512mb转gb、255转二进制）。",
        trigger: "=",
        tone: "amber",
        keys: ["=", "calc", "/calc", "js", "jsq", "hs", "jisuan", "huansuan", "计算", "计算器", "换算", "算术"],
        icon: <CalcIcon size={17} />,
        run: () => enterMode("calc"),
        enterable: true,
      },
      {
        id: "calc-fx",
        title: "实时汇率换算",
        subtitle: "支持 160+ 全球货币（含土耳其里拉）实时双向换算与自选同屏对照 · 可直接输 500里拉 / ₺299",
        detail: "支持可搜索币种选择、算式金额、双向反算与自选多币种同屏对照；主搜索框可直接输「500里拉」「₺299,99」「TRY/CNY」「里拉汇率」「100美元转里拉」。",
        trigger: "fx",
        tone: "amber",
        section: "计算与换算",
        keys: [
          "fx", "hl", "huilv", "meiyuan", "rmb", "usd", "cny", "eur", "jpy", "hkd",
          "try", "tl", "lira", "lila", "gbp", "krw", "twd", "thb", "sgd", "aud", "cad", "php", "brl", "aed",
          "汇率", "货币", "美元", "人民币", "日元", "欧元", "港币", "里拉", "土耳其里拉", "英镑", "韩元", "台币", "比索", "迪拉姆", "外币",
        ],
        icon: <CurrencyIcon size={17} />,
        run: () => enterMode("calc", "fx"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "calc-unit",
        title: "单位换算",
        subtitle: "长度、重量、存储、温度、时间、面积、体积、速度与 CSS · 可直接输 512mb / 37度",
        detail: "点选分类与单位即可查看同组全单位对照；主搜索框也可直接输「512mb转gb」「37度」「100斤」「10公里」。",
        trigger: "dw",
        tone: "amber",
        section: "计算与换算",
        keys: ["unit", "dw", "danwei", "changdu", "zhongliang", "wendu", "单位", "换算", "长度", "重量", "温度", "存储", "面积", "体积", "速度"],
        icon: <RulerIcon size={17} />,
        run: () => enterMode("calc", "unit"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "calc-radix",
        title: "进制转换",
        subtitle: "十进制、十六进制、二进制、八进制四框实时联动 · 可直接输 255转二进制",
        detail: "在任意进制框输入即可同步换算其他三项，无需记 0x / 0b 前缀。",
        trigger: "jz",
        tone: "amber",
        section: "计算与换算",
        keys: ["radix", "base", "jz", "jinzhi", "hex", "bin", "oct", "dec", "进制", "二进制", "十六进制", "八进制", "十进制"],
        icon: <BinaryIcon size={17} />,
        run: () => enterMode("calc", "radix"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "calc-color",
        title: "色值转换与调色",
        subtitle: "可视化调色盘、透明度调节与 HEX / RGB / HSL 实时互转 · 可直接输 #3b82f6",
        detail: "点色块直接调色，或粘贴 HEX / RGB / HSL 自动互转并一键复制。",
        trigger: "ys",
        tone: "amber",
        section: "计算与换算",
        keys: ["color", "ys", "sz", "yanse", "sezhi", "hex", "rgb", "hsl", "颜色", "色值", "配色", "调色"],
        icon: <PaletteIcon size={17} />,
        run: () => enterMode("calc", "color"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "snippets",
        title: "文本片段 (Snippets)",
        subtitle: "常用短语模板、动态变量与全局缩写展开 · 指令 sn / Ctrl+4",
        detail: "输入 sn + 空格（或 Ctrl+4）管理与回贴文本片段，支持 {date} / {clipboard} / {uuid} 变量。",
        trigger: "sn",
        tone: "indigo",
        keys: ["sn", "/sn", "snip", "snippets", "pianduan", "pd", "片段", "短语", "模板"],
        icon: <SnippetIcon size={17} />,
        run: () => enterMode("snippets"),
        enterable: true,
      },
      {
        id: "timestamp",
        title: "时间戳与日期推算 (Timestamp)",
        subtitle: "秒/毫秒双向转换、当日零点戳、日期加减推算 · 指令 ts / Ctrl+5",
        detail: "输入 ts + 空格（如 ts 1764300000 或 ts +7d）进入独立时间戳工具，内置实时秒/毫秒时钟。",
        trigger: "ts",
        tone: "amber",
        keys: ["ts", "/ts", "timestamp", "time", "date", "shijianchuo", "sjc", "riqi", "时间戳", "时间", "日期"],
        icon: <ClockIcon size={17} />,
        run: () => enterMode("timestamp"),
        enterable: true,
      },
      {
        id: "devtools",
        title: "开发工具箱",
        subtitle: "JSON 格式化、Base64/URL、JWT 解析、MD5/SHA256、UUID 与强密码 · 指令 dev / Ctrl+6",
        detail: "输入 dev + 空格（或 Ctrl+6）打开纯本地开发工具箱。",
        trigger: "dev",
        tone: "sky",
        keys: ["dev", "/dev", "tool", "tools", "json", "base64", "b64", "jwt", "uuid", "hash", "pwd", "password", "gongju", "gj", "开发", "工具"],
        icon: <CodeIcon size={17} />,
        run: () => enterMode("devtools"),
        enterable: true,
      },
      {
        id: "windows",
        title: "切换已打开窗口",
        subtitle: "搜索当前打开的所有窗口标题瞬间切换 · 指令 w",
        detail: "输入 w + 空格 查看并搜索当前所有可见窗口。",
        trigger: "w",
        tone: "sky",
        keys: ["w", "/w", "win", "window", "windows", "chuangkou", "ck", "窗口", "切换"],
        icon: <WindowIcon size={17} />,
        run: () => enterMode("windows"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "bookmarks",
        title: "浏览器书签",
        subtitle: "直达 Edge / Chrome / Brave 本地书签 · 指令 bm",
        detail: "输入 bm + 空格 仅搜索浏览器书签，支持中文拼音首字母。",
        trigger: "bm",
        tone: "sky",
        keys: ["bm", "/bm", "bookmark", "bookmarks", "shuqian", "sq", "书签"],
        icon: <BookmarkIcon size={17} />,
        run: () => enterMode("bookmarks"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "ip",
        title: "IP 与网络工具",
        subtitle: "查看本机多网卡 IP、直连/代理公网出口、查域名/IP 归属地与 CIDR 子网 · 指令 ip / Ctrl+8",
        detail: "输入 ip + 空格（或直接回车）进入独立 IP 工具，支持查询任意 IP / 域名或计算子网掩码。",
        trigger: "ip",
        tone: "sky",
        keys: ["ip", "/ip", "myip", "lan", "wan", "cidr", "dns", "wangluo", "wl", "wangka", "网络", "网卡", "公网"],
        icon: <GlobeIcon size={17} />,
        run: () => enterMode("ip"),
        enterable: true,
      },
      {
        id: "shell",
        title: "执行 Shell 命令",
        subtitle: "支持 sh / Bash、PowerShell、pwsh、CMD、WSL · 指令 > / sh / Ctrl+7",
        detail: "输入 > 或 sh + 空格（或 Ctrl+7）直接运行终端命令，支持内联输出与外部终端。",
        trigger: ">",
        tone: "slate",
        keys: [">", "sh", "bash", "shell", "/sh", "cmd", "ps", "pwsh", "wsl", "zhongduan", "zd", "终端", "命令行"],
        icon: <TerminalIcon size={17} />,
        run: () => enterMode("shell"),
        enterable: true,
      },
      {
        id: "kill",
        title: "结束进程 (Kill Process)",
        subtitle: "按内存占用查看并结束卡死进程 · 指令 kill",
        detail: "输入 kill + 空格 搜索运行中的进程并强制终止（需二次确认）。",
        trigger: "kill",
        tone: "rose",
        keys: ["kill", "/kill", "proc", "process", "jincheng", "jc", "进程", "结束"],
        icon: <CpuIcon size={17} />,
        run: () => enterMode("kill"),
        enterable: true,
        hiddenWhenEmpty: true,
      },
      {
        id: "settings",
        title: "偏好设置",
        subtitle: "热键、主题、剪贴板清理、Everything、书签与默认 Shell 终端",
        detail: "随时按 Ctrl+, 打开偏好设置窗口。",
        trigger: "Ctrl+,",
        tone: "slate",
        keys: ["settings", "preferences", "shezhi", "sz", "设置"],
        icon: <SettingsIcon size={17} />,
        run: () => api.openSettings(),
      },
      {
        id: "check-update",
        title: "检查更新",
        subtitle: "从 GitHub Releases 检查 Ctrl Ctrl 新版本并一键升级",
        detail: "打开设置「关于」页并检查最新版本，支持安装版与便携版校验升级。",
        tone: "sky",
        keys: ["update", "upgrade", "version", "gengxin", "shengji", "gx", "sj", "更新", "升级", "检查更新", "新版本"],
        icon: <RefreshIcon size={17} />,
        run: () => {
          void api.openSettings("about").catch(fail);
          void api.updaterCheck().catch(() => {});
        },
        hiddenWhenEmpty: true,
      },
      {
        id: "reindex",
        title: "重建全部索引",
        subtitle: "重新扫描应用、本地文件与浏览器书签",
        detail: "后台刷新索引，不影响当前操作。",
        tone: "sky",
        keys: ["reindex", "refresh", "chongjian", "suoyin", "cjsy", "索引"],
        icon: <RefreshIcon size={17} />,
        run: () => {
          api.reindex();
          notify("正在后台重建全部索引…");
        },
        hiddenWhenEmpty: true,
      },
      // ---------------- Daily Windows System Operations ----------------
      {
        id: "sys:lock",
        title: "锁定屏幕",
        subtitle: "立即锁定 Windows 桌面",
        detail: "调用系统 LockWorkStation 立即锁屏。",
        tone: "amber",
        section: "系统操作",
        kind: "system",
        keys: ["lock", "suoping", "sp", "锁屏", "锁定"],
        icon: <LockIcon size={17} />,
        run: () => execSystem("lock"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:sleep",
        title: "睡眠",
        subtitle: "让电脑进入低功耗睡眠状态",
        detail: "进入 Windows 睡眠状态，按任意键快速唤醒。",
        tone: "indigo",
        section: "系统操作",
        kind: "system",
        keys: ["sleep", "shuimian", "sm", "睡眠", "待机"],
        icon: <MoonIcon size={17} />,
        run: () => execSystem("sleep"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:hibernate",
        title: "休眠",
        subtitle: "保存内存到硬盘并断电休眠",
        detail: "需要系统已启用休眠功能。",
        tone: "indigo",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["hibernate", "xiumian", "xm", "休眠"],
        icon: <MoonIcon size={17} />,
        run: () => execSystem("hibernate"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:screenoff",
        title: "关闭显示器（息屏）",
        subtitle: "熄灭显示器但保持电脑运行",
        detail: "移动鼠标或按键即可重新点亮屏幕。",
        tone: "slate",
        section: "系统操作",
        kind: "system",
        keys: ["screenoff", "display", "xiping", "xp", "息屏", "关屏", "显示器"],
        icon: <MoonIcon size={17} />,
        run: () => execSystem("screenoff"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:shutdown",
        title: "关机",
        subtitle: "立即关闭计算机（需二次确认）",
        detail: "按 Enter 打开确认框，按 Tab 选中确认后再按 Enter 关机。",
        tone: "rose",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["shutdown", "poweroff", "guanji", "gj", "关机", "关闭电脑"],
        icon: <PowerIcon size={17} />,
        run: () => execSystem("shutdown"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:restart",
        title: "重启电脑",
        subtitle: "立即重新启动 Windows（需二次确认）",
        detail: "按 Enter 打开确认框，按 Tab 选中确认后再按 Enter 重启。",
        tone: "rose",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["restart", "reboot", "chongqi", "cq", "重启", "重新启动"],
        icon: <RefreshIcon size={17} />,
        run: () => execSystem("restart"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:signout",
        title: "注销当前用户",
        subtitle: "退出当前 Windows 登录会话（需二次确认）",
        detail: "将关闭当前会话的所有程序并返回登录界面。",
        tone: "rose",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["signout", "logout", "zhuxiao", "zx", "注销"],
        icon: <PowerIcon size={17} />,
        run: () => execSystem("signout"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:empty_trash",
        title: "清空回收站",
        subtitle: "永久清空 Windows 回收站（需二次确认）",
        detail: "将清空所有磁盘的回收站文件。",
        tone: "amber",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["empty", "trash", "recycle", "huishouzhan", "hsz", "清空", "回收站"],
        icon: <TrashIcon size={17} />,
        run: () => execSystem("empty_trash"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:toggle_theme",
        title: "切换系统深色 / 浅色模式",
        subtitle: "一键切换 Windows 全局应用与任务栏明暗主题",
        detail: "同步切换系统任务栏、应用主题及 Ctrl Ctrl 托盘小图标。",
        tone: "violet",
        section: "系统操作",
        kind: "system",
        keys: ["theme", "dark", "light", "shense", "qianse", "zhuti", "深色", "浅色", "主题", "暗黑"],
        icon: <MoonIcon size={17} />,
        run: () => execSystem("toggle_theme"),
        hiddenWhenEmpty: true,
      },
      {
        id: "pipe:theme_hardware",
        title: "切换主题：复古键帽（默认）",
        subtitle: "Ctrl. 同款暖米白键帽 + 碳黑像素字 + 朱红方点",
        detail: "立即生效并同步至全部 Ctrl Ctrl 窗口。",
        tone: "amber",
        section: "系统操作",
        kind: "command",
        keys: ["theme", "hardware", "keycap", "retro", "jianmao", "mubai", "mibei", "键帽", "复古", "米白", "米色", "默认", "主题", "换肤"],
        icon: <SettingsIcon size={17} />,
        run: () => {
          api
            .updateConfig({ theme: "hardware" })
            .then(() => notify("已切换主题：复古键帽（默认）"))
            .catch(fail);
        },
        hiddenWhenEmpty: true,
      },
      {
        id: "pipe:theme_light",
        title: "切换主题：极简浅白（白天）",
        subtitle: "高对比亮色精修界面，适合白天光线充足环境",
        detail: "立即生效并同步至全部 Ctrl Ctrl 窗口。",
        tone: "sky",
        section: "系统操作",
        kind: "command",
        keys: ["theme", "light", "day", "white", "baitian", "qianbai", "liangse", "白天", "浅白", "亮色", "主题", "换肤"],
        icon: <SunIcon size={17} />,
        run: () => {
          api
            .updateConfig({ theme: "light" })
            .then(() => notify("已切换主题：极简浅白（白天）"))
            .catch(fail);
        },
        hiddenWhenEmpty: true,
      },
      {
        id: "pipe:theme_dark",
        title: "切换主题：深炭键帽（夜晚）",
        subtitle: "夜间深炭 PBT 键帽 + 暖象牙字 + 信号朱红，低干扰夜间工作台",
        detail: "立即生效并同步至全部 Ctrl Ctrl 窗口。",
        tone: "slate",
        section: "系统操作",
        kind: "command",
        keys: ["theme", "dark", "obsidian", "night", "charcoal", "tanhei", "shense", "anhei", "深炭", "炭黑", "键帽", "深色", "夜间", "夜晚", "主题", "换肤"],
        icon: <MoonIcon size={17} />,
        run: () => {
          api
            .updateConfig({ theme: "dark" })
            .then(() => notify("已切换主题：深炭键帽（夜晚）"))
            .catch(fail);
        },
        hiddenWhenEmpty: true,
      },
      {
        id: "pipe:theme_system",
        title: "切换主题：跟随系统明暗",
        subtitle: "随 Windows 11 自动在极简浅白与极简炭黑间切换",
        detail: "白天自动极简浅白，夜晚自动极简炭黑。",
        tone: "indigo",
        section: "系统操作",
        kind: "command",
        keys: ["theme", "system", "auto", "gensui", "zidong", "跟随系统", "自动明暗", "主题"],
        icon: <MoonIcon size={17} />,
        run: () => {
          api
            .updateConfig({ theme: "system" })
            .then(() => notify("已切换主题：跟随系统自动明暗"))
            .catch(fail);
        },
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:mute",
        title: "静音 / 取消静音",
        subtitle: "切换系统扬声器静音状态",
        detail: "发送系统媒体静音键。",
        tone: "sky",
        section: "系统操作",
        kind: "system",
        keys: ["mute", "volume", "jingyin", "jy", "静音", "音量"],
        icon: <VolumeIcon size={17} />,
        run: () => execSystem("mute"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:taskmgr",
        title: "打开任务管理器",
        subtitle: "启动 Windows 任务管理器",
        detail: "等同于 Ctrl+Shift+Esc。",
        tone: "slate",
        section: "系统操作",
        kind: "system",
        keys: ["taskmgr", "task", "renwuguanliqi", "rwglq", "任务管理器"],
        icon: <CpuIcon size={17} />,
        run: () => execSystem("taskmgr"),
        hiddenWhenEmpty: true,
      },
      {
        id: "sys:restart_explorer",
        title: "重启资源管理器",
        subtitle: "解决任务栏/桌面卡顿或图标刷新异常（需二次确认）",
        detail: "结束并重新拉起 explorer.exe。",
        tone: "amber",
        section: "系统操作",
        kind: "system",
        confirmNeeded: true,
        keys: ["explorer", "ziyuanguanliqi", "重启桌面", "资源管理器"],
        icon: <RefreshIcon size={17} />,
        run: () => execSystem("restart_explorer"),
        hiddenWhenEmpty: true,
      },
      {
        id: "quit",
        title: "退出 Ctrl Ctrl",
        subtitle: "按 Enter 退出程序",
        detail: "完全结束进程与全局热键监听。",
        tone: "rose",
        keys: ["quit", "exit", "tuichu", "tc", "退出"],
        icon: <PowerIcon size={17} />,
        run: () => api.quit(),
        hiddenWhenEmpty: true,
      },
    ],
    [config.use_everything, config.clipboard_hotkey, config.translate_hotkey, config.color_picker_hotkey, evStatus.running, enterMode, notify, execSystem],
  );

  const items: Item[] = useMemo(() => {
    const out: Item[] = [];
    const lq = q.toLowerCase();

    if (scope === "windows") {
      for (const w of windows) {
        out.push({
          key: `win:${w.hwnd}`,
          section: "已打开窗口",
          kind: "window",
          title: w.title,
          subtitle: w.exe ? `${w.process} · ${w.exe}` : w.process || undefined,
          icon: w.icon ? <img src={w.icon} alt="" draggable={false} /> : <WindowIcon size={17} />,
          tone: "sky",
          badge: "窗口",
          win: w,
          run: () => api.focusWindow(w.hwnd).catch(fail),
          alt: w.exe ? () => reveal(w.exe!) : undefined,
          copy: w.exe ? () => copyStr(w.exe!, "已复制程序路径") : undefined,
        });
      }
      return out;
    }

    if (scope === "kill") {
      for (const p of procs) {
        out.push({
          key: `proc:${p.pid}`,
          section: "运行中进程（按内存排序）",
          kind: "proc",
          title: p.name,
          subtitle: `PID ${p.pid} · 内存 ${p.mem_mb} MB`,
          icon: <CpuIcon size={17} />,
          tone: "rose",
          badge: `${p.mem_mb} MB`,
          confirmNeeded: true,
          proc: p,
          run: () =>
            api.killProcess(p.pid).then(() => {
              notify(`已结束进程 ${p.name} (PID ${p.pid})`);
              setProcs((prev) => prev.filter((x) => x.pid !== p.pid));
            }, fail),
        });
      }
      return out;
    }

    if (scope === "bookmarks") {
      for (const b of bookmarks) {
        out.push({
          key: `bm:${b.url}`,
          section: "浏览器书签",
          kind: "bookmark",
          title: b.title,
          subtitle: `${b.browser}${b.folder ? ` · ${b.folder}` : ""} · ${b.url}`,
          url: b.url,
          icon: <BookmarkIcon size={16} />,
          tone: "sky",
          badge: b.browser,
          bookmark: b,
          run: () => api.openBookmark(b.url).catch(fail),
          copy: () => copyStr(b.url, "已复制书签链接"),
        });
      }
      return out;
    }

    const pinnedIds = config.pinned_ids ?? [];
    const pinnedSet = new Set(pinnedIds);
    const toCmdItem = (c: Command, forceSection?: string): Item => {
      const key = "cmd:" + c.id;
      const isPin = pinnedSet.has(key);
      return {
        key,
        section: forceSection ?? (c.section ?? "快捷指令"),
        kind: c.kind ?? "command",
        title: c.title,
        subtitle: c.subtitle,
        cmdHint: c.detail,
        trigger: c.trigger,
        confirmNeeded: c.confirmNeeded,
        pinned: isPin,
        icon: c.icon,
        tone: c.tone,
        badge: c.kind === "system" ? "系统" : "指令",
        run: c.run,
        tab: c.enterable ? c.run : undefined,
      };
    };

    if (scope === "catalog") {
      const matched = lq
        ? commands.filter(
            (c) =>
              c.keys.some((k) => k.startsWith(lq)) ||
              c.title.toLowerCase().includes(lq) ||
              c.subtitle.toLowerCase().includes(lq),
          )
        : commands;
      return matched.map((c) => toCmdItem(c));
    }

    if (scope === "all") {
      // "g keyword" style web searches
      const m = q.match(/^(\S+)\s+(.+)$/);
      const ws = m && config.web_searches.find((w) => w.keyword.toLowerCase() === m[1].toLowerCase());
      if (m && ws) {
        const url = webUrl(ws.url, m[2]);
        out.push({
          key: "ws",
          section: "网页搜索",
          kind: "web",
          title: `${ws.name} 搜索：${m[2]}`,
          subtitle: url,
          url,
          icon: <GlobeIcon size={17} />,
          tone: "sky",
          badge: "网页",
          run: () => openUrl(url),
        });
      }

      // Quick jump into standalone IP tool if query looks like an IPv4 address or CIDR
      if (/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(q)) {
        out.push({
          key: "ip-jump",
          section: "IP 工具",
          kind: "command",
          title: q.includes("/") ? `在 IP 工具中计算子网 ${q}` : `在 IP 工具中查询 ${q} 归属地`,
          subtitle: "查看地理位置、运营商、ASN 或 CIDR 子网掩码范围",
          trigger: "ip",
          icon: <GlobeIcon size={17} />,
          tone: "sky",
          badge: "IP",
          run: () => enterMode("ip", q),
          tab: () => enterMode("ip", q),
        });
      }

      // Quick jump into standalone Timestamp tool if query looks like a 10/13-digit Unix timestamp
      if (/^\d{10}(\d{3})?$/.test(q)) {
        out.push({
          key: "ts-jump",
          section: "时间戳工具",
          kind: "command",
          title: `在 Timestamp 工具中解析 ${q}`,
          subtitle: "查看本地时间、UTC、当日零点戳并进行日期加减推算",
          trigger: "ts",
          icon: <ClockIcon size={17} />,
          tone: "amber",
          badge: "时间戳",
          run: () => enterMode("timestamp", q),
          tab: () => enterMode("timestamp", q),
        });
      }

      // Smart calculator & converter
      const calc = evaluateSmart(q, fxRates);
      if (calc) {
        out.push({
          key: "calc",
          section: calc.label,
          kind: "calc",
          title: `= ${calc.value}`,
          subtitle: `${calc.expr}${calc.kind === "currency" ? ` · ${fxLabel}${fxDate ? ` · ${new Date(fxDate).toLocaleDateString()}` : ""}` : ""} · Enter 复制 · Tab 打开换算面板`,
          calc,
          icon: <CalcIcon size={17} />,
          tone: "amber",
          badge: calc.label,
          run: () => copyStr(calc.copyValue, `已复制 ${calc.copyValue}`),
          copy: () => copyStr(calc.copyValue, `已复制 ${calc.copyValue}`),
          tab: () => enterMode("calc", q),
        });
      }

      if (URL_RE.test(q) && !q.includes(" ")) {
        const url = /^https?:\/\//i.test(q) ? q : `https://${q}`;
        out.push({
          key: "url",
          section: "网址直达",
          kind: "url",
          title: url,
          subtitle: "在默认浏览器中打开",
          url,
          icon: <LinkIcon size={17} />,
          tone: "sky",
          badge: "网址",
          run: () => openUrl(url),
        });
      }

      const cmds = lq
        ? lq === "/"
          ? commands
          : commands.filter((c) => c.keys.some((k) => k.startsWith(lq)) || c.title.toLowerCase().includes(lq))
        : [];

      const exactCmds = lq && lq !== "/" ? cmds.filter((c) => c.keys.includes(lq) || c.title.toLowerCase() === lq) : [];
      const otherCmds = lq ? cmds.filter((c) => !exactCmds.includes(c)) : [];
      const appItems: Item[] = apps.map((a) => {
        const key = "app:" + a.id;
        const isPin = pinnedSet.has(key);
        return {
          key,
          section: lq ? "应用程序" : isPin ? "已置顶" : "常用应用",
          kind: "app",
          title: a.name,
          subtitle: a.path ?? (lq ? "系统 / 商店应用" : "最近高频使用"),
          pinned: isPin,
          icon: a.icon ? <img src={a.icon} alt="" draggable={false} /> : <AppIcon size={18} />,
          tone: "indigo",
          badge: "应用",
          app: a,
          run: () => api.launchApp(a.id, q).catch(fail),
          alt: a.path ? () => reveal(a.path!) : undefined,
          copy: a.path ? () => copyStr(a.path!, "已复制应用路径") : () => copyStr(a.name, "已复制应用名称"),
        };
      });

      const winItems: Item[] = windows.map((w) => ({
        key: `win:${w.hwnd}`,
        section: "打开的窗口",
        kind: "window",
        title: w.title,
        subtitle: w.exe ? `${w.process} · ${w.exe}` : w.process || "窗口",
        icon: w.icon ? <img src={w.icon} alt="" draggable={false} /> : <WindowIcon size={16} />,
        tone: "sky",
        badge: "窗口",
        win: w,
        run: () => api.focusWindow(w.hwnd).catch(fail),
        alt: w.exe ? () => reveal(w.exe!) : undefined,
        copy: w.exe ? () => copyStr(w.exe!, "已复制程序路径") : undefined,
      }));

      const snipItems: Item[] = snippets.map((s) => ({
        key: `snip:${s.id}`,
        section: "文本片段",
        kind: "snippet",
        title: s.name,
        subtitle: s.content.replace(/\s+/g, " ").slice(0, 60),
        trigger: s.keyword || undefined,
        icon: <SnippetIcon size={16} />,
        tone: "indigo",
        badge: "片段",
        snippet: s,
        run: () => api.snippetPaste(s.id).catch(fail),
      }));

      const bmItems: Item[] = bookmarks.map((b) => ({
        key: `bm:${b.url}`,
        section: "浏览器书签",
        kind: "bookmark",
        title: b.title,
        subtitle: `${b.browser} · ${b.url}`,
        url: b.url,
        icon: <BookmarkIcon size={16} />,
        tone: "sky",
        badge: b.browser,
        bookmark: b,
        run: () => api.openBookmark(b.url).catch(fail),
        copy: () => copyStr(b.url, "已复制书签链接"),
      }));

      const buildUpdateItem = (): Item | null => {
        const upd = updateState?.update;
        if (!updateState || !upd) return null;
        const skipped = Boolean(
          config.skipped_update_version && config.skipped_update_version === upd.version,
        );
        const visible =
          (updateState.phase === "available" && !skipped) ||
          updateState.phase === "downloading" ||
          updateState.phase === "verifying" ||
          updateState.phase === "installing";
        if (!visible) return null;

        const summary =
          upd.notes
            .split(/\r?\n/)
            .map((l) => l.replace(/^[-*#>\s]+/, "").trim())
            .find(Boolean) ?? "";
        const pct =
          updateState.total && updateState.total > 0
            ? Math.min(100, Math.round((updateState.downloaded / updateState.total) * 100))
            : null;
        const canAutoInstall = Boolean(upd.asset_url && upd.checksums_url);
        const isPortable = updateState.install_kind === "portable";

        const title =
          updateState.phase === "downloading"
            ? `正在下载 Ctrl Ctrl v${upd.version}${pct != null ? ` · ${pct}%` : ""}`
            : updateState.phase === "verifying"
              ? `正在校验 Ctrl Ctrl v${upd.version}…`
              : updateState.phase === "installing"
                ? `正在升级 Ctrl Ctrl v${upd.version}…`
                : `更新到 Ctrl Ctrl v${upd.version}`;

        const subtitle =
          updateState.phase === "downloading"
            ? `${formatBytes(updateState.downloaded)}${updateState.total ? ` / ${formatBytes(updateState.total)}` : ""} · 回车查看详情，Ctrl+K 可取消`
            : updateState.phase === "verifying"
              ? "正在核对 SHA256SUMS.txt 校验和，完成后自动应用…"
              : updateState.phase === "installing"
                ? isPortable
                  ? "已替换新版程序，即将自动重启…"
                  : "已启动 NSIS 安装向导，当前应用即将退出…"
                : [
                    summary ||
                      (isPortable
                        ? "便携版校验 SHA-256 后自动替换重启"
                        : "安装版校验 SHA-256 后启动升级向导"),
                    upd.asset_size ? formatBytes(upd.asset_size) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");

        const badge =
          updateState.phase === "downloading"
            ? pct != null
              ? `${pct}%`
              : "下载中"
            : updateState.phase === "verifying"
              ? "校验中"
              : updateState.phase === "installing"
                ? "安装中"
                : "新版本";

        return {
          key: `update:${upd.version}`,
          section: "版本更新",
          kind: "update",
          title,
          subtitle,
          icon: <RefreshIcon size={17} />,
          tone: "accent",
          badge,
          run: () => {
            if (updateState.phase === "available" && canAutoInstall) {
              api.updaterDownloadAndInstall().catch(fail);
            } else {
              api.openSettings("about").catch(fail);
            }
          },
          alt: () => api.openSettings("about").catch(fail),
        };
      };

      const updateItem = buildUpdateItem();

      if (lq) {
        const updVer = updateState?.update?.version.toLowerCase() ?? "";
        const matchUpdate =
          updateItem &&
          ["update", "upgrade", "gx", "sj", "gengxin", "shengji", "更新", "升级", "新版本", updVer].some(
            (k) => k && (k.includes(lq) || lq.includes(k)),
          );
        out.push(
          ...(matchUpdate && updateItem ? [updateItem] : []),
          ...exactCmds.map((c) => toCmdItem(c)),
          ...appItems,
          ...winItems,
          ...otherCmds.map((c) => toCmdItem(c)),
          ...snipItems,
          ...bmItems,
        );
      } else {
        const cmdByKey = new Map(commands.map((c) => ["cmd:" + c.id, c]));
        const appByKey = new Map(appItems.map((a) => [a.key, a]));
        const pinnedItems: Item[] = [];
        for (const id of pinnedIds) {
          const cmd = cmdByKey.get(id);
          if (cmd) {
            pinnedItems.push(toCmdItem(cmd, "已置顶"));
            continue;
          }
          const app = appByKey.get(id);
          if (app) pinnedItems.push(app);
        }
        const recentApps = appItems.filter((a) => !a.pinned).slice(0, 5);
        const catalogEntry: Item = {
          key: "cmd:catalog",
          section: "更多功能",
          kind: "command",
          title: "全部功能与系统指令",
          subtitle: `截图贴图、窗口切换、进程管理、系统电源等 · 共 ${commands.length} 项`,
          trigger: "/",
          icon: <GridIcon size={17} />,
          tone: "slate",
          badge: "目录",
          run: () => enterMode("catalog"),
          tab: () => enterMode("catalog"),
        };
        if (updateItem) out.push(updateItem);
        out.push(...pinnedItems, ...recentApps, catalogEntry);
      }
    }

    for (const f of files) {
      out.push({
        key: "file:" + f.path,
        section: filesOnly ? "匹配文件" : "本地文件",
        kind: "file",
        title: f.name,
        subtitle: f.path,
        icon: f.icon ? <img src={f.icon} alt="" draggable={false} /> : f.is_dir ? <FolderIcon size={17} /> : <FileIcon size={17} />,
        tone: f.is_dir ? "amber" : "violet",
        badge: f.is_dir ? "文件夹" : "文件",
        file: f,
        run: () => api.openPath(f.path).catch(fail),
        alt: () => api.revealPath(f.path).catch(fail),
        copy: () => copyStr(f.path, "已复制文件路径"),
      });
    }

    if (scope === "all" && q && q !== "/") {
      const def = config.web_searches[0];
      if (def) {
        const url = webUrl(def.url, q);
        out.push({
          key: "ws-default",
          section: "更多操作",
          kind: "web",
          title: `使用 ${def.name} 搜索 “${q}”`,
          subtitle: url,
          url,
          icon: <GlobeIcon size={17} />,
          tone: "sky",
          badge: "网页",
          run: () => openUrl(url),
        });
      }
      out.push({
        key: "tr",
        section: "更多操作",
        kind: "translate",
        title: `翻译 “${q}”`,
        subtitle: "使用已启用的多引擎立即翻译",
        cmdHint: "按 Enter 或 Tab 在独立翻译浮窗中打开。",
        icon: <TranslateIcon size={17} />,
        tone: "emerald",
        badge: "翻译",
        run: () => enterMode("translate", q),
        tab: () => enterMode("translate", q),
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, scope, apps, files, windows, procs, bookmarks, snippets, fxRates, fxLabel, fxDate, config, commands, updateState]);

  useEffect(() => {
    if (sel >= items.length && items.length > 0) setSel(items.length - 1);
  }, [items.length, sel]);

  const cur = items[sel];

  useLayoutEffect(() => {
    setPendingAction(action => action?.target === cur?.key ? action : null);
    setAlias(null);
  }, [cur?.key]);

  useLayoutEffect(() => {
    setPendingAction(null);
    setAlias(null);
  }, [showSeq, q, scope]);

  const dismissAlias = () => {
    setAlias(null);
    focusSearch();
  };
  const saveAlias = async () => {
    if (!alias) return;
    const names = [...new Set(alias.text.toLowerCase().split(/[\s,，]+/).filter(Boolean))];
    const taken = Object.entries(config.app_aliases ?? {}).some(([id, existing]) =>
      id !== alias.id && names.some(name => existing.includes(name)));
    if (taken) return notify("别名已被其他应用使用");
    try {
      await api.updateConfig({ app_aliases: { [alias.id]: names } });
      dismissAlias();
      notify(names.length ? "应用别名已保存" : "应用别名已清除");
    } catch (e) { fail(e); }
  };

  const triggerItem = (it: Item) => {
    if (it.confirmNeeded) {
      setSelByKey(items.indexOf(it));
      setPendingAction({ target: it.key, label: it.proc ? `结束进程 ${it.proc.name} (PID ${it.proc.pid})` : it.title, run: it.run });
    } else it.run();
  };
  const triggerPanelAction = (action: PanelAction) => {
    if (action.id === "alias") setActOpen(false);
    else closeActionPanel();
    if (action.danger && cur) setPendingAction({ target: cur.key, label: `${action.label}：${cur?.title ?? ""}`, run: action.run, shortcut: action.id === "trash" ? "Delete" : action.id === "close" ? "W" : undefined });
    else action.run();
  };

  useEffect(() => {
    if (!cur?.file) {
      setPreview(null);
      setPvLoading(false);
      return;
    }
    const path = cur.file.path;
    const cached = previewCache.current.get(path);
    if (cached) {
      setPreview(cached);
      setPvLoading(false);
      return;
    }
    let alive = true;
    setPvLoading(true);
    const t = setTimeout(() => {
      api
        .previewFile(path)
        .then((p) => {
          if (!alive) return;
          previewCache.current.set(path, p);
          // Cap large image previews at 12 and total previews at 60 to avoid memory bloat.
          if (p.kind === "image") {
            let imgCount = 0;
            for (const [k, v] of previewCache.current) {
              if (v.kind === "image") imgCount++;
              if (imgCount > 12) {
                previewCache.current.delete(k);
                imgCount--;
              }
            }
          }
          if (previewCache.current.size > 60) {
            const first = previewCache.current.keys().next().value;
            if (first) previewCache.current.delete(first);
          }
          setPreview(p);
          setPvLoading(false);
        })
        .catch(() => {
          if (alive) {
            setPreview(null);
            setPvLoading(false);
          }
        });
    }, 65);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [cur?.file?.path]);

  const panelActions: PanelAction[] = useMemo(() => {
    if (!cur) return [];
    const list: PanelAction[] = [];
    if (cur.kind === "file" && cur.file) {
      const f = cur.file;
      const dir = f.is_dir ? f.path : f.path.replace(/[\\/][^\\/]+$/, "") || f.path;
      const isExec = /\.(exe|bat|cmd|msi|lnk)$/i.test(f.name);
      list.push(
        { id: "open", label: f.is_dir ? "打开文件夹" : "打开文件", kbd: "↵", icon: <FolderIcon size={14} />, run: cur.run },
        { id: "reveal", label: "打开所在文件夹", kbd: "Ctrl+↵", icon: <FolderIcon size={14} />, run: () => reveal(f.path) },
        { id: "term", label: "在内置终端打开所在目录", kbd: "Ctrl+Shift+↵", icon: <TerminalIcon size={14} />, run: () => openDirInShell(dir, false) },
        { id: "ext-term", label: "在外部终端打开所在目录", kbd: "Alt+↵", icon: <TerminalIcon size={14} />, run: () => openDirInShell(dir, true) },
      );
      if (isExec) {
        list.push({ id: "admin", label: "以管理员身份运行", icon: <PowerIcon size={14} />, run: () => api.runAsAdmin(f.path).catch(fail) });
      }
      if (!f.is_dir) {
        list.push({ id: "openwith", label: "选择打开方式…", icon: <AppIcon size={14} />, run: () => api.openWithDialog(f.path).catch(fail) });
      }
      list.push(
        {
          id: "copy-entity",
          label: "复制文件实体（可直接粘贴至微信/目录）",
          kbd: "Ctrl+Shift+C",
          icon: <CopyIcon size={14} />,
          run: () => api.copyFileEntity(f.path).then(() => notify("已复制文件实体到剪贴板"), fail),
        },
        { id: "copy-path", label: "复制完整路径", kbd: "Ctrl+C", icon: <CopyIcon size={14} />, run: () => copyStr(f.path, "已复制文件路径") },
        { id: "copy-name", label: "复制名称", icon: <CopyIcon size={14} />, run: () => copyStr(f.name, "已复制名称") },
        {
          id: "trash",
          label: "移至回收站",
          kbd: "Ctrl+Del",
          danger: true,
          icon: <TrashIcon size={14} />,
          run: () =>
            api.trashFile(f.path).then(() => {
              notify(`已移至回收站：${f.name}`);
              setFiles((prev) => prev.filter((x) => x.path !== f.path));
            }, fail),
        },
      );
      return list;
    }

    if (cur.kind === "app" && cur.app) {
      const a = cur.app;
      const appDir = a.path ? a.path.replace(/[\\/][^\\/]+$/, "") || a.path : null;
      list.push({ id: "launch", label: "启动应用", kbd: "↵", icon: <AppIcon size={14} />, run: cur.run });
      list.push({ id: "alias", label: "编辑应用别名", icon: <AppIcon size={14} />,
        run: () => setAlias({ id: a.id, name: a.name, text: config.app_aliases?.[a.id]?.join("，") ?? "" }),
      });
      if (a.path) {
        list.push(
          { id: "reveal", label: "打开文件所在文件夹", kbd: "Ctrl+↵", icon: <FolderIcon size={14} />, run: () => reveal(a.path!) },
          { id: "admin", label: "以管理员身份运行", kbd: "Ctrl+Shift+↵", icon: <PowerIcon size={14} />, run: () => api.runAsAdmin(a.path!).catch(fail) },
        );
      }
      if (appDir) {
        list.push(
          { id: "term", label: "在内置终端打开应用目录", icon: <TerminalIcon size={14} />, run: () => openDirInShell(appDir, false) },
          { id: "ext-term", label: "在外部终端打开应用目录", icon: <TerminalIcon size={14} />, run: () => openDirInShell(appDir, true) },
        );
      }
      list.push({
        id: "pin",
        label: cur.pinned ? "取消首页置顶" : "置顶固定到首页",
        kbd: "Ctrl+P",
        icon: <PinIcon size={14} />,
        run: () => togglePinItem(cur.key, a.name),
      });
      if (a.path) {
        list.push({ id: "copy-path", label: "复制可执行文件路径", kbd: "Ctrl+C", icon: <CopyIcon size={14} />, run: () => copyStr(a.path!, "已复制应用路径") });
      }
      list.push({ id: "copy-name", label: "复制应用名称", icon: <CopyIcon size={14} />, run: () => copyStr(a.name, "已复制应用名称") });
      return list;
    }

    if (cur.kind === "update" && updateState?.update) {
      const upd = updateState.update;
      if (updateState.phase === "available") {
        list.push({ id: "update-now", label: `立即更新到 v${upd.version}`, kbd: "↵", icon: <RefreshIcon size={14} />, run: cur.run });
        list.push({ id: "update-detail", label: "查看更新详情", kbd: "Ctrl+↵", icon: <SettingsIcon size={14} />, run: () => api.openSettings("about").catch(fail) });
        if (onSkipUpdate) {
          list.push({
            id: "update-skip",
            label: `忽略 v${upd.version} 提醒`,
            icon: <XIcon size={14} />,
            run: () => onSkipUpdate(upd.version),
          });
        }
      } else if (updateState.phase === "downloading") {
        list.push({ id: "update-detail", label: "查看下载进度", kbd: "↵", icon: <SettingsIcon size={14} />, run: () => api.openSettings("about").catch(fail) });
        list.push({
          id: "update-cancel",
          label: "取消下载",
          danger: true,
          icon: <XIcon size={14} />,
          run: () => api.updaterCancelDownload().catch(fail),
        });
      } else {
        list.push({ id: "update-detail", label: "查看更新详情", kbd: "↵", icon: <SettingsIcon size={14} />, run: () => api.openSettings("about").catch(fail) });
      }
      return list;
    }

    if (cur.kind === "window" && cur.win) {
      const w = cur.win;
      list.push({ id: "focus", label: "切换到该窗口", kbd: "↵", icon: <WindowIcon size={14} />, run: cur.run });
      if (w.exe) {
        list.push({ id: "reveal", label: "打开所属程序所在文件夹", kbd: "Ctrl+↵", icon: <FolderIcon size={14} />, run: () => reveal(w.exe!) });
      }
      list.push({
        id: "close",
        label: "关闭该窗口",
        kbd: "Ctrl+W",
        danger: true,
        icon: <XIcon size={14} />,
        run: () => {
          api.closeWindowHandle(w.hwnd).then(() => notify(`已请求关闭窗口：${w.title}，请确认窗口是否关闭`), fail);
        },
      });
      if (w.exe) {
        list.push({ id: "copy-path", label: "复制程序路径", kbd: "Ctrl+C", icon: <CopyIcon size={14} />, run: () => copyStr(w.exe!, "已复制程序路径") });
      }
      return list;
    }

    list.push({ id: "run", label: "执行", kbd: "↵", icon: <AppIcon size={14} />, run: () => triggerItem(cur) });
    if (cur.alt) list.push({ id: "alt", label: "打开所在文件夹", kbd: "Ctrl+↵", icon: <FolderIcon size={14} />, run: cur.alt });
    if (cur.copy) list.push({ id: "copy", label: "复制", kbd: "Ctrl+C", icon: <CopyIcon size={14} />, run: cur.copy });
    if ((cur.kind === "command" || cur.kind === "system") && cur.key !== "cmd:catalog") {
      list.push({
        id: "pin",
        label: cur.pinned ? "取消首页置顶" : "置顶固定到首页",
        kbd: "Ctrl+P",
        icon: <PinIcon size={14} />,
        run: () => togglePinItem(cur.key, cur.title),
      });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur, config, updateState]);

  const filteredActions = useMemo(() => {
    const f = actFilter.trim().toLowerCase();
    if (!f) return panelActions;
    return panelActions.filter((a) => a.label.toLowerCase().includes(f) || (a.kbd ?? "").toLowerCase().includes(f));
  }, [panelActions, actFilter]);

  const openActionPanel = () => {
    if (!cur || panelActions.length === 0) return;
    setActFilter("");
    setActSel(0);
    setActOpen(true);
    setTimeout(() => actInputRef.current?.focus(), 15);
  };

  const closeActionPanel = useCallback(() => {
    setActOpen(false);
    focusSearch();
  }, [focusSearch]);

  useEffect(() => {
    if (!actOpen) return;
    const onWinKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape" || (e.ctrlKey && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        e.stopPropagation();
        closeActionPanel();
      }
    };
    window.addEventListener("keydown", onWinKey, true);
    return () => window.removeEventListener("keydown", onWinKey, true);
  }, [actOpen, closeActionPanel]);

  useScrollIntoView(actListRef, actSel);

  useLayoutEffect(() => {
    const dialog = confirmRef.current;
    if (!pendingAction || !dialog) return;
    dialog.showModal();
    const [cancel, confirm] = dialog.querySelectorAll("button");
    cancel.focus();
    const onKey = (e: KeyboardEvent) => {
      const shortcut = pendingAction.shortcut && e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey
        && e.key.toLowerCase() === pendingAction.shortcut.toLowerCase();
      if (e.key === "Tab") {
        e.preventDefault();
        (document.activeElement === cancel ? confirm : cancel).focus();
        return;
      }
      if (e.key === "Escape" || shortcut) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat && !e.isComposing) (shortcut ? confirm : cancel).click();
      } else if (e.key === "Enter" || e.key === " ") {
        if (e.repeat || e.isComposing || e.target !== document.activeElement ||
            (e.target !== cancel && e.target !== confirm)) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      dialog.close();
      focusSearch();
    };
  }, [pendingAction, focusSearch]);

  keyRef.current = (e) => {
    const n = items.length;
    if (e.ctrlKey && e.key.toLowerCase() === "k") {
      openActionPanel();
      return true;
    }
    if (e.key === "ArrowDown") {
      setSelByKey((s) => (n ? (s + 1) % n : 0));
      return true;
    }
    if (e.key === "ArrowUp") {
      setSelByKey((s) => (n ? (s - 1 + n) % n : 0));
      return true;
    }
    if (e.key === "Enter") {
      if (!cur) return true;
      if (e.ctrlKey && e.shiftKey) {
        if (cur.kind === "app" && cur.app?.path) api.runAsAdmin(cur.app.path).catch(fail);
        else if (cur.kind === "file" && cur.file) {
          const dir = cur.file.is_dir ? cur.file.path : cur.file.path.replace(/[\\/][^\\/]+$/, "") || cur.file.path;
          openDirInShell(dir, false);
        } else if (cur.alt) cur.alt();
        return true;
      }
      if (e.ctrlKey) {
        if (cur.alt) cur.alt();
        else notify("该项为系统或商店内置项，无本地文件夹可定位");
        return true;
      }
      if (e.altKey && cur.kind === "file" && cur.file) {
        const dir = cur.file.is_dir ? cur.file.path : cur.file.path.replace(/[\\/][^\\/]+$/, "") || cur.file.path;
        openDirInShell(dir, true);
        return true;
      }
      if (!e.repeat || !cur.confirmNeeded) triggerItem(cur);
      return true;
    }
    if (e.key === "Tab" && !e.shiftKey && cur?.tab) {
      cur.tab();
      return true;
    }
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c" && cur?.kind === "file" && cur.file) {
      api.copyFileEntity(cur.file.path).then(() => notify("已复制文件实体（可直接粘贴至微信/目录）"), fail);
      return true;
    }
    if (
      e.ctrlKey &&
      !e.altKey &&
      e.key.toLowerCase() === "p" &&
      cur &&
      cur.key !== "cmd:catalog" &&
      (cur.kind === "app" || cur.kind === "command" || cur.kind === "system")
    ) {
      togglePinItem(cur.key, cur.title);
      return true;
    }
    if (e.ctrlKey && e.key === "Delete" && cur?.kind === "file" && cur.file) {
      if (e.repeat) return true;
      const action = panelActions.find((a) => a.id === "trash");
      if (action) triggerPanelAction(action);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "w" && cur?.kind === "window" && cur.win) {
      if (e.repeat) return true;
      const action = panelActions.find((a) => a.id === "close");
      if (action) triggerPanelAction(action);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "c" && cur?.copy) {
      const inp = e.currentTarget;
      if (inp.selectionStart !== inp.selectionEnd) return false;
      cur.copy();
      return true;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      const target = items[Number(e.key) - 1];
      if (target && (!e.repeat || !target.confirmNeeded)) triggerItem(target);
      return true;
    }
    return false;
  };

  const actions: DockAction[] = [];
  if (cur) {
    // Place contextual secondary actions on the far left of the right-aligned dock so
    // the core buttons (更多操作 / 主操作 ↵ / Esc) stay fixed in place when switching
    // between desktop apps, store apps, commands, and web results.
    if (cur.alt) {
      actions.push({
        keycap: "Ctrl+↵",
        label: cur.kind === "update" ? "查看详情" : "打开所在文件夹",
        onClick: cur.alt,
      });
    }
    actions.push({
      keycap: "Ctrl+K",
      label: "更多操作",
      onClick: panelActions.length > 1 ? () => (actOpen ? closeActionPanel() : openActionPanel()) : undefined,
    });
    actions.push({
      keycap: "↵",
      label: cur.kind === "update"
          ? updateState?.phase === "available"
            ? "立即更新"
            : "查看详情"
          : cur.kind === "app"
          ? "启动"
          : cur.kind === "window"
            ? "切换窗口"
            : cur.kind === "proc"
              ? "结束进程"
              : cur.kind === "snippet"
                ? "展开粘贴"
                : cur.kind === "calc"
                  ? "复制"
                  : cur.kind === "system"
                    ? "执行"
                    : cur.kind === "command"
                      ? "进入"
                      : "打开",
      primary: true,
      onClick: () => triggerItem(cur),
    });
  }
  actions.push({
    keycap: "Esc",
    label: query ? "清空" : scope !== "all" ? "返回" : peekDropdown ? "收起" : "隐藏",
    onClick: () =>
      query
        ? enterMode(scope === "all" ? "search" : scope, "")
        : scope !== "all"
          ? enterMode("search")
          : peekDropdown && onCollapseDropdown
            ? onCollapseDropdown()
            : api.hide(),
  });

  let lastSection = "";
  const evMissing = config.use_everything && !evStatus.running;
  // Keep unified search as a clean, fast single-column list (like Spotlight / Alfred);
  // dedicated split-pane preview is reserved for Files mode (`f` / Ctrl+1).
  const showPreview = scope === "files";

  // Fallback so a slower OS query (e.g. kill/windows) never delays opening past 40ms.
  useEffect(() => {
    if (settledKey === ctxKey) return;
    if (scope === "catalog" || scope === "files" || (scope === "bookmarks" && !config.bookmarks_enabled)) {
      return;
    }
    const t = window.setTimeout(() => setSettledKey(ctxKey), 40);
    return () => clearTimeout(t);
  }, [settledKey, ctxKey, scope, config.bookmarks_enabled]);

  const isSettled =
    scope === "catalog" ||
    scope === "files" ||
    (scope === "bookmarks" && !config.bookmarks_enabled) ||
    settledKey === ctxKey;

  const desiredHeight = useMemo(() => {
    if (scope === "files") return MAIN_SEARCH_MAX_HEIGHT;
    const { skin } = resolveTheme(config.theme, systemDark);
    const tallChrome = skin === "hardware" || skin === "dark";
    const headerH = tallChrome ? 58 : 54;
    const quickStripH = scope === "all" && query === "" ? (tallChrome ? 40 : 36) : 0;
    const dockH = tallChrome ? 44 : 40;
    const chromeH = headerH + quickStripH + dockH;

    let sectionCount = 0;
    let prevSec = "";
    for (const it of items) {
      if (it.section !== prevSec) {
        sectionCount++;
        prevSec = it.section;
      }
    }

    const listH =
      items.length === 0
        ? 112
        : 16 + (sectionCount > 0 ? 23 + (sectionCount - 1) * 28 : 0) + items.length * 44 + 4;

    let bodyH = alias || pendingAction ? Math.max(210, listH) : listH;
    if (actOpen) {
      bodyH = Math.max(bodyH, Math.min(350, 104 + Math.max(1, filteredActions.length) * 32));
    }

    return Math.min(MAIN_SEARCH_MAX_HEIGHT, Math.ceil(chromeH + bodyH));
  }, [config.theme, systemDark, scope, query, items, actOpen, alias, pendingAction, filteredActions.length]);

  useLayoutEffect(() => {
    onDesiredHeight?.(desiredHeight, isSettled);
  }, [desiredHeight, isSettled, onDesiredHeight]);

  return (
    <div className="view">
      {filesOnly && evMissing && !evDismissed && (
        <div className="ev-banner">
          <span className="dot amber" />
          <span className="ev-banner-text">
            {evStatus.installed
              ? "Everything 未开启，当前已回退至内置目录索引（仅搜索设置中配置的目录）"
              : "未检测到 Everything，当前仅搜索内置索引目录"}
          </span>
          {evStatus.installed ? (
            <button type="button" className="ev-banner-btn" disabled={evLaunching} onClick={startEverything}>
              {evLaunching ? "启动中…" : "一键启动 Everything"}
            </button>
          ) : (
            <button type="button" className="ev-banner-btn" onClick={() => openUrl("https://www.voidtools.com/")}>
              前往下载
            </button>
          )}
          <button type="button" className="mini-btn" title="暂不提示" onClick={() => setEvDismissed(true)}>
            <XIcon size={13} />
          </button>
        </div>
      )}

      <div className={`split-body${showPreview ? "" : " single-pane"}`}>
        <div className="list-pane" ref={listRef}>
          {items.length === 0 && (
            <div className="empty-list" role="status">
              {q
                ? filesOnly && fileSearchStatus === "loading"
                  ? "正在搜索文件…"
                  : filesOnly && fileSearchStatus === "failed"
                    ? "文件搜索失败，请重新输入关键词重试"
                    : "没有找到匹配结果"
                : scope === "files"
                  ? "输入文件名关键词，即时预览内容"
                  : scope === "windows"
                    ? "没有可切换的可见窗口"
                    : scope === "bookmarks"
                      ? "未扫描到浏览器书签（可在设置中确认开启）"
                      : "输入关键词开始搜索"}
            </div>
          )}
          {items.map((it, i) => {
            const showSec = it.section !== lastSection;
            lastSection = it.section;
            const isNativeImg =
              it.kind === "app"
                ? !!it.app?.icon
                : it.kind === "file"
                  ? !!it.file?.icon
                  : it.kind === "window"
                    ? !!it.win?.icon
                    : false;
            return (
              <div key={it.key}>
                {showSec && <div className="sec-header">{it.section}</div>}
                <div
                  data-idx={i}
                  className={`row-item${i === sel ? " selected" : ""}`}
                  onMouseMove={(e) => i !== sel && onHoverRow(i, e)}
                  onClick={() => triggerItem(it)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setSel(i);
                    setActFilter("");
                    setActSel(0);
                    setActOpen(true);
                    setTimeout(() => actInputRef.current?.focus(), 15);
                  }}
                >
                  <div
                    className={`row-icon${
                      isNativeImg
                        ? " native"
                        : ` sq${it.tone === "rose" ? " tone-rose" : it.tone === "accent" ? " tone-accent" : ""}`
                    }`}
                  >
                    {it.icon}
                  </div>
                  <div className="row-text">
                    <div className="row-title">
                      <span className="row-title-text">
                        <HighlightText text={it.title} query={q} />
                      </span>
                      {it.pinned && (
                        <span className="clip-pin-tag" title="已置顶">
                          <PinIcon size={12} />
                        </span>
                      )}
                      {it.trigger && <span className="cmd-trigger mono">{it.trigger}</span>}
                    </div>
                    {it.subtitle && <div className="row-sub">{it.subtitle}</div>}
                  </div>
                  <div className="row-right">
                    {!showPreview && <span className="row-badge">{it.badge}</span>}
                    {i < 9 && <kbd className="row-kbd">Alt+{i + 1}</kbd>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {showPreview && (
          <PreviewPane
            item={cur}
            preview={preview}
            loading={pvLoading}
            onCopy={copyStr}
            onTrigger={triggerItem}
            onTogglePin={togglePinItem}
          />
        )}
      </div>

      {actOpen && cur && panelActions.length > 0 && (
        <div className="act-backdrop" onClick={closeActionPanel}>
          <div className="act-panel" onClick={(e) => e.stopPropagation()}>
            <div className="act-head">
              <span className="act-item-title">{cur.title}</span>
              <kbd>Esc</kbd>
            </div>
            <div className="act-list" ref={actListRef}>
              {filteredActions.map((a, idx) => (
                <button
                  key={a.id}
                  data-idx={idx}
                  type="button"
                  className={`act-row${idx === actSel ? " selected" : ""}${a.danger ? " danger" : ""}`}
                  onMouseMove={(e) => idx !== actSel && onHoverAct(idx, e)}
                  onClick={() => triggerPanelAction(a)}
                >
                  <span className="act-icon">{a.icon}</span>
                  <span className="act-label">{a.label}</span>
                  {a.kbd && <kbd>{a.kbd}</kbd>}
                </button>
              ))}
              {filteredActions.length === 0 && <div className="act-empty">无匹配操作</div>}
            </div>
            <input
              ref={actInputRef}
              className="act-input"
              placeholder="搜索操作… (↑↓ 选择 · Enter 执行)"
              value={actFilter}
              onChange={(e) => {
                setActFilter(e.target.value);
                setActSel(0);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.nativeEvent.isComposing) return;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActSel((s) => (filteredActions.length ? (s + 1) % filteredActions.length : 0));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActSel((s) => (filteredActions.length ? (s - 1 + filteredActions.length) % filteredActions.length : 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const target = filteredActions[actSel];
                  if (target && !e.repeat) triggerPanelAction(target);
                }
              }}
            />
          </div>
        </div>
      )}

      {alias && (
        <div className="act-backdrop" onClick={dismissAlias}>
          <form className="act-panel" role="dialog" aria-modal="true" aria-label="编辑应用别名"
            onClick={e => e.stopPropagation()} onSubmit={e => { e.preventDefault(); void saveAlias(); }}
            onKeyDown={e => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") dismissAlias();
              if (e.key === "Enter" && e.repeat) e.preventDefault();
            }}>
            <div className="act-head"><span className="act-item-title">{alias.name} · 应用别名</span></div>
            <input className="act-input" aria-label="应用别名" autoFocus maxLength={240} value={alias.text}
              placeholder="用逗号或空格分隔，留空清除" onChange={e => setAlias({ ...alias, text: e.target.value })} />
            <div className="pv-generic-actions">
              <button type="button" className="btn ghost" onClick={dismissAlias}>取消 Esc</button>
              <button type="submit" className="pv-cta">保存 Enter</button>
            </div>
          </form>
        </div>
      )}
      {pendingAction && (
        <dialog ref={confirmRef} className="act-backdrop confirm-dialog" aria-label="确认危险操作"
          aria-describedby="confirm-target" onCancel={() => setPendingAction(null)}
          onKeyDown={e => e.stopPropagation()} onClick={() => setPendingAction(null)}>
          <div className="act-panel" onClick={(e) => e.stopPropagation()}>
            <div className="act-head">确认操作</div>
            <div id="confirm-target" className="act-row danger">{pendingAction.label}</div>
            <div className="pv-generic-actions">
              <button type="button" className="btn ghost" onClick={() => setPendingAction(null)}>取消 Esc</button>
              <button type="button" className="pv-cta danger" onClick={() => { const run = pendingAction.run; setPendingAction(null); run(); }}>确认{pendingAction.shortcut && ` Ctrl+${pendingAction.shortcut}`}</button>
            </div>
          </div>
        </dialog>
      )}

      <ActionDock
        left={
          scope === "all" || scope === "files" ? (
            <span className="status-pill">
              <span className={`dot${config.use_everything ? (evStatus.running ? " green" : " amber") : ""}`} />
              {config.use_everything ? (
                evStatus.running ? (
                  "Everything 极速索引"
                ) : (
                  <>
                    <span className="status-warn">Everything 未开启</span>
                    {evStatus.installed ? (
                      <button
                        type="button"
                        className="dock-inline-btn"
                        disabled={evLaunching}
                        onClick={startEverything}
                      >
                        {evLaunching ? "启动中…" : "启动"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="dock-inline-btn"
                        onClick={() => openUrl("https://www.voidtools.com/")}
                      >
                        下载
                      </button>
                    )}
                  </>
                )
              ) : (
                indexStatus?.building ? `正在建立文件索引 · ${indexStatus.scanned} 项` : "内置本地索引"
              )}
              {indexStatus?.error && !indexStatus.building && (
                <button type="button" className="dock-inline-btn" title={indexStatus.error} onClick={() => api.reindex().catch(fail)}>索引不完整 · 重试</button>
              )}
              {items.length > 0 && <span className="status-sep">· {items.length} 项</span>}
            </span>
          ) : (
            <span className="status-pill">共 {items.length} 项</span>
          )
        }
        actions={actions}
      />
    </div>
  );
}
