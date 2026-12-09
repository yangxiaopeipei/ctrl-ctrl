import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MutableRefObject, ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./api";
import type { Config } from "./api";
import {
  BookmarkIcon,
  CalcIcon,
  ClipboardIcon,
  ClockIcon,
  CodeIcon,
  CpuIcon,
  FolderIcon,
  GlobeIcon,
  GridIcon,
  PinFilledIcon,
  PinIcon,
  SearchIcon,
  SettingsIcon,
  SnippetIcon,
  TerminalIcon,
  TranslateIcon,
  useFonts,
  useTheme,
  WindowIcon,
  XIcon,
} from "./ui";
import SearchView from "./SearchView";
import ClipboardView from "./ClipboardView";
import SnippetsView from "./SnippetsView";
import DevToolsView, { DEV_TOOLS, parseDevToolInit } from "./DevToolsView";
import type { DevTool } from "./DevToolsView";
import TimestampView from "./TimestampView";
import ShellView from "./ShellView";
import IpView from "./IpView";
import CalcView, { parseCalcInit } from "./CalcView";
import type { CalcTab } from "./calc";

export type Mode =
  | "search"
  | "files"
  | "clipboard"
  | "translate"
  | "snippets"
  | "timestamp"
  | "devtools"
  | "shell"
  | "ip"
  | "calc"
  | "windows"
  | "kill"
  | "bookmarks"
  | "catalog";

export type KeyHandler = (e: KeyboardEvent<HTMLInputElement>) => boolean;
export type KeyRef = MutableRefObject<KeyHandler | null>;

export interface ViewProps {
  query: string;
  config: Config;
  keyRef: KeyRef;
  showSeq: number;
  notify: (msg: string) => void;
  enterMode: (m: Mode, q?: string) => void;
  focusSearch: () => void;
}

const MODE_INFO: Record<Mode, { label: string; placeholder: string; icon: ReactNode }> = {
  search: {
    label: "搜索",
    placeholder: "搜索应用、文件、窗口、书签、算式… 输入 / 查看全部功能",
    icon: <SearchIcon size={14} />,
  },
  files: { label: "文件", placeholder: "搜索本地文件与文件夹…", icon: <FolderIcon size={14} /> },
  clipboard: { label: "剪贴板", placeholder: "搜索历史文本、来源应用…", icon: <ClipboardIcon size={14} /> },
  translate: { label: "翻译", placeholder: "输入要翻译的词句（自动识别中英）…", icon: <TranslateIcon size={14} /> },
  snippets: { label: "片段", placeholder: "搜索文本片段名称、缩写或内容… (Ctrl+N 新建)", icon: <SnippetIcon size={14} /> },
  timestamp: { label: "时间戳", placeholder: "输入秒/毫秒时间戳、日期或推算表达式 (如 now + 7d / -3h)…", icon: <ClockIcon size={14} /> },
  devtools: { label: "工具箱", placeholder: "", icon: <CodeIcon size={14} /> },
  shell: { label: "终端", placeholder: "输入 Shell 命令（Enter 内联执行 · Ctrl+Enter 外部终端 · Tab 切换终端）…", icon: <TerminalIcon size={14} /> },
  ip: { label: "IP", placeholder: "留空查看本机与公网 IP；输入 IP / 域名查归属地，或输入 192.168.1.0/24 算子网…", icon: <GlobeIcon size={14} /> },
  calc: { label: "计算换算", placeholder: "直接输算式或中文换算（如 500里拉、TRY/CNY、100美元、512mb转gb），或点选下方界面…", icon: <CalcIcon size={14} /> },
  windows: { label: "窗口", placeholder: "搜索当前打开的窗口标题或应用名，回车切换…", icon: <WindowIcon size={14} /> },
  kill: { label: "进程", placeholder: "搜索进程名或 PID（按内存排序），回车二次确认结束…", icon: <CpuIcon size={14} /> },
  bookmarks: { label: "书签", placeholder: "搜索 Edge / Chrome / Brave 浏览器书签…", icon: <BookmarkIcon size={14} /> },
  catalog: { label: "全部功能", placeholder: "搜索内置工具、截图贴图、窗口与系统操作… (Ctrl+P 可置顶到首页)", icon: <GridIcon size={14} /> },
};

const QUICK_MODES: { id: Mode; label: string; cmd: string; tip: string; icon: ReactNode }[] = [
  { id: "files", label: "文件", cmd: "f", tip: "文件搜索：f + 空格 / Ctrl+1", icon: <FolderIcon size={13} /> },
  { id: "clipboard", label: "剪贴板", cmd: "cb", tip: "剪贴板历史：cb + 空格 / Ctrl+2", icon: <ClipboardIcon size={13} /> },
  { id: "translate", label: "翻译", cmd: "fy", tip: "聚合翻译：fy + 空格 / Ctrl+3", icon: <TranslateIcon size={13} /> },
  { id: "snippets", label: "片段", cmd: "sn", tip: "文本片段：sn + 空格 / Ctrl+4", icon: <SnippetIcon size={13} /> },
  { id: "calc", label: "计算", cmd: "=", tip: "全能计算、实时汇率、单位与进制换算：= 或 calc + 空格 / Ctrl+9", icon: <CalcIcon size={13} /> },
  { id: "devtools", label: "工具箱", cmd: "dev", tip: "开发工具箱：dev + 空格 / Ctrl+6", icon: <CodeIcon size={13} /> },
  { id: "shell", label: "终端", cmd: ">", tip: "执行 Shell 命令：> 或 sh + 空格 / Ctrl+7", icon: <TerminalIcon size={13} /> },
  { id: "catalog", label: "全部功能", cmd: "/", tip: "查看时间戳、IP、窗口、进程、截图与系统指令：输入 /", icon: <GridIcon size={13} /> },
];

const PREFIXES: [string[], Mode, string?][] = [
  [["f", "find", "/f", "wj", "文件"], "files"],
  [["cb", "clip", "/cb", "/c", "jqb", "剪贴板"], "clipboard"],
  [["fy", "tr", "/fy", "/t", "翻译"], "translate"],
  [["sn", "snip", "/sn", "pd", "片段"], "snippets"],
  [["ts", "timestamp", "/ts", "sjc", "时间戳"], "timestamp"],
  [["dev", "tool", "/dev", "gj", "工具"], "devtools"],
  [["sh", "bash", "shell", "/sh", "cmd", "ps", "zd", "终端"], "shell"],
  [["ip", "/ip", "myip", "cidr", "wangluo", "wl", "网卡"], "ip"],
  [["=", "calc", "/calc", "js", "jsq", "hs", "计算", "计算器", "换算"], "calc"],
  [["fx", "hl", "huilv", "汇率", "货币"], "calc", "fx"],
  [["unit", "dw", "danwei", "单位"], "calc", "unit"],
  [["radix", "jz", "jinzhi", "进制"], "calc", "radix"],
  [["color", "ys", "sz", "颜色", "色值"], "calc", "color"],
  [["w", "win", "/w", "ck", "窗口"], "windows"],
  [["kill", "proc", "/kill", "jc", "进程"], "kill"],
  [["bm", "mark", "/bm", "sq", "书签"], "bookmarks"],
  [["/", "all", "cmds", "gn", "功能", "全部"], "catalog"],
];

/** Pure filter/list modes where pressing Backspace on an empty search box safely returns to main search. */
const FILTER_BACKSPACE_MODES = new Set<Mode>([
  "files",
  "clipboard",
  "snippets",
  "windows",
  "kill",
  "bookmarks",
  "catalog",
]);

/** Modes that naturally accept carried-over search text when clicked from the search quick-strip. */
const CARRY_QUERY_MODES = new Set<Mode>([
  "files",
  "clipboard",
  "translate",
  "snippets",
  "timestamp",
  "ip",
  "calc",
  "catalog",
  "devtools",
]);

const CTRL_MODE_MAP: Record<string, Mode> = {
  "1": "files",
  "2": "clipboard",
  "3": "translate",
  "4": "snippets",
  "5": "timestamp",
  "6": "devtools",
  "7": "shell",
  "8": "ip",
  "9": "calc",
};

export default function Launcher() {
  const [config, setConfig] = useState<Config | null>(null);
  const [mode, setMode] = useState<Mode>("search");
  const [query, setQuery] = useState("");
  const [devTool, setDevTool] = useState<DevTool>("json");
  const [devSeed, setDevSeed] = useState<{ seq: number; text: string }>({ seq: 0, text: "" });
  const [calcTab, setCalcTab] = useState<CalcTab>("math");
  const [calcTabSeq, setCalcTabSeq] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const [toast, setToast] = useState("");
  const [showSeq, setShowSeq] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const keyRef = useRef<KeyHandler | null>(null);
  const toastTimer = useRef<number>(0);
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const queryRef = useRef<string>(query);
  queryRef.current = query;

  useTheme(config?.theme);
  useFonts(config?.ui_font);

  const focusInput = useCallback(
    (select = false) =>
      setTimeout(() => {
        inputRef.current?.focus();
        if (select) inputRef.current?.select();
      }, 20),
    [],
  );

  const focusSearch = useCallback(() => focusInput(false), [focusInput]);

  useEffect(() => {
    api.setWindowMode(mode).catch(() => {});
  }, [mode]);

  useEffect(() => {
    api.setMainHeight(540).catch(() => {});
    return () => clearTimeout(toastTimer.current);
  }, []);

  const enterMode = useCallback(
    (m: Mode, q = "") => {
      if (m === "translate") {
        setMode("search");
        setQuery("");
        void api.openTranslate(q.trim() || null);
        return;
      }
      if (m === "devtools") {
        const init = parseDevToolInit(q);
        if (init.tool) setDevTool(init.tool);
        if (init.input) setDevSeed((s) => ({ seq: s.seq + 1, text: init.input! }));
        setMode("devtools");
        setQuery("");
        return;
      }
      if (m === "calc") {
        const init = parseCalcInit(q);
        if (init.tab) {
          setCalcTab(init.tab);
          setCalcTabSeq((s) => s + 1);
        }
        setMode("calc");
        setQuery(init.query);
        focusInput();
        return;
      }
      setMode(m);
      setQuery(q);
      focusInput();
    },
    [focusInput],
  );

  useEffect(() => {
    let configRequest = 0;
    let active = true;
    const reloadConfig = () => {
      const request = ++configRequest;
      api.getConfig().then((next) => {
        if (active && request === configRequest) setConfig(next);
      }).catch(console.error);
    };
    const unShow = listen<{ mode: Mode; text: string | null }>("launcher-show", (e) => {
      reloadConfig();
      const targetMode = e.payload.mode;
      const incoming = e.payload.text ?? "";
      if (targetMode === "translate") {
        setMode("search");
        setQuery("");
        void api.openTranslate(incoming.trim() || null);
        return;
      }
      if (targetMode === "devtools") {
        const init = parseDevToolInit(incoming);
        if (init.tool) setDevTool(init.tool);
        if (init.input) setDevSeed((s) => ({ seq: s.seq + 1, text: init.input! }));
        setMode("devtools");
        setQuery("");
      } else if (targetMode === "calc") {
        const init = parseCalcInit(incoming);
        if (init.tab) {
          setCalcTab(init.tab);
          setCalcTabSeq((s) => s + 1);
        }
        setMode("calc");
        setQuery(init.query);
      } else {
        setMode(targetMode);
        if (e.payload.text != null || targetMode !== "search") setQuery(incoming);
      }
      setShowSeq((s) => s + 1);
      if (targetMode !== "devtools") focusInput(true);
    });
    const unCfg = listen("config-changed", reloadConfig);
    void Promise.all([unShow, unCfg]).then(() => {
      if (active) reloadConfig();
    }).catch(console.error);
    const unFocus = getCurrentWindow().onFocusChanged(({ payload }) => {
      if (payload && modeRef.current !== "devtools") inputRef.current?.focus();
      else if (!payload) setAltHeld(false);
    });
    const onWinKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(true);
      // Prevent browser Print dialog when pressing Ctrl+P anywhere in the launcher
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
      }
      if (e.isComposing || composing.current) return;
      if (e.key === "," && e.ctrlKey) {
        e.preventDefault();
        api.openSettings();
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey) {
        const target = CTRL_MODE_MAP[e.key];
        if (target) {
          e.preventDefault();
          if (e.repeat) return;
          const curMode = modeRef.current;
          if (curMode === target) {
            enterMode("search");
          } else {
            const carried = curMode === "search" && CARRY_QUERY_MODES.has(target) ? queryRef.current.trim() : "";
            enterMode(target, carried);
          }
          return;
        }
        if (e.key === "0" && modeRef.current !== "search") {
          e.preventDefault();
          enterMode("search");
          return;
        }
      }
      // Apply the same Escape steps when focus is outside the search input.
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        modeRef.current !== "devtools" &&
        document.activeElement !== inputRef.current
      ) {
        e.preventDefault();
        if (queryRef.current) {
          setQuery("");
          focusInput(false);
        } else if (modeRef.current !== "search") {
          enterMode("search");
        } else {
          void api.hide();
        }
      }
    };
    const onWinKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    window.addEventListener("keydown", onWinKeyDown);
    window.addEventListener("keyup", onWinKeyUp);
    return () => {
      active = false;
      unShow.then((f) => f());
      unCfg.then((f) => f());
      unFocus.then((f) => f());
      window.removeEventListener("keydown", onWinKeyDown);
      window.removeEventListener("keyup", onWinKeyUp);
    };
  }, [enterMode, focusInput]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 2000);
  }, []);

  const changeQuery = (v: string) => {
    if (mode === "search") {
      if (v.startsWith(">")) {
        enterMode("shell", v.slice(1).trimStart());
        return;
      }
      if (v.startsWith("=")) {
        enterMode("calc", v.slice(1).trimStart());
        return;
      }
      if (v === "/") {
        enterMode("catalog", "");
        return;
      }
    }
    if (mode === "search" || mode === "catalog") {
      const m = v.match(/^(\S+)\s([\s\S]*)$/);
      if (m) {
        const hit = PREFIXES.find(([ks]) => ks.includes(m[1].toLowerCase()));
        if (hit && hit[1] !== mode) {
          const payload = hit[2] ? `${hit[2]} ${m[2]}`.trim() : m[2];
          enterMode(hit[1], payload);
          return;
        }
      }
    }
    setQuery(v);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || composing.current) return;
    if (e.key === "Escape") {
      if (keyRef.current?.(e)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (query) setQuery("");
      else if (mode !== "search") enterMode("search");
      else api.hide();
      return;
    }
    if (e.key === "Backspace" && query === "" && FILTER_BACKSPACE_MODES.has(mode)) {
      e.preventDefault();
      enterMode("search");
      return;
    }
    if (keyRef.current?.(e)) e.preventDefault();
  };

  const togglePin = () => {
    const p = !pinned;
    setPinned(p);
    api.setPinned(p);
    notify(p ? "窗口已置顶固定" : "已取消固定");
    if (mode !== "devtools") inputRef.current?.focus();
  };

  const props: ViewProps | null = config
    ? { query, config, keyRef, showSeq, notify, enterMode, focusSearch }
    : null;

  const isSearchFamily =
    mode === "search" ||
    mode === "files" ||
    mode === "windows" ||
    mode === "kill" ||
    mode === "bookmarks" ||
    mode === "catalog";

  const pillTip = FILTER_BACKSPACE_MODES.has(mode) ? "返回主搜索 (Backspace / Esc)" : "返回主搜索 (Esc)";

  return (
    <div className={`launcher${altHeld ? " alt-held" : ""}`}>
      <header className="search-bar" data-tauri-drag-region>
        {mode === "search" ? (
          <span className="search-glyph" data-tauri-drag-region>
            <SearchIcon size={18} />
          </span>
        ) : (
          <button
            type="button"
            className="mode-pill"
            title={pillTip}
            onClick={() => enterMode("search")}
          >
            {MODE_INFO[mode].icon}
            <span>{MODE_INFO[mode].label}</span>
            <XIcon size={12} />
          </button>
        )}

        {mode === "devtools" ? (
          <div className="header-tabs" data-tauri-drag-region>
            {DEV_TOOLS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`header-tab${devTool === t.id ? " active" : ""}`}
                onClick={() => setDevTool(t.id)}
              >
                {t.name}
              </button>
            ))}
          </div>
        ) : (
          <>
            <input
              ref={inputRef}
              autoFocus
              spellCheck={false}
              value={query}
              placeholder={MODE_INFO[mode].placeholder}
              aria-label={MODE_INFO[mode].label}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={(e) => {
                composing.current = false;
                changeQuery(e.currentTarget.value);
              }}
              onChange={(e) => {
                if (composing.current) setQuery(e.target.value);
                else changeQuery(e.target.value);
              }}
              onKeyDown={onKeyDown}
            />

            {query && (
              <button
                type="button"
                className="clear-btn"
                title="清空 (Esc)"
                onClick={() => {
                  setQuery("");
                  focusInput();
                }}
              >
                <XIcon size={13} />
              </button>
            )}
          </>
        )}

        <div className="bar-tools">
          <button
            type="button"
            className={`icon-btn${pinned ? " active" : ""}`}
            title={pinned ? "取消固定窗口" : "固定窗口（失焦不自动隐藏）"}
            onClick={togglePin}
          >
            {pinned ? <PinFilledIcon size={15} /> : <PinIcon size={15} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            title="偏好设置 (Ctrl+,)"
            onClick={() => api.openSettings()}
          >
            <SettingsIcon size={15} />
          </button>
        </div>
      </header>

      {mode === "search" && (
        <div className="quick-strip">
          {QUICK_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className="quick-chip"
              title={m.tip}
              onClick={() => {
                const carried = CARRY_QUERY_MODES.has(m.id) ? query.trim() : "";
                enterMode(m.id, carried);
              }}
            >
              {m.icon}
              <span>{m.label}</span>
              <kbd>{m.cmd}</kbd>
            </button>
          ))}
        </div>
      )}

      <div className="body">
        {props && isSearchFamily && (
          <SearchView
            {...props}
            scope={mode === "search" ? "all" : mode}
          />
        )}
        {props && mode === "clipboard" && <ClipboardView {...props} />}
        {props && mode === "snippets" && <SnippetsView {...props} />}
        {props && mode === "timestamp" && <TimestampView {...props} />}
        {props && mode === "devtools" && (
          <DevToolsView
            {...props}
            tool={devTool}
            setTool={setDevTool}
            seedText={devSeed.text}
            seedSeq={devSeed.seq}
          />
        )}
        {props && mode === "shell" && <ShellView {...props} />}
        {props && mode === "ip" && <IpView {...props} />}
        {props && mode === "calc" && (
          <CalcView {...props} initialTab={calcTab} tabSeq={calcTabSeq} />
        )}
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
