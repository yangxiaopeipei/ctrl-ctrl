import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { version } from "../package.json";
import {
  aiModels,
  aiProviderKey,
  AI_MODES,
  allTranslateProviderKeys,
  api,
  errText,
  formatBytes,
  formatDate,
  isAiTranslateId,
  magpieBaseUrl,
  providerDisplayMeta,
  providerReady,
  resolveAiEngine,
  visionReady,
} from "./api";
import { ProviderIcon } from "./ProviderIcon";
import {
  AI_PROVIDER_PRESETS,
  AiProviderModal,
  AiTranslateModal,
  TraditionalTranslateModal,
  VisionOcrModal,
} from "./SettingsModals";
import type { AiProvider, AiTranslateService, ClipStats, Config, EverythingStatus, FontInfo, HotkeyStatus, ShellInfo, UpdateState, WebSearch } from "./api";
import { normalizeThemeId, resolveTheme, THEMES } from "./themes";
import appIcon from "../src-tauri/icons/128x128.png";
import { ToolbarSettings } from "./screenshot/ToolbarSettings";
import {
  CaptureIcon,
  ClipboardIcon,
  FolderIcon,
  InfoIcon,
  KeyboardIcon,
  SearchIcon,
  SettingsIcon,
  TranslateIcon,
  useFonts,
  useTheme,
  XIcon,
} from "./ui";

const REPO_URL = "https://github.com/yangxiaopeipei/ctrl-ctrl";
const RELEASES_URL = `${REPO_URL}/releases`;
const ISSUES_URL = `${REPO_URL}/issues`;

type Tab = "general" | "hotkeys" | "search" | "clipboard" | "translate" | "ai" | "capture" | "about";

interface TabItem {
  id: Tab;
  name: string;
  icon: ReactNode;
}

const NAV_TABS: TabItem[] = [
  { id: "general", name: "通用与外观", icon: <SettingsIcon size={15} /> },
  { id: "hotkeys", name: "快捷键与指令", icon: <KeyboardIcon size={15} /> },
  { id: "search", name: "搜索与终端", icon: <FolderIcon size={15} /> },
  { id: "clipboard", name: "剪贴板与片段", icon: <ClipboardIcon size={15} /> },
  { id: "translate", name: "翻译与 OCR", icon: <TranslateIcon size={15} /> },
  { id: "ai", name: "AI 服务", icon: <SettingsIcon size={15} /> },
  { id: "capture", name: "截图与录屏", icon: <CaptureIcon size={15} /> },
];

const ABOUT_TAB: TabItem = { id: "about", name: "关于", icon: <InfoIcon size={15} /> };

const TAB_IDS = new Set<Tab>([...NAV_TABS.map((i) => i.id), ABOUT_TAB.id]);

const LEGACY_TAB_ROUTE: Record<string, { tab: Tab; anchor?: string }> = {
  appearance: { tab: "general", anchor: "sec-appearance" },
  files: { tab: "search", anchor: "sec-files" },
  websearch: { tab: "search", anchor: "sec-websearch" },
  bookmarks: { tab: "search", anchor: "sec-bookmarks" },
  terminal: { tab: "search", anchor: "sec-terminal" },
  snippets: { tab: "clipboard", anchor: "sec-snippets" },
  extensions: { tab: "clipboard", anchor: "sec-snippets" },
  ocr: { tab: "translate", anchor: "sec-ocr" },
  screenshot: { tab: "capture", anchor: "sec-screenshot" },
  gif: { tab: "capture", anchor: "sec-gif" },
};

interface SettingIndexEntry {
  id: string;
  tab: Tab;
  anchor: string;
  title: string;
  group: string;
  keywords: string;
}

const SETTING_INDEX: SettingIndexEntry[] = [
  { id: "startup", tab: "general", anchor: "sec-general", title: "开机自启与网络代理", group: "通用与外观", keywords: "开机 启动 代理 proxy http 索引 数据目录" },
  { id: "home-dropdown", tab: "general", anchor: "sec-general", title: "空搜索时展示下拉框", group: "通用与外观", keywords: "下拉 下拉框 单行 搜索框 极简 收起 展开 compact dropdown 首页" },
  { id: "theme", tab: "general", anchor: "sec-appearance", title: "外观主题皮肤", group: "通用与外观", keywords: "外观 主题 皮肤 深色 浅色 复古 键帽 炭黑 暗黑 液态 玻璃 亚克力 柔雾 烟熏 磨砂 云瓷蓝 深海蓝 象牙白 炭岩黑 晨雾白 暮烟灰 系统同步 Windows 11 Pro theme dark light glass acrylic" },
  { id: "fonts", tab: "general", anchor: "sec-fonts", title: "应用字体", group: "通用与外观", keywords: "字体 font ui 微软雅黑 cascadia jetbrains 霞鹜 鸿蒙 键帽" },
  { id: "hotkeys-core", tab: "hotkeys", anchor: "sec-hotkeys", title: "全局唤起热键", group: "快捷键与指令", keywords: "快捷键 热键 双击 ctrl alt shift 划词 剪贴板 截图 取色 取色器 hotkey" },
  { id: "hotkeys-ref", tab: "hotkeys", anchor: "sec-shortcuts-ref", title: "内置快捷键与模式前缀速查", group: "快捷键与指令", keywords: "指令 前缀 速查 f cb tr fy sn ts dev sh ip w bm kill" },
  { id: "files", tab: "search", anchor: "sec-files", title: "文件搜索与 Everything", group: "搜索与终端", keywords: "文件 搜索 everything 目录 索引 本地 file dir" },
  { id: "websearch", tab: "search", anchor: "sec-websearch", title: "网页搜索快捷字", group: "搜索与终端", keywords: "网页 搜索 引擎 google 百度 github 关键词 web search" },
  { id: "bookmarks", tab: "search", anchor: "sec-bookmarks", title: "浏览器书签索引", group: "搜索与终端", keywords: "书签 浏览器 edge chrome brave bookmark bm" },
  { id: "terminal", tab: "search", anchor: "sec-terminal", title: "Shell 默认终端与工作目录", group: "搜索与终端", keywords: "终端 命令行 shell bash powershell pwsh cmd wsl cwd" },
  { id: "clipboard", tab: "clipboard", anchor: "sec-clipboard", title: "剪贴板历史与过期清理", group: "剪贴板与片段", keywords: "剪贴板 历史 清理 过期 条数 存储 清空 clipboard retention" },
  { id: "snippets", tab: "clipboard", anchor: "sec-snippets", title: "文本片段自动展开与变量", group: "剪贴板与片段", keywords: "片段 短语 模板 缩写 展开 变量 date uuid snippet" },
  { id: "translate", tab: "translate", anchor: "sec-translate", title: "聚合翻译引擎与 API 密钥", group: "翻译与 OCR", keywords: "翻译 google bing 微软 火山 字节 百度 有道 deepl deeplx 目标语言 密钥 api translate" },
  { id: "ocr", tab: "translate", anchor: "sec-ocr", title: "截图 OCR 与视觉大模型 API", group: "翻译与 OCR", keywords: "ocr 识字 视觉 大模型 openai gemini qwen ollama 静默 语言 vision" },
  { id: "ai-services", tab: "ai", anchor: "sec-ai-services", title: "AI 服务商连接管理", group: "AI 服务", keywords: "ai 服务商 连接 base url magpie openai gemini deepseek qwen ollama api key provider" },
  { id: "ai-translate", tab: "translate", anchor: "sec-translate", title: "AI 翻译服务与自定义提示词", group: "翻译与 OCR", keywords: "ai 翻译 服务 模型 名称 改名 提示词 prompt system 角色 多引擎 自动 手动" },
  { id: "capture-toolbar", tab: "capture", anchor: "sec-capture-toolbar", title: "截图工具栏布局", group: "截图与录屏", keywords: "截图 标注 分组 固定 预设 排序 toolbar" },
  { id: "screenshot", tab: "capture", anchor: "sec-screenshot", title: "区域截图保存目录与格式", group: "截图与录屏", keywords: "截图 保存 目录 png jpg jpeg 质量 screenshot" },
  { id: "gif", tab: "capture", anchor: "sec-gif", title: "GIF 录屏光标与倒计时", group: "截图与录屏", keywords: "gif 录屏 动图 光标 倒计时 3秒" },
  { id: "updates", tab: "about", anchor: "sec-updates", title: "版本更新与自动检查", group: "关于", keywords: "更新 升级 新版本 自动检查 检查更新 update upgrade release sha256 便携 安装" },
  { id: "about", tab: "about", anchor: "sec-about", title: "项目信息与许可证", group: "关于", keywords: "关于 版本 本地 存储 about github 源码 协议 许可证 license mitnc-1.1 no capture 反馈 issues releases" },
];

function uniqueName(base: string, existing: string[]): string {
  const trimmed = base.trim() || "AI 翻译";
  const taken = new Set(existing.map((n) => n.trim()).filter(Boolean));
  if (!taken.has(trimmed)) return trimmed;
  let i = 2;
  while (taken.has(`${trimmed} ${i}`)) i++;
  return `${trimmed} ${i}`;
}

const DOUBLE_TAPS: [string, string][] = [
  ["DoubleCtrl", "双击 Ctrl"],
  ["DoubleAlt", "双击 Alt"],
  ["DoubleShift", "双击 Shift"],
];

const UI_FONT_REC = [
  "Segoe UI Variable Text",
  "Microsoft YaHei UI",
  "Microsoft YaHei",
  "PingFang SC",
  "HarmonyOS Sans SC",
  "MiSans",
  "Source Han Sans SC",
  "Noto Sans SC",
  "Sarasa UI SC",
  "LXGW WenKai",
  "Inter",
  "Segoe UI",
  "DengXian",
  "SimHei",
  "KaiTi",
];

const MONO_FONT_REC = [
  "Cascadia Code",
  "Cascadia Mono",
  "JetBrains Mono",
  "Fira Code",
  "Maple Mono",
  "Maple Mono NF CN",
  "Sarasa Mono SC",
  "Sarasa Term SC",
  "Consolas",
  "Source Code Pro",
  "Hack",
  "IBM Plex Mono",
  "MesloLGS NF",
  "Courier New",
];

const FONT_LABELS: Record<string, string> = {
  "Segoe UI Variable Text": "Segoe UI Variable（Win11 原生）",
  "Microsoft YaHei UI": "微软雅黑 UI (Microsoft YaHei UI)",
  "Microsoft YaHei": "微软雅黑 (Microsoft YaHei)",
  DengXian: "等线 (DengXian)",
  SimHei: "黑体 (SimHei)",
  SimSun: "宋体 (SimSun)",
  KaiTi: "楷体 (KaiTi)",
  FangSong: "仿宋 (FangSong)",
  "PingFang SC": "苹方 (PingFang SC)",
  "HarmonyOS Sans SC": "鸿蒙黑体 (HarmonyOS Sans SC)",
  "Source Han Sans SC": "思源黑体 (Source Han Sans SC)",
  "Noto Sans SC": "思源黑体 Noto (Noto Sans SC)",
  "LXGW WenKai": "霞鹜文楷 (LXGW WenKai)",
};

const SNIPPET_VARS: { token: string; desc: string }[] = [
  { token: "{date}", desc: "当前日期（YYYY-MM-DD）" },
  { token: "{time}", desc: "当前时间（HH:MM:SS）" },
  { token: "{datetime}", desc: "完整日期与时间" },
  { token: "{timestamp}", desc: "当前秒级时间戳" },
  { token: "{uuid}", desc: "随机 UUID v4" },
  { token: "{clipboard}", desc: "当前剪贴板纯文本" },
];

function fontLabel(name: string): string {
  return FONT_LABELS[name] ?? name;
}

function Switch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`switch${checked ? " on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

function HotkeyInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [recording, setRecording] = useState(false);
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const hasCommandModifier = e.ctrlKey || e.altKey || e.metaKey;
    if (e.key === "Tab" && !hasCommandModifier) return;
    e.preventDefault();
    if (e.repeat) return;
    if (e.key === "Escape") {
      e.currentTarget.blur();
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !hasCommandModifier && !e.shiftKey) {
      onChange("");
      return;
    }
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    const mods: string[] = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Super");
    let k = e.code;
    if (k.startsWith("Key")) k = k.slice(3);
    else if (k.startsWith("Digit")) k = k.slice(5);
    if (mods.length === 0 && !/^F\d+$/.test(k)) return;
    onChange([...mods, k].join("+"));
  };
  return (
    <input
      className={`hotkey-input${recording ? " recording" : ""}`}
      readOnly
      value={value}
      title="按下组合键录入，单按 Backspace 或 Delete 清空，Esc 退出录入"
      placeholder={recording ? "请按下组合键… (Esc 取消)" : "点击录入快捷键"}
      onFocus={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={onKeyDown}
    />
  );
}

function formatHotkeyTokens(hk: string): string[] {
  if (!hk) return ["未设置"];
  if (hk === "DoubleCtrl") return ["Ctrl", "Ctrl"];
  if (hk === "DoubleAlt") return ["Alt", "Alt"];
  if (hk === "DoubleShift") return ["Shift", "Shift"];
  return hk.split("+").map((s) => s.trim()).filter(Boolean);
}

function KeyCombo({ keys, joiner = "+" }: { keys: string[]; joiner?: string }) {
  return (
    <span className="sc-combo">
      {keys.map((k, i) => (
        <span key={k + i} className="sc-combo-part">
          {i > 0 && joiner && <span className="sc-sep">{joiner}</span>}
          <kbd>{k}</kbd>
        </span>
      ))}
    </span>
  );
}

function SectionHead({
  id,
  title,
  desc,
  action,
}: {
  id?: string;
  title: string;
  desc: string;
  action?: ReactNode;
}) {
  return (
    <div id={id} className="s-head">
      <div className="s-head-top">
        <h2>{title}</h2>
        {action && <div className="s-head-action">{action}</div>}
      </div>
      <p className="s-lead">{desc}</p>
    </div>
  );
}

function HotkeyJump({
  label,
  hotkey,
  onJump,
}: {
  label?: string;
  hotkey: string;
  onJump: () => void;
}) {
  const isTap = DOUBLE_TAPS.some(([v]) => v === hotkey);
  return (
    <button
      type="button"
      className="s-hk-jump"
      title="前往「快捷键与指令」修改此热键"
      onClick={onJump}
    >
      {label && <span className="s-hk-jump-label">{label}</span>}
      <KeyCombo keys={formatHotkeyTokens(hotkey)} joiner={isTap ? "·" : "+"} />
    </button>
  );
}

function Row({ label, desc, wrapCtrl, children }: { label: string; desc?: ReactNode; wrapCtrl?: boolean; children: ReactNode }) {
  return (
    <div className="s-row">
      <div className="s-row-info">
        <div className="s-row-label">{label}</div>
        {desc && <div className="s-row-desc">{desc}</div>}
      </div>
      <div className={`s-row-ctrl${wrapCtrl ? " wrap" : ""}`}>{children}</div>
    </div>
  );
}

function resolveTabRoute(raw: string | null | undefined): { tab: Tab; anchor?: string } | null {
  if (!raw) return null;
  if (TAB_IDS.has(raw as Tab)) return { tab: raw as Tab };
  return LEGACY_TAB_ROUTE[raw] ?? null;
}

export default function Settings() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [hotkeyStatuses, setHotkeyStatuses] = useState<HotkeyStatus[]>([]);
  const [hotkeyDefaults, setHotkeyDefaults] = useState<Config | null>(null);
  const [tab, setTab] = useState<Tab>("general");
  const [searchQuery, setSearchQuery] = useState("");
  const [notice, setNotice] = useState<{ kind: "saving" | "ok" | "err"; text: string } | null>(null);
  const [newDir, setNewDir] = useState("");
  const [clipMaxDraft, setClipMaxDraft] = useState("");
  const clipMaxEditing = useRef(false);
  const [clipMaxSaving, setClipMaxSaving] = useState(false);
  const clipMaxSavingRef = useRef(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clipStats, setClipStats] = useState<ClipStats | null>(null);
  const [evStatus, setEvStatus] = useState<EverythingStatus | null>(null);
  const [evLaunching, setEvLaunching] = useState(false);
  const [bmCount, setBmCount] = useState<number>(0);
  const [snippetCount, setSnippetCount] = useState<number>(0);
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [fonts, setFonts] = useState<FontInfo[]>([]);
  const [ocrLanguages, setOcrLanguages] = useState<Awaited<ReturnType<typeof api.ocrLanguages>> | null>(null);
  const [ocrLanguageError, setOcrLanguageError] = useState("");
  const [aiModelLists, setAiModelLists] = useState<Record<string, string[]>>({});
  const [aiBusy, setAiBusy] = useState<Record<string, string>>({});
  const [modal, setModal] = useState<
    | null
    | { kind: "ai-provider"; provider: AiProvider | null; preset?: { name: string; base_url: string } | null }
    | { kind: "ai-translate"; service: AiTranslateService | null }
    | { kind: "trad-translate"; provider: string }
    | { kind: "vision-ocr" }
  >(null);
  const modalOpenRef = useRef(false);
  modalOpenRef.current = modal !== null;
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);

  const mainRef = useRef<HTMLElement>(null);
  const cfgRef = useRef<Config | null>(null);
  cfgRef.current = cfg;
  const noticeTimer = useRef<number>(0);
  const debounceTimer = useRef<number>(0);
  const pendingPatchRef = useRef<Partial<Config> | null>(null);
  const queuedPatches = useRef(new Map<number, Partial<Config>>());
  const clearTimer = useRef<number>(0);
  const reindexTimer = useRef<number>(0);
  const inFlightSaves = useRef(0);
  const saveSeq = useRef(0);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());

  useTheme(cfg?.theme);
  useFonts(cfg?.ui_font);

  const showNotice = useCallback((kind: "saving" | "ok" | "err", text: string, ms = 2400) => {
    setNotice({ kind, text });
    clearTimeout(noticeTimer.current);
    if (kind !== "saving" && ms > 0) {
      noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
    }
  }, []);

  const persistConfig = useCallback(
    async (patch: Partial<Config>, clipboardRollback?: number) => {
      clearTimeout(debounceTimer.current);
      const combined = { ...pendingPatchRef.current, ...patch };
      pendingPatchRef.current = null;
      if (!Object.keys(combined).length) return;
      const seq = ++saveSeq.current;
      queuedPatches.current.set(seq, combined);
      inFlightSaves.current++;
      showNotice("saving", "保存中…", 0);
      const save = saveQueue.current.then(() => api.updateConfig(combined));
      saveQueue.current = save.then(() => undefined, () => undefined);
      try {
        const latest = await save;
        queuedPatches.current.delete(seq);
        const next = Object.assign({}, latest, ...queuedPatches.current.values(), pendingPatchRef.current ?? {});
        cfgRef.current = next;
        setCfg(next);
        if (saveSeq.current === seq && !pendingPatchRef.current) {
          showNotice("ok", "已自动保存", 1800);
        }
      } catch (e) {
        queuedPatches.current.delete(seq);
        const current = cfgRef.current;
        if (clipboardRollback !== undefined && current && current.clipboard_max === combined.clipboard_max) {
          const restored = { ...current, clipboard_max: clipboardRollback };
          cfgRef.current = restored;
          setCfg(restored);
          if (!clipMaxEditing.current) setClipMaxDraft(String(clipboardRollback));
        }
        if (saveSeq.current === seq) {
          showNotice("err", errText(e), 5500);
        }
      } finally {
        inFlightSaves.current = Math.max(0, inFlightSaves.current - 1);
        void api.getHotkeyStatus().then(setHotkeyStatuses).catch(() => {});
        if (saveSeq.current === seq && !pendingPatchRef.current) {
          void api.getConfig().then((latest) => {
            if (saveSeq.current !== seq || inFlightSaves.current || pendingPatchRef.current) return;
            cfgRef.current = latest;
            setCfg(latest);
          }).catch(() => {});
        }
      }
    },
    [showNotice],
  );

  const flushPending = useCallback(() => {
    if (pendingPatchRef.current) {
      void persistConfig(pendingPatchRef.current);
    }
  }, [persistConfig]);

  const navigateTo = useCallback((nextTab: Tab, anchor?: string) => {
    setTab(nextTab);
    requestAnimationFrame(() => {
      if (anchor) {
        const el = document.getElementById(anchor);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
      }
      mainRef.current?.scrollTo({ top: 0 });
    });
  }, []);

  const refreshClipboardStatus = useCallback(() => {
    api.clipStats().then(setClipStats).catch(() => {});
    api.snippetList("").then((list) => setSnippetCount(list.length)).catch(() => {});
  }, []);

  const refreshSearchStatus = useCallback(() => {
    api.everythingStatus().then(setEvStatus).catch(() => {});
    api.bookmarkCount().then(setBmCount).catch(() => {});
    api.listShells().then(setShells).catch(() => {});
  }, []);

  useEffect(() => {
    // Lets the clipboard popup paste back only into a field that was focused when settings lost focus.
    const report = () => {
      const el = document.activeElement;
      const textTypes = ["text", "password", "search", "url", "email", "tel", "number"];
      const editable =
        (el instanceof HTMLInputElement && textTypes.includes(el.type) && !el.disabled && !el.readOnly) ||
        (el instanceof HTMLTextAreaElement && !el.disabled && !el.readOnly) ||
        (el instanceof HTMLElement && el.isContentEditable);
      void api.reportSettingsFocus(editable).catch(() => {});
    };
    window.addEventListener("blur", report);
    return () => window.removeEventListener("blur", report);
  }, []);

  useEffect(() => {
    api.getConfig().then((c) => {
      setCfg(c);
      setClipMaxDraft(String(c.clipboard_max));
    });
    api
      .takeSettingsTab()
      .then((t) => {
        const route = resolveTabRoute(t);
        if (route) navigateTo(route.tab, route.anchor);
      })
      .catch(() => {});
    api.listSystemFonts().then(setFonts).catch(() => {});
    api.getHotkeyStatus().then(setHotkeyStatuses).catch((e) => showNotice("err", errText(e), 5500));
    api.getHotkeyDefaults().then(setHotkeyDefaults).catch((e) => showNotice("err", errText(e), 5500));
    api.updaterGetState()
      .then((s) => {
        if (s && typeof s === "object" && "phase" in s) setUpdateState(s);
      })
      .catch(() => {});

    const unCfg = listen("config-changed", () => {
      void api.getHotkeyStatus().then(setHotkeyStatuses).catch(() => {});
      // Ignore echo from our own in-flight auto-save or while user has a pending debounced keystroke
      if (inFlightSaves.current > 0 || pendingPatchRef.current) return;
      const seq = saveSeq.current;
      api
        .getConfig()
        .then((latest) => {
          if (saveSeq.current !== seq || inFlightSaves.current > 0 || pendingPatchRef.current) return;
          cfgRef.current = latest;
          setCfg(latest);
          if (!clipMaxEditing.current) setClipMaxDraft(String(latest.clipboard_max));
        })
        .catch(() => {});
    });

    const unTab = listen<string>("settings-tab", (e) => {
      const route = resolveTabRoute(e.payload);
      if (route) navigateTo(route.tab, route.anchor);
    });

    const unUpd = listen<UpdateState>("update-state", (e) => {
      if (e.payload && typeof e.payload === "object" && "phase" in e.payload) {
        setUpdateState(e.payload);
      }
    });

    const onBeforeUnload = () => {
      if (pendingPatchRef.current) {
        void persistConfig(pendingPatchRef.current);
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unCfg.then((f) => f());
      unTab.then((f) => f());
      unUpd.then((f) => f());
      clearTimeout(noticeTimer.current);
      clearTimeout(debounceTimer.current);
      clearTimeout(clearTimer.current);
      clearTimeout(reindexTimer.current);
    };
  }, [navigateTo, persistConfig, showNotice]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (modalOpenRef.current) {
          setModal(null);
          return;
        }
        void getCurrentWindow().close().catch(console.error);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (pendingPatchRef.current) {
          void persistConfig(pendingPatchRef.current);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [persistConfig]);

  const fontGroups = useMemo(() => {
    const byLower = new Map(fonts.map((f) => [f.name.toLowerCase(), f]));
    const pickRec = (prefs: string[]) => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const p of prefs) {
        const hit = byLower.get(p.toLowerCase());
        if (hit && !seen.has(hit.name)) {
          seen.add(hit.name);
          out.push(hit.name);
        }
      }
      return { list: out, set: seen };
    };
    const uiRec = pickRec(UI_FONT_REC);
    const monoRec = pickRec(MONO_FONT_REC);
    const monoFiltered = monoRec.list.filter((n) => !uiRec.set.has(n));
    const recSet = new Set([...uiRec.set, ...monoFiltered]);
    const rest = fonts.filter((f) => !recSet.has(f.name)).map((f) => f.name);

    return {
      uiRec: uiRec.list,
      monoRec: monoFiltered,
      rest,
      allSet: new Set(fonts.map((f) => f.name)),
    };
  }, [fonts]);

  useEffect(() => {
    if (cfg && !clipMaxEditing.current) setClipMaxDraft(String(cfg.clipboard_max));
  }, [cfg?.clipboard_max]);

  useEffect(() => {
    if (tab === "clipboard") refreshClipboardStatus();
    if (tab === "search") refreshSearchStatus();
  }, [tab, refreshClipboardStatus, refreshSearchStatus]);

  useEffect(() => {
    if (tab !== "translate") return;
    let active = true;
    const refresh = () => {
      api.ocrLanguages().then(
        (languages) => {
          if (!active) return;
          setOcrLanguages(languages);
          setOcrLanguageError("");
        },
        (error) => {
          if (active) setOcrLanguageError(errText(error));
        },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [tab]);

  const fetchProviderModels = useCallback(
    async (provider: AiProvider, silent = false) => {
      if (!provider.base_url.trim()) return undefined;
      setAiBusy((s) => ({ ...s, [provider.id]: "models" }));
      try {
        const raw = await aiModels(provider);
        const deduped = Array.from(new Set(raw.map((m) => m.trim()).filter(Boolean)));
        setAiModelLists((s) => ({ ...s, [provider.id]: deduped }));
        if (!silent) {
          showNotice(
            "ok",
            deduped.length ? `连接成功，发现 ${deduped.length} 个模型` : "连接成功（未返回模型列表，可手动输入模型 ID）",
            3200,
          );
        }
        return deduped;
      } catch (e) {
        if (!silent) showNotice("err", errText(e), 5000);
        return undefined;
      } finally {
        setAiBusy((s) => (s[provider.id] === "models" ? { ...s, [provider.id]: "" } : s));
      }
    },
    [showNotice],
  );

  const searchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SETTING_INDEX.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [searchQuery]);

  if (!cfg) return null;

  const setNow = <K extends keyof Config>(k: K, v: Config[K]) => {
    const next: Config = { ...(cfgRef.current ?? cfg), [k]: v };
    cfgRef.current = next;
    setCfg(next);
    void persistConfig({ [k]: v });
  };

  const setDebounced = <K extends keyof Config>(k: K, v: Config[K]) => {
    const next: Config = { ...(cfgRef.current ?? cfg), [k]: v };
    cfgRef.current = next;
    setCfg(next);
    pendingPatchRef.current = { ...pendingPatchRef.current, [k]: v };
    clearTimeout(debounceTimer.current);
    debounceTimer.current = window.setTimeout(() => {
      if (pendingPatchRef.current) {
        void persistConfig(pendingPatchRef.current);
      }
    }, 450);
  };

  const cancelClipMax = () => {
    clipMaxEditing.current = false;
    setClipMaxDraft(String((cfgRef.current ?? cfg).clipboard_max));
  };

  const applyClipMax = () => {
    if (clipMaxSavingRef.current) return;
    const current = (cfgRef.current ?? cfg).clipboard_max;
    const raw = clipMaxDraft.trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 10 || value > 10000) {
      showNotice("err", "请输入 10–10000 的整数", 4500);
      return;
    }
    if (value < current) {
      const estimate = clipStats
        ? `按当前数量估计，上限清理将删除 ${Math.max(0, clipStats.total - clipStats.pinned - value)} 条未固定记录；实际数量可能变化，其他清理规则也可能删除记录。`
        : "当前无法估计受影响的记录数。";
      if (!window.confirm(`将最多保留条数从 ${current} 降至 ${value}？${estimate}删除后无法恢复。`)) {
        cancelClipMax();
        return;
      }
    }
    clipMaxEditing.current = false;
    setClipMaxDraft(String(value));
    if (value !== current) {
      clipMaxSavingRef.current = true;
      setClipMaxSaving(true);
      const next = { ...(cfgRef.current ?? cfg), clipboard_max: value };
      cfgRef.current = next;
      setCfg(next);
      void persistConfig({ clipboard_max: value }, current).finally(() => {
        clipMaxSavingRef.current = false;
        setClipMaxSaving(false);
      });
    }
  };

  const hotkeyControl = (key: "hotkey" | "clipboard_hotkey" | "translate_hotkey" | "screenshot_hotkey" | "screenshot_ocr_hotkey" | "screenshot_translate_hotkey" | "screenshot_gif_hotkey" | "screenshot_scroll_hotkey" | "color_picker_hotkey" | "pin_hotkey") => {
    const status = hotkeyStatuses.find((item) => item.key === key);
    return <>
      <span className={`ready-tag${status?.state === "registered" ? " ok" : status?.state === "error" ? " warn" : ""}`} title={status?.error ?? undefined} role="status">
        {status?.state === "registered" ? "已生效" : status?.state === "disabled" ? "已关闭" : status?.state === "error" ? status.error : "状态未知"}
      </span>
      <button type="button" className="btn ghost" disabled={!hotkeyDefaults} onClick={() => hotkeyDefaults && setNow(key, hotkeyDefaults[key])}>恢复默认</button>
    </>;
  };

  const isDoubleTap = DOUBLE_TAPS.some(([v]) => v === cfg.hotkey);

  const updateWs = (i: number, patch: Partial<WebSearch>) =>
    setDebounced(
      "web_searches",
      cfg.web_searches.map((w, j) => (j === i ? { ...w, ...patch } : w)),
    );

  const moveItem = <T,>(arr: T[], i: number, d: number): T[] => {
    const j = i + d;
    if (j < 0 || j >= arr.length) return arr;
    const a = [...arr];
    [a[i], a[j]] = [a[j], a[i]];
    return a;
  };

  const triggerReindex = (text = "已在后台刷新应用、文件与书签索引") => {
    api.reindex();
    showNotice("ok", text, 2800);
    clearTimeout(reindexTimer.current);
    reindexTimer.current = window.setTimeout(() => {
      api.bookmarkCount().then(setBmCount).catch(() => {});
    }, 900);
  };

  const allProviders = allTranslateProviderKeys(cfg);

  const aiProviders = cfg.ai_providers ?? [];
  const aiTranslateServices = cfg.ai_translate_services ?? [];
  const sharedVisionProvider = aiProviders.find((p) => p.id === cfg.ocr_ai_provider);

  const saveAiProvider = (provider: AiProvider) => {
    const current = cfgRef.current ?? cfg;
    const exists = (current.ai_providers ?? []).some((p) => p.id === provider.id);
    const nextProviders = exists
      ? (current.ai_providers ?? []).map((p) => (p.id === provider.id ? provider : p))
      : [...(current.ai_providers ?? []), provider];
    const next: Config = { ...current, ai_providers: nextProviders };
    cfgRef.current = next;
    setCfg(next);
    setModal(null);
    void persistConfig({ ai_providers: nextProviders });
  };

  const deleteAiProvider = (id: string) => {
    const current = cfgRef.current ?? cfg;
    const sharedOcr = current.ocr_ai_provider === id;
    const currentServices = current.ai_translate_services ?? [];
    const affected = currentServices.some((s) => s.provider_id === id);
    const nextServices = affected
      ? currentServices.map((s) => (s.provider_id === id ? { ...s, provider_id: "" } : s))
      : currentServices;
    const next: Config = {
      ...current,
      ai_providers: (current.ai_providers ?? []).filter((p) => p.id !== id),
      ai_translate_services: nextServices,
      ocr_ai_provider: sharedOcr ? "" : current.ocr_ai_provider,
      ocr_engine: sharedOcr ? "windows" : current.ocr_engine,
      ai_translate_provider: current.ai_translate_provider === id ? "" : current.ai_translate_provider,
    };
    cfgRef.current = next;
    setCfg(next);
    setAiModelLists((s) => {
      const copy = { ...s };
      delete copy[id];
      return copy;
    });
    setModal(null);
    void persistConfig({
      ai_providers: next.ai_providers,
      ...(affected ? { ai_translate_services: nextServices } : {}),
      ...(sharedOcr ? { ocr_ai_provider: "", ocr_engine: "windows" as const } : {}),
      ...(current.ai_translate_provider === id ? { ai_translate_provider: "" } : {}),
    });
  };

  const saveAiTranslateService = (service: AiTranslateService) => {
    const current = cfgRef.current ?? cfg;
    const existing = current.ai_translate_services ?? [];
    const isUpdate = existing.some((s) => s.id === service.id);
    const nextServices = isUpdate
      ? existing.map((s) => (s.id === service.id ? service : s))
      : [...existing, service];
    const key = aiProviderKey(service.id);
    const nextProviders = isUpdate
      ? current.translate_providers
      : [...current.translate_providers.filter((x) => x !== "ai" && x !== key), key];
    const next: Config = {
      ...current,
      ai_translate_services: nextServices,
      translate_providers: nextProviders,
    };
    cfgRef.current = next;
    setCfg(next);
    setModal(null);
    void persistConfig({
      ai_translate_services: nextServices,
      ...(isUpdate ? {} : { translate_providers: nextProviders }),
    });
  };

  const duplicateAiTranslateService = (source: AiTranslateService) => {
    const current = cfgRef.current ?? cfg;
    const existing = current.ai_translate_services ?? [];
    const copy: AiTranslateService = {
      ...source,
      id: crypto.randomUUID(),
      name: uniqueName(`${source.name.trim() || "AI 翻译"} 副本`, existing.map((s) => s.name)),
    };
    const idx = existing.findIndex((s) => s.id === source.id);
    const nextServices = idx >= 0
      ? [...existing.slice(0, idx + 1), copy, ...existing.slice(idx + 1)]
      : [...existing, copy];
    const srcKey = aiProviderKey(source.id);
    const copyKey = aiProviderKey(copy.id);
    const baseProviders = current.translate_providers.filter((x) => x !== "ai");
    const pIdx = baseProviders.indexOf(srcKey);
    const nextProviders = pIdx >= 0
      ? [...baseProviders.slice(0, pIdx + 1), copyKey, ...baseProviders.slice(pIdx + 1)]
      : [...baseProviders, copyKey];
    const next: Config = {
      ...current,
      ai_translate_services: nextServices,
      translate_providers: nextProviders,
    };
    cfgRef.current = next;
    setCfg(next);
    setModal({ kind: "ai-translate", service: copy });
    void persistConfig({
      ai_translate_services: nextServices,
      translate_providers: nextProviders,
    });
  };

  const deleteAiTranslateService = (id: string) => {
    const current = cfgRef.current ?? cfg;
    const nextServices = (current.ai_translate_services ?? []).filter((s) => s.id !== id);
    const key = aiProviderKey(id);
    const nextProviders = current.translate_providers.filter((x) => x !== key && x !== "ai");
    const clearLegacy = nextServices.length === 0 && Boolean(current.ai_translate_provider);
    const next: Config = {
      ...current,
      ai_translate_services: nextServices,
      translate_providers: nextProviders,
      ...(clearLegacy ? { ai_translate_provider: "" } : {}),
    };
    cfgRef.current = next;
    setCfg(next);
    setModal(null);
    void persistConfig({
      ai_translate_services: nextServices,
      translate_providers: nextProviders,
      ...(clearLegacy ? { ai_translate_provider: "" } : {}),
    });
  };

  const traditionalSummary = (p: string): string => {
    switch (p) {
      case "google":
        return cfg.google_base?.trim() ? "已配置自定义接口" : "官方默认接口，免费免配置";
      case "bing":
        return "内置免费接口，无需配置";
      case "volcengine":
        return providerReady(p, cfg) ? "已配置密钥（每月 200 万字符免费）" : "点击配置 AccessKey 密钥";
      case "baidu":
        return providerReady(p, cfg) ? "已配置密钥" : "点击配置 APP ID 与密钥";
      case "youdao":
        return providerReady(p, cfg) ? "已配置密钥" : "点击配置应用 ID 与密钥";
      case "deepl":
        return providerReady(p, cfg)
          ? cfg.deepl_key.trim().endsWith(":fx")
            ? "已配置免费版 API Key"
            : "已配置专业版 API Key"
          : "点击配置 API Key";
      case "deeplx":
        return providerReady(p, cfg) ? "已配置 DeepLX 接口" : "点击配置 DeepLX 接口地址";
      default:
        return "";
    }
  };

  const proxySummary = cfg.proxy.trim() || "跟随系统";

  return (
    <div className="settings">
      <aside className="s-nav" aria-label="设置分类">
        <div className="s-brand">
          <img className="s-logo-img" src={appIcon} alt="Ctrl Ctrl" draggable={false} />
          <div>
            <div className="s-brand-name">Ctrl Ctrl</div>
            <div className="s-brand-ver">v{version} · 自动保存</div>
          </div>
        </div>

        <div className="s-search-wrap">
          <div className="s-search-box">
            <SearchIcon size={13.5} />
            <input
              value={searchQuery}
              placeholder="搜索设置项…"
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && searchQuery) {
                  e.preventDefault();
                  setSearchQuery("");
                } else if (e.key === "Enter" && searchHits[0]) {
                  navigateTo(searchHits[0].tab, searchHits[0].anchor);
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="s-search-clear"
                title="清空搜索"
                onClick={() => setSearchQuery("")}
              >
                <XIcon size={11} />
              </button>
            )}
          </div>
        </div>

        <nav className="s-nav-scroll" role="tablist" aria-orientation="vertical">
          {searchQuery.trim() ? (
            <div className="s-nav-list">
              {searchHits.length === 0 && <div className="s-search-empty">未找到匹配设置项</div>}
              {searchHits.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  className="s-search-hit"
                  onClick={() => navigateTo(hit.tab, hit.anchor)}
                >
                  <span className="s-hit-title">{hit.title}</span>
                  <span className="s-hit-group">{hit.group}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="s-nav-list">
              {NAV_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  className={tab === t.id ? "active" : ""}
                  onClick={() => navigateTo(t.id)}
                >
                  {t.icon}
                  <span>{t.name}</span>
                </button>
              ))}
            </div>
          )}
        </nav>

        <div className="s-nav-foot">
          <div className="s-nav-list">
            <button
              type="button"
              role="tab"
              aria-selected={tab === ABOUT_TAB.id}
              className={tab === ABOUT_TAB.id ? "active" : ""}
              onClick={() => navigateTo(ABOUT_TAB.id)}
            >
              {ABOUT_TAB.icon}
              <span>{ABOUT_TAB.name}</span>
              {updateState?.phase === "available" &&
                updateState.update &&
                cfg.skipped_update_version !== updateState.update.version && (
                  <span className="s-nav-dot" title={`发现新版本 v${updateState.update.version}`} />
                )}
            </button>
          </div>
        </div>
      </aside>

      <div className="s-body">
        {notice && (
          <div className={`s-autosave-toast ${notice.kind}`} role="status">
            <span className="s-autosave-dot" />
            <span>{notice.text}</span>
          </div>
        )}

        <main className="s-main" ref={mainRef} role="tabpanel">
          {tab === "general" && (
            <section className="s-section">
              <SectionHead id="sec-general" title="通用与外观" desc="开机自启、主题皮肤、字体排版、全局网络代理与本地数据（修改后自动即时生效）" />

              <div className="s-card">
                <Row label="开机自动启动" desc="随 Windows 登录静默启动至系统托盘">
                  <Switch checked={cfg.launch_at_startup} onChange={(v) => setNow("launch_at_startup", v)} />
                </Row>
                <Row
                  label="空搜索时展示下拉框"
                  desc="关闭时仅保留极简单行搜索框，输入内容、按 ↓ 键或进入工具模式时自动展开；也可随时点击搜索栏右侧按钮切换"
                >
                  <Switch checked={cfg.show_home_dropdown} onChange={(v) => setNow("show_home_dropdown", v)} />
                </Row>
              </div>

              <h3 id="sec-appearance">外观主题</h3>
              <div className="s-card">
                <div className="theme-gallery">
                  <div className="theme-gallery-head">
                    <div className="s-row-label">皮肤配色</div>
                    <div className="s-row-desc">选择配色后，所有窗口同步切换</div>
                  </div>
                  <div className="theme-grid" role="radiogroup" aria-label="外观主题">
                    {THEMES.filter((t) => t.id !== "system").map((t) => {
                      const active = resolveTheme(cfg.theme, window.matchMedia("(prefers-color-scheme: dark)").matches).skin === t.id;
                      const p = t.preview;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`theme-card${active ? " active" : ""}`}
                          onClick={() => setNow("theme", t.id)}
                        >
                          <div
                            className={`theme-thumb${t.hardware ? " is-hardware" : ""}${t.glass ? " is-glass" : ""}${t.id === "glass-dark" ? " is-dark" : ""}`}
                            style={{ backgroundColor: p.bg, borderColor: p.border, color: p.muted }}
                          >
                            <div
                              className="theme-thumb-bar"
                              style={{
                                background: p.surface,
                                borderColor: p.border,
                              }}
                            >
                              <span className="theme-thumb-dot" style={{ background: p.accent }} />
                              <span className="theme-thumb-line" style={{ background: p.fg }} />
                            </div>
                            <div className="theme-thumb-rows">
                              <div
                                className="theme-thumb-pill"
                                style={{
                                  background: p.surface,
                                  borderColor: p.border,
                                }}
                              >
                                <span className="theme-thumb-line" style={{ background: p.fg, width: "68%" }} />
                              </div>
                              <span className="theme-thumb-accent" style={{ background: p.accent }} />
                            </div>
                          </div>
                          <div className="theme-meta">
                            <div className="theme-title-row">
                              <span className="theme-name">{t.name}</span>
                              {active && <span className="theme-tag">使用中</span>}
                            </div>
                            <span className="theme-desc">{t.desc}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <Row label="跟随系统" desc="根据 Windows 明暗模式切换所选系列的浅色和深色主题">
                  <select aria-label="跟随系统的主题系列" value={cfg.theme === "system-hardware" || cfg.theme === "hardware" || cfg.theme === "dark" ? "system-hardware" : cfg.theme === "system-glass" || cfg.theme === "glass-light" || cfg.theme === "glass-dark" ? "system-glass" : "system"} disabled={!normalizeThemeId(cfg.theme).startsWith("system")} onChange={(e) => setNow("theme", normalizeThemeId(e.target.value))}>
                    <option value="system">Windows 11 Pro</option>
                    <option value="system-hardware">键帽</option>
                    <option value="system-glass">玻璃</option>
                  </select>
                  <Switch checked={normalizeThemeId(cfg.theme).startsWith("system")} onChange={(on) => {
                    const current = normalizeThemeId(cfg.theme);
                    const family = current === "hardware" || current === "dark" ? "system-hardware" : current === "glass-light" || current === "glass-dark" ? "system-glass" : "system";
                    setNow("theme", on ? family : resolveTheme(current, window.matchMedia("(prefers-color-scheme: dark)").matches).skin);
                  }} />
                </Row>
              </div>

              <h3 id="sec-fonts">字体</h3>
              <div className="s-card">
                <Row
                  label="应用字体"
                  desc="全局统一用于界面文字、Ctrl / Alt 快捷键键帽、列表预览与终端输出；选择纯英文字体时中文自动回退至微软雅黑"
                >
                  <select
                    className="font-select"
                    value={cfg.ui_font}
                    onChange={(e) => setNow("ui_font", e.target.value)}
                  >
                    <option value="">系统默认（Segoe UI + 微软雅黑）</option>
                    {cfg.ui_font && !fontGroups.allSet.has(cfg.ui_font) && (
                      <option value={cfg.ui_font}>{fontLabel(cfg.ui_font)}</option>
                    )}
                    {fontGroups.uiRec.length > 0 && (
                      <optgroup label="推荐字体（本机已安装）">
                        {fontGroups.uiRec.map((n) => (
                          <option key={n} value={n}>
                            {fontLabel(n)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {fontGroups.monoRec.length > 0 && (
                      <optgroup label="编程 / 等宽字体（本机已安装）">
                        {fontGroups.monoRec.map((n) => (
                          <option key={n} value={n}>
                            {fontLabel(n)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {fontGroups.rest.length > 0 && (
                      <optgroup label={`全部系统字体 (${fontGroups.rest.length})`}>
                        {fontGroups.rest.map((n) => (
                          <option key={n} value={n}>
                            {fontLabel(n)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </Row>
                <div className="font-preview">
                  <div className="font-preview-ui">
                    Ctrl Ctrl 极速启动器 · Search Apps &amp; Files · 0123456789
                  </div>
                  <div className="font-preview-kbd">
                    <KeyCombo keys={["Ctrl", "Ctrl"]} joiner="·" />
                    <KeyCombo keys={["Alt", "1"]} />
                    <KeyCombo keys={["Ctrl", "↵"]} />
                    <span className="mono">
                      const ctrl = &quot;192.168.1.1:8080&quot;; // 0xFF -&gt; 255
                    </span>
                  </div>
                </div>
              </div>

              <h3>网络代理</h3>
              <div className="s-card">
                <Row label="自动查询公网 IP" desc="打开 IP 模块时自动联系公网 IP 查询服务">
                  <Switch checked={cfg.ip_auto_public} onChange={(v) => setNow("ip_auto_public", v)} />
                </Row>
                <Row
                  label="HTTP 代理"
                  desc="用于聚合翻译、视觉 OCR API、实时汇率与公网 IP 查询，例如 http://127.0.0.1:7890，留空则跟随系统"
                >
                  <input
                    className="wide mono"
                    placeholder="http://127.0.0.1:7890"
                    value={cfg.proxy}
                    onChange={(e) => setDebounced("proxy", e.target.value)}
                    onBlur={flushPending}
                  />
                </Row>
              </div>

              <h3>数据与索引</h3>
              <div className="s-card">
                <Row label="本地索引维护" desc="手动重新扫描已安装应用、内置目录文件与浏览器书签索引">
                  <button type="button" className="btn" onClick={() => triggerReindex()}>
                    重建索引
                  </button>
                </Row>
                <Row label="本地数据目录" desc="存放配置文件、剪贴板历史、文本片段与图标缓存的文件夹">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openDataDir().catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    打开数据目录
                  </button>
                </Row>
              </div>
            </section>
          )}

          {tab === "hotkeys" && (
            <section className="s-section">
              <SectionHead id="sec-hotkeys" title="快捷键与指令" desc="配置全局呼出热键，并查看统一的内置快捷键与工具指令速查" />

              <h3>核心唤起</h3>
              <div className="s-card">
                <Row label="唤起启动器" desc="推荐使用双击 Ctrl，轻量且几乎不与任何软件冲突">
                  <select
                    value={isDoubleTap ? cfg.hotkey : "custom"}
                    onChange={(e) => setNow("hotkey", e.target.value === "custom" ? "Alt+Space" : e.target.value)}
                  >
                    {DOUBLE_TAPS.map(([v, n]) => (
                      <option key={v} value={v}>
                        {n}
                      </option>
                    ))}
                    <option value="custom">自定义组合键</option>
                  </select>
                  {!isDoubleTap && <HotkeyInput value={cfg.hotkey} onChange={(v) => setNow("hotkey", v)} />}
                  {hotkeyControl("hotkey")}
                </Row>
                <Row label="剪贴板浮窗" desc="在鼠标旁全局呼出轻量剪贴板浮窗，留空可关闭">
                  <HotkeyInput value={cfg.clipboard_hotkey} onChange={(v) => setNow("clipboard_hotkey", v)} />
                  {hotkeyControl("clipboard_hotkey")}
                </Row>
                <Row label="划词翻译浮窗" desc="自动复制当前选中的文本并在鼠标旁弹出翻译卡片，留空可关闭">
                  <HotkeyInput value={cfg.translate_hotkey} onChange={(v) => setNow("translate_hotkey", v)} />
                  {hotkeyControl("translate_hotkey")}
                </Row>
              </div>

              <h3>截图与采集</h3>
              <div className="s-card">
                {([
                  ["screenshot_hotkey", "区域截图", "框选区域或吸附窗口进行标注与保存"],
                  ["screenshot_ocr_hotkey", "截图 OCR", "框选屏幕区域直接提取文字"],
                  ["screenshot_translate_hotkey", "截图翻译", "框选区域识别并在原位覆盖译文"],
                  ["screenshot_gif_hotkey", "录制 GIF", "框选区域开始录制，再次按下停止并预览"],
                  ["screenshot_scroll_hotkey", "长截图", "框选滚动区域并拼接长截图"],
                  ["color_picker_hotkey", "屏幕取色器", "唤起放大镜吸管，左键逐像素取色并复制 HEX / RGB / HSL"],
                  ["pin_hotkey", "剪贴板贴图", "将当前剪贴板图片或纯文本置顶贴在屏幕"],
                ] as const).map(([key, label, desc]) => (
                  <Row key={key} label={label} desc={`${desc}（留空可关闭）`}>
                    <HotkeyInput value={cfg[key]} onChange={(value) => setNow(key, value)} />
                    {hotkeyControl(key)}
                  </Row>
                ))}
              </div>

              <h3 id="sec-shortcuts-ref">列表与窗口操作（内置）</h3>
              <div className="s-card padded">
                <div className="sc-grid">
                  <div className="sc-row">
                    <span className="sc-label">打开所在文件夹 / 粘贴替换</span>
                    <KeyCombo keys={["Ctrl", "Enter"]} />
                  </div>
                  <div className="sc-row">
                    <span className="sc-label">更多动作菜单（管理员/终端/置顶）</span>
                    <span className="sc-tokens">
                      <KeyCombo keys={["Ctrl", "K"]} />
                      <span className="sc-sep">/</span>
                      <span className="sc-mouse-tag">右键</span>
                    </span>
                  </div>
                  <div className="sc-row">
                    <span className="sc-label">置顶条目 / 固定剪贴板</span>
                    <KeyCombo keys={["Ctrl", "P"]} />
                  </div>
                  <div className="sc-row">
                    <span className="sc-label">快速执行第 1–9 项</span>
                    <KeyCombo keys={["Alt", "1…9"]} />
                  </div>
                  <div className="sc-row">
                    <span className="sc-label">清空输入 / 退回主搜索 / 隐藏</span>
                    <KeyCombo keys={["Esc"]} />
                  </div>
                  <div className="sc-row">
                    <span className="sc-label">打开设置窗口</span>
                    <KeyCombo keys={["Ctrl", ","]} />
                  </div>
                </div>
              </div>

              <h3>工具模式（在主启动器内输入前缀 + 空格，或按快捷键直达）</h3>
              <div className="s-card padded">
                <div className="sc-grid">
                  {[
                    { title: "文件搜索", sub: "Everything 毫秒检索与双栏预览", cmds: ["f"], hk: ["Ctrl", "1"] },
                    { title: "剪贴板历史", sub: "主窗双栏 / 卡片视图，支持拆出浮窗", cmds: ["cb"], hk: ["Ctrl", "2"] },
                    { title: "聚合翻译", sub: "主窗多引擎对照，支持拆出浮窗", cmds: ["tr"], hk: ["Ctrl", "3"] },
                    { title: "文本片段", sub: "模板变量与全局缩写展开", cmds: ["sn"], hk: ["Ctrl", "4"] },
                    { title: "时间戳工具", sub: "秒/毫秒互转与日期推算", cmds: ["ts"], hk: ["Ctrl", "5"] },
                    { title: "开发工具箱", sub: "JSON / JWT / Base64 / 哈希 / UUID", cmds: ["dev"], hk: ["Ctrl", "6"] },
                    { title: "Shell 终端", sub: "内联或外部运行 sh/PS/CMD/WSL", cmds: [">", "sh"], hk: ["Ctrl", "7"] },
                    { title: "IP 与网络", sub: "物理网卡 / 直连与代理公网 / CIDR", cmds: ["ip"], hk: ["Ctrl", "8"] },
                    { title: "计算与换算", sub: "全能算式 / 实时汇率 / 单位 / 进制 / 色值", cmds: ["=", "calc"], hk: ["Ctrl", "9"] },
                    { title: "全部功能目录", sub: "截图、贴图、窗口切换与系统电源指令", cmds: ["/"] },
                    { title: "窗口 / 书签 / 进程", sub: "切换窗口 / 查书签 / 按内存结束进程", cmds: ["w", "bm", "kill"] },
                  ].map((m) => (
                    <div key={m.title} className="sc-row">
                      <div className="sc-info">
                        <span className="sc-title">{m.title}</span>
                        <span className="sc-sub">{m.sub}</span>
                      </div>
                      <div className="sc-tokens">
                        {m.cmds.map((c) => (
                          <code key={c} className="cmd-chip">
                            {c}
                          </code>
                        ))}
                        {m.hk && <KeyCombo keys={m.hk} />}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <h3>主搜索框即输即用（无需前缀）</h3>
              <div className="s-card">
                <div className="s-row sc-direct-row">
                  <div className="s-row-info">
                    <div className="s-row-label">全能计算、实时汇率、单位与进制换算</div>
                    <div className="s-row-desc">直接用中文自然输入即刻预览（回车复制 · Tab 展开面板），也可按 Ctrl+9 或搜「汇率 / 单位 / 进制」打开可视化界面</div>
                  </div>
                  <div className="sc-tokens wrap-end">
                    <code className="cmd-chip">100美元</code>
                    <code className="cmd-chip">512mb转gb</code>
                    <code className="cmd-chip">37度</code>
                    <code className="cmd-chip">255转二进制</code>
                    <code className="cmd-chip">(12+8)×5</code>
                  </div>
                </div>
                <div className="s-row sc-direct-row">
                  <div className="s-row-info">
                    <div className="s-row-label">系统电源与日常维护指令</div>
                    <div className="s-row-desc">关机、重启与清空回收站均带二次确认保护</div>
                  </div>
                  <div className="sc-tokens wrap-end">
                    <code className="cmd-chip">锁屏</code>
                    <code className="cmd-chip">睡眠</code>
                    <code className="cmd-chip">清空回收站</code>
                    <code className="cmd-chip">重启</code>
                  </div>
                </div>
              </div>
            </section>
          )}

          {tab === "search" && (
            <section className="s-section">
              <SectionHead id="sec-files" title="搜索与终端" desc="统一管理本地文件检索、网页搜索引擎、浏览器书签与 Shell 终端环境" />

              <h3>文件搜索</h3>
              <div className="s-card">
                <Row
                  label="优先使用 Everything"
                  desc="Everything 运行时毫秒级检索全盘文件，未开启时自动提示并回退到内置目录索引"
                >
                  <Switch checked={cfg.use_everything} onChange={(v) => setNow("use_everything", v)} />
                </Row>
                <Row
                  label="Everything 运行状态"
                  desc={
                    evStatus?.running
                      ? "Everything 正在后台运行，已连接 IPC 全盘搜索"
                      : evStatus?.installed
                        ? `已检测到安装（${evStatus.exe_path}），但当前未启动`
                        : "未在本机检测到 Everything，可下载安装获得全盘毫秒级文件检索"
                  }
                >
                  <span className={`ready-tag${evStatus?.running ? " ok" : evStatus?.installed ? " warn" : ""}`}>
                    {evStatus?.running ? "运行中" : evStatus?.installed ? "未开启" : "未安装"}
                  </span>
                  {!evStatus?.running && evStatus?.installed && (
                    <button
                      type="button"
                      className="btn"
                      disabled={evLaunching}
                      onClick={() => {
                        setEvLaunching(true);
                        api
                          .launchEverything()
                          .then((ok) => {
                            api.everythingStatus().then(setEvStatus).catch(() => {});
                            showNotice(ok ? "ok" : "err", ok ? "Everything 已启动" : "已触发启动，请稍候检查托盘", 3000);
                          })
                          .catch((e) => showNotice("err", errText(e), 4500))
                          .finally(() => setEvLaunching(false));
                      }}
                    >
                      {evLaunching ? "启动中…" : "启动 Everything"}
                    </button>
                  )}
                  {!evStatus?.running && !evStatus?.installed && (
                    <button type="button" className="btn" onClick={() => api.openUrl("https://www.voidtools.com/")}>
                      下载 Everything
                    </button>
                  )}
                </Row>
              </div>

              <div className="s-card padded">
                <p className="s-hint">内置索引目录（Everything 未启用或未开启时扫描以下目录）：</p>
                <div className="stack">
                  {cfg.file_dirs.map((d, i) => (
                    <div className="list-row" key={d + i}>
                      <span className="mono grow dir-pill">{d}</span>
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => setNow("file_dirs", cfg.file_dirs.filter((_, j) => j !== i))}
                      >
                        移除
                      </button>
                    </div>
                  ))}
                  <div className="list-row">
                    <input
                      className="grow"
                      placeholder="添加本地目录路径，例如 D:\Projects（回车添加）"
                      value={newDir}
                      onChange={(e) => setNewDir(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const d = newDir.trim();
                          if (d && !cfg.file_dirs.some((x) => x.toLowerCase() === d.toLowerCase())) {
                            setNow("file_dirs", [...cfg.file_dirs, d]);
                          }
                          setNewDir("");
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        const d = newDir.trim();
                        if (d && !cfg.file_dirs.some((x) => x.toLowerCase() === d.toLowerCase())) {
                          setNow("file_dirs", [...cfg.file_dirs, d]);
                        }
                        setNewDir("");
                      }}
                    >
                      添加目录
                    </button>
                  </div>
                </div>
              </div>

              <h3 id="sec-websearch">网页搜索</h3>
              <div className="s-card padded">
                <p className="s-hint">
                  在搜索框输入 <code>关键词 + 空格 + 内容</code> 直达搜索（如 <code>g tauri</code>）。第一项将作为默认搜索引擎。
                </p>
                <div className="stack">
                  {cfg.web_searches.map((w, i) => (
                    <div className="list-row" key={i}>
                      <input
                        className="w-kw"
                        placeholder="关键字"
                        value={w.keyword}
                        onChange={(e) => updateWs(i, { keyword: e.target.value })}
                        onBlur={flushPending}
                      />
                      <input
                        className="w-name"
                        placeholder="名称"
                        value={w.name}
                        onChange={(e) => updateWs(i, { name: e.target.value })}
                        onBlur={flushPending}
                      />
                      <input
                        className="grow mono"
                        placeholder="https://...?q={query}"
                        value={w.url}
                        onChange={(e) => updateWs(i, { url: e.target.value })}
                        onBlur={flushPending}
                      />
                      <div className="order-btns">
                        <button
                          type="button"
                          className="btn ghost"
                          title="上移"
                          disabled={i === 0}
                          onClick={() => setNow("web_searches", moveItem(cfg.web_searches, i, -1))}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="btn ghost"
                          title="下移"
                          disabled={i === cfg.web_searches.length - 1}
                          onClick={() => setNow("web_searches", moveItem(cfg.web_searches, i, 1))}
                        >
                          ↓
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn ghost danger"
                        onClick={() => setNow("web_searches", cfg.web_searches.filter((_, j) => j !== i))}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                  <div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        setNow("web_searches", [
                          ...cfg.web_searches,
                          { keyword: "", name: "", url: "https://example.com/?q={query}" },
                        ])
                      }
                    >
                      + 添加搜索引擎
                    </button>
                  </div>
                </div>
              </div>

              <h3 id="sec-bookmarks">浏览器书签</h3>
              <div className="s-card">
                <Row
                  label="启用浏览器书签索引"
                  desc={`自动读取 Edge / Chrome / Brave 本地书签（当前已索引 ${bmCount} 条）`}
                >
                  <Switch checked={cfg.bookmarks_enabled} onChange={(v) => setNow("bookmarks_enabled", v)} />
                </Row>
                <Row label="同步本地书签" desc="在浏览器中新增或整理书签后，可手动立即刷新本地缓存">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => triggerReindex("已在后台刷新浏览器书签索引")}
                  >
                    立即刷新
                  </button>
                </Row>
              </div>

              <h3 id="sec-terminal">Shell 终端</h3>
              <div className="s-card">
                <Row
                  label="默认执行终端"
                  desc="输入 > 或 sh 唤起终端视图时默认使用的 Shell（也可在视图内按 Tab 随时切换）"
                >
                  <select value={cfg.default_shell} onChange={(e) => setNow("default_shell", e.target.value)}>
                    {(shells.length
                      ? shells
                      : [
                          { id: "sh", name: "sh / Bash", bin: "bash.exe", available: true },
                          { id: "powershell", name: "PowerShell", bin: "powershell.exe", available: true },
                          { id: "pwsh", name: "pwsh 7", bin: "pwsh.exe", available: true },
                          { id: "cmd", name: "CMD", bin: "cmd.exe", available: true },
                          { id: "wsl", name: "WSL", bin: "wsl.exe", available: true },
                        ]
                    ).map((s) => (
                      <option key={s.id} value={s.id} disabled={!s.available}>
                        {s.name}
                        {s.available ? "" : "（未检测到）"}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row label="默认工作目录" desc="执行 Shell 命令时的初始目录，留空默认使用当前用户主目录">
                  <input
                    className="wide mono"
                    placeholder="例如 D:\code"
                    value={cfg.shell_cwd}
                    onChange={(e) => setDebounced("shell_cwd", e.target.value)}
                    onBlur={flushPending}
                  />
                </Row>
              </div>
            </section>
          )}

          {tab === "clipboard" && (
            <section className="s-section">
              <SectionHead
                id="sec-clipboard"
                title="剪贴板与片段"
                desc="管理复制历史记录、过期清理策略以及全局文本片段缩写展开"
                action={<HotkeyJump label="剪贴板浮窗" hotkey={cfg.clipboard_hotkey} onJump={() => navigateTo("hotkeys")} />}
              />

              <h3>剪贴板历史</h3>
              <div className="s-card">
                <Row label="启用历史记录" desc="自动保存复制的文本、图片与文件，并跳过密码管理器的敏感数据">
                  <Switch checked={cfg.clipboard_enabled} onChange={(v) => setNow("clipboard_enabled", v)} />
                </Row>
                <Row label="定时自动过期清理" desc="程序启动时及后台每小时自动清理过期未固定记录（含图片文件与孤立缓存）">
                  <select
                    value={cfg.clipboard_retention_days}
                    onChange={(e) => setNow("clipboard_retention_days", Number(e.target.value))}
                  >
                    <option value={1}>保留 1 天</option>
                    <option value={7}>保留 7 天</option>
                    <option value={30}>保留 30 天（推荐）</option>
                    <option value={90}>保留 90 天</option>
                    <option value={0}>永不按时间过期</option>
                  </select>
                </Row>
                <Row label="最多保留条数" desc="超出上限（10–10000）时自动删除最旧的未固定记录，已固定条目不受影响">
                  <input
                    type="number"
                    className="num-input"
                    min={10}
                    max={10000}
                    aria-label="最多保留条数"
                    value={clipMaxDraft}
                    onChange={(e) => {
                      clipMaxEditing.current = true;
                      setClipMaxDraft(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (!e.repeat) applyClipMax();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelClipMax();
                      }
                    }}
                  />
                  <button type="button" className="btn" disabled={clipMaxSaving} onClick={applyClipMax}>应用</button>
                  <button type="button" className="btn ghost" onClick={cancelClipMax}>取消</button>
                </Row>
                <Row
                  label="当前存储占用"
                  desc={
                    clipStats
                      ? `共 ${clipStats.total} 条（已固定 ${clipStats.pinned} 条，图片 ${clipStats.image_count} 张），占用 ${formatBytes(clipStats.disk_bytes)}`
                      : "正在统计存储占用…"
                  }
                >
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      api
                        .clipCleanup()
                        .then((n) => {
                          api.clipStats().then(setClipStats).catch(() => {});
                          showNotice("ok", n > 0 ? `已清理 ${n} 条过期/超限记录` : "当前没有需要清理的过期记录", 3000);
                        })
                        .catch((e) => showNotice("err", errText(e), 4500))
                    }
                  >
                    立即清理过期
                  </button>
                  <button
                    type="button"
                    className={`btn danger${confirmClear ? " confirm-armed" : ""}`}
                    onClick={() => {
                      if (!confirmClear) {
                        setConfirmClear(true);
                        clearTimeout(clearTimer.current);
                        clearTimer.current = window.setTimeout(() => setConfirmClear(false), 3500);
                        return;
                      }
                      setConfirmClear(false);
                      clearTimeout(clearTimer.current);
                      api
                        .clipClear()
                        .then(() => {
                          api.clipStats().then(setClipStats).catch(() => {});
                          showNotice("ok", "已清空未固定记录", 2600);
                        })
                        .catch((e) => showNotice("err", errText(e), 4500));
                    }}
                  >
                    {confirmClear ? "再次点击确认清空" : "清空全部"}
                  </button>
                </Row>
              </div>

              <h3 id="sec-snippets">文本片段 (Snippets)</h3>
              <div className="s-card">
                <Row
                  label="全局缩写自动展开"
                  desc={`在任意软件中输入片段缩写（如 ;mail / ;date）自动替换为完整文本（当前已保存 ${snippetCount} 条片段）`}
                >
                  <Switch
                    checked={cfg.snippet_expand_enabled}
                    onChange={(v) => setNow("snippet_expand_enabled", v)}
                  />
                </Row>
              </div>

              <div className="s-card padded">
                <p className="s-hint">支持的动态变量（可在片段正文中直接使用）：</p>
                <div className="sc-grid">
                  {SNIPPET_VARS.map((v) => (
                    <div key={v.token} className="sc-row">
                      <span className="sc-label">{v.desc}</span>
                      <code className="cmd-chip">{v.token}</code>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {tab === "ai" && (
            <section className="s-section">
              <SectionHead
                id="sec-ai-services"
                title="AI 服务"
                desc="集中管理 OpenAI 兼容服务商的接口地址与密钥，供 AI 翻译与视觉 OCR 按需选模型复用"
                action={
                  <>
                    <button
                      type="button"
                      className="btn"
                      disabled={!!aiBusy.detect}
                      onClick={() => {
                        setAiBusy((s) => ({ ...s, detect: "detect" }));
                        magpieBaseUrl()
                          .then(
                            (base_url) => {
                              saveAiProvider({
                                id: crypto.randomUUID(),
                                name: uniqueName("Magpie 网关", aiProviders.map((p) => p.name)),
                                base_url,
                                api_key: "",
                                model: "",
                              });
                              showNotice("ok", "已添加本机 Magpie 网关", 3000);
                            },
                            (e) => showNotice("err", errText(e), 5000),
                          )
                          .finally(() => setAiBusy((s) => ({ ...s, detect: "" })));
                      }}
                    >
                      {aiBusy.detect ? "检测中…" : "检测本机 Magpie"}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => setModal({ kind: "ai-provider", provider: null, preset: AI_PROVIDER_PRESETS[0] })}
                    >
                      + 添加服务商
                    </button>
                  </>
                }
              />

              <div className="s-card svc-card">
                {aiProviders.length === 0 ? (
                  <div className="svc-empty">
                    <div className="svc-empty-title">尚未配置 AI 服务商</div>
                    <p className="s-hint">选择一个常用预设快速添加，配置好连接后即可在「翻译与 OCR」中选择模型使用。</p>
                    <div className="s-chip-row">
                      {AI_PROVIDER_PRESETS.map((preset) => (
                        <button
                          key={preset.name}
                          type="button"
                          className="s-chip"
                          onClick={() => setModal({ kind: "ai-provider", provider: null, preset })}
                        >
                          + {preset.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="svc-card-head">
                      <span className="svc-card-title">已配置服务商（{aiProviders.length}）</span>
                      <span className="svc-card-tip">双击或点击编辑可修改连接信息</span>
                    </div>
                    <div className="svc-list">
                      {aiProviders.map((provider) => {
                        const discovered = aiModelLists[provider.id];
                        const ready = Boolean(provider.base_url.trim());
                        return (
                          <div
                            className="provider-row clickable"
                            key={provider.id}
                            title="双击编辑此 AI 服务商"
                            onDoubleClick={(e) => {
                              if ((e.target as Element).closest("button, input, select, a")) return;
                              setModal({ kind: "ai-provider", provider });
                            }}
                          >
                            <ProviderIcon provider="ai" hint={`${provider.name} ${provider.base_url}`} size={20} />
                            <div className="provider-info grow">
                              <div className="provider-title-row">
                                <span className="provider-name">{provider.name || "未命名服务商"}</span>
                                {discovered && discovered.length > 0 ? (
                                  <span className="ready-tag ok">{discovered.length} 个模型</span>
                                ) : !ready ? (
                                  <span className="ready-tag warn">待完善</span>
                                ) : null}
                              </div>
                              <span className="provider-sub mono">{provider.base_url || "未填写 Base URL"}</span>
                            </div>
                            <div className="provider-acts">
                              <button
                                type="button"
                                className="btn ghost"
                                disabled={!!aiBusy[provider.id] || !ready}
                                onClick={() => void fetchProviderModels(provider, false)}
                              >
                                {aiBusy[provider.id] === "models" ? "检测中…" : "测试"}
                              </button>
                              <button
                                type="button"
                                className="btn ghost"
                                onClick={() => setModal({ kind: "ai-provider", provider })}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="btn ghost danger"
                                onClick={() => deleteAiProvider(provider.id)}
                              >
                                删除
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
              <p className="s-hint">Magpie 网关密钥取决于网关设置，允许匿名访问时可留空。通过网关发送的内容可能继续发送给所选上游服务商，请查阅其隐私政策。</p>
            </section>
          )}

          {tab === "translate" && (() => {
            const enabledProviders = allProviders.filter((p) => !(p === "ai" && aiTranslateServices.length === 0) && cfg.translate_providers.includes(p));
            const disabledProviders = allProviders.filter((p) => (p === "ai" && aiTranslateServices.length === 0) || !cfg.translate_providers.includes(p));
            const renderTranslateRow = (p: string, showOrder: boolean) => {
              const isAiPlaceholder = p === "ai" && aiTranslateServices.length === 0;
              const isAi = isAiTranslateId(p);
              const meta = providerDisplayMeta(p, cfg);
              const resolved = isAi && !isAiPlaceholder ? resolveAiEngine(p, cfg) : null;
              const enabled = cfg.translate_providers.includes(p);
              const ready = providerReady(p, cfg);
              const idx = cfg.translate_providers.indexOf(p);
              const configurable = isAi || p !== "bing";

              if (isAiPlaceholder) {
                return (
                  <div
                    className="provider-row clickable"
                    key={p}
                    onDoubleClick={(e) => {
                      if ((e.target as Element).closest("button, input, select, a")) return;
                      setModal({ kind: "ai-translate", service: null });
                    }}
                  >
                    <ProviderIcon provider={p} size={20} />
                    <div className="provider-info grow">
                      <div className="provider-title-row">
                        <span className="provider-name">AI 翻译</span>
                        <span className="ready-tag">未添加</span>
                      </div>
                      <span className="provider-sub">支持添加多个自定义名称、模型与提示词的 AI 翻译服务</span>
                    </div>
                    <div className="provider-acts">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setModal({ kind: "ai-translate", service: null })}
                      >
                        + 添加
                      </button>
                    </div>
                  </div>
                );
              }

              const openEdit = () => {
                if (isAi && resolved?.engine) {
                  setModal({ kind: "ai-translate", service: resolved.engine });
                } else if (!isAi && p !== "bing") {
                  setModal({ kind: "trad-translate", provider: p });
                }
              };

              return (
                <div
                  className={`provider-row${configurable ? " clickable" : ""}`}
                  key={p}
                  title={configurable ? "双击配置或编辑" : undefined}
                  onDoubleClick={(e) => {
                    if ((e.target as Element).closest("button, input, select, a")) return;
                    openEdit();
                  }}
                >
                  <ProviderIcon provider={p} hint={meta.iconHint} size={20} />
                  <div className="provider-info grow">
                    <div className="provider-title-row">
                      <span className="provider-name">{meta.name}</span>
                      {!ready && <span className="ready-tag warn">待配置</span>}
                    </div>
                    <span className="provider-sub">
                      {isAi && resolved
                        ? [
                            resolved.provider?.name || "未选 AI 服务",
                            resolved.effectiveModel || "未选模型",
                            AI_MODES[resolved.effectiveMode] ?? resolved.effectiveMode,
                          ].join(" · ")
                        : traditionalSummary(p)}
                    </span>
                  </div>
                  <div className="provider-acts">
                    {configurable && (
                      <button type="button" className="btn ghost" onClick={openEdit}>
                        {isAi ? "编辑" : "配置"}
                      </button>
                    )}
                    {isAi && resolved?.engine && (
                      <button
                        type="button"
                        className="btn ghost danger"
                        onClick={() => deleteAiTranslateService(resolved.engine!.id)}
                      >
                        删除
                      </button>
                    )}
                    {showOrder && (
                      <div className="order-btns">
                        <button
                          type="button"
                          className="btn ghost"
                          title="上移"
                          disabled={idx === 0}
                          onClick={() => setNow("translate_providers", moveItem(cfg.translate_providers, idx, -1))}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="btn ghost"
                          title="下移"
                          disabled={idx === cfg.translate_providers.length - 1}
                          onClick={() => setNow("translate_providers", moveItem(cfg.translate_providers, idx, 1))}
                        >
                          ↓
                        </button>
                      </div>
                    )}
                    <Switch
                      checked={enabled}
                      onChange={(v) =>
                        setNow(
                          "translate_providers",
                          v ? [...cfg.translate_providers, p] : cfg.translate_providers.filter((x) => x !== p),
                        )
                      }
                    />
                  </div>
                </div>
              );
            };

            return (
            <section className="s-section">
              <SectionHead
                id="sec-translate"
                title="翻译与 OCR"
                desc="管理多引擎聚合翻译、AI 自定义翻译与截图 OCR 识别"
                action={
                  <>
                    <HotkeyJump label="划词翻译" hotkey={cfg.translate_hotkey} onJump={() => navigateTo("hotkeys")} />
                    <HotkeyJump label="截图 OCR" hotkey={cfg.screenshot_ocr_hotkey} onJump={() => navigateTo("hotkeys")} />
                  </>
                }
              />

              <div className="s-card svc-card">
                <div className="svc-card-head">
                  <div className="svc-card-head-text">
                    <span className="svc-card-title">翻译服务</span>
                    <span className="svc-card-tip">已启用 {enabledProviders.length} 项 · 双击任意服务可配置密钥、模型与提示词</span>
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setModal({ kind: "ai-translate", service: null })}
                  >
                    + 添加 AI 翻译
                  </button>
                </div>

                {enabledProviders.length > 0 && (
                  <>
                    <div className="svc-group-label">已启用（并行翻译，按展示顺序）</div>
                    <div className="svc-list">
                      {enabledProviders.map((p) => renderTranslateRow(p, true))}
                    </div>
                  </>
                )}

                {disabledProviders.length > 0 && (
                  <>
                    <div className="svc-group-label">{enabledProviders.length > 0 ? "更多可用服务" : "可用服务"}</div>
                    <div className="svc-list">
                      {disabledProviders.map((p) => renderTranslateRow(p, false))}
                    </div>
                  </>
                )}
              </div>

              <h3>常规翻译设置</h3>
              <div className="s-card">
                <Row label="浮窗翻译触发方式" desc="手动模式等待你点击翻译全部，再向已启用的引擎发送文本。截图翻译中的 AI 也需手动触发。">
                  <select aria-label="浮窗翻译触发方式" value={cfg.ai_trigger} onChange={(e) => setNow("ai_trigger", e.target.value)}>
                    <option value="auto">自动</option><option value="manual">手动</option>
                  </select>
                </Row>
                <Row label="默认目标语言" desc="“自动”模式：检测到中文译成英文，其余语言译成中文">
                  <select value={cfg.translate_target} onChange={(e) => setNow("translate_target", e.target.value)}>
                    <option value="auto">自动</option>
                    <option value="zh">中文</option>
                    <option value="en">英语</option>
                    <option value="ja">日语</option>
                    <option value="ko">韩语</option>
                    <option value="fr">法语</option>
                    <option value="de">德语</option>
                    <option value="es">西语</option>
                    <option value="ru">俄语</option>
                  </select>
                </Row>
                <Row label="网络代理" desc={`当前使用：${proxySummary}（与翻译、视觉 API 与汇率共用全局代理）`}>
                  <button type="button" className="btn" onClick={() => navigateTo("general")}>
                    前往配置
                  </button>
                </Row>
              </div>

              <h3 id="sec-ocr">截图 OCR 识别</h3>
              <div className="s-card">
                <Row label="默认 OCR 引擎" desc="选择视觉 API 后，OCR 将自动调用下方已配置的视觉模型">
                  <select
                    aria-label="默认 OCR 引擎"
                    value={cfg.ocr_engine}
                    onChange={(e) => setNow("ocr_engine", e.target.value as Config["ocr_engine"])}
                  >
                    <option value="windows">Windows 离线 OCR</option>
                    <option value="vision_api">视觉 API</option>
                  </select>
                </Row>
                <Row
                  label="静默 OCR 识别"
                  desc="通过快捷键触发截图 OCR 时不弹窗口，直接复制到剪贴板并弹右下角轻提示（支持点击查看校对）"
                >
                  <Switch checked={cfg.ocr_silent} onChange={(v) => setNow("ocr_silent", v)} />
                </Row>
                <Row
                  label="Windows OCR 语言"
                  desc={ocrLanguageError || (ocrLanguages?.length === 0 ? "系统未安装可用于 OCR 的语言包" : undefined)}
                >
                  <select aria-label="Windows OCR 语言" value={cfg.ocr_lang} onChange={(e) => setNow("ocr_lang", e.target.value)}>
                    <option value="auto">跟随 Windows 用户语言</option>
                    {cfg.ocr_lang !== "auto" && !ocrLanguages?.some(({ tag }) => tag === cfg.ocr_lang) && (
                      <option value={cfg.ocr_lang}>{cfg.ocr_lang}</option>
                    )}
                    {ocrLanguages?.map(({ tag, name }) => (
                      <option key={tag} value={tag}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openUrl("ms-settings:regionlanguage").catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    系统语言设置
                  </button>
                </Row>
                <Row
                  label="视觉识别模型（OpenAI 兼容 API）"
                  desc={
                    visionReady(cfg)
                      ? `${sharedVisionProvider ? sharedVisionProvider.name || "未命名服务商" : "独立接口"} · ${cfg.vision_api_model.trim()}`
                      : "可选用「AI 服务」中的连接并指定多模态模型，或填写独立视觉 API"
                  }
                >
                  <span className={`ready-tag${visionReady(cfg) ? " ok" : ""}`}>
                    {visionReady(cfg) ? "已就绪" : "待配置"}
                  </span>
                  <button type="button" className="btn" onClick={() => setModal({ kind: "vision-ocr" })}>
                    配置模型
                  </button>
                </Row>
              </div>
            </section>
            );
          })()}

          {tab === "capture" && (
            <section className="s-section">
              <SectionHead
                id="sec-screenshot"
                title="截图与录屏"
                desc="配置区域/窗口截图的输出格式、保存路径与 GIF 区域录屏行为"
                action={
                  <>
                    <HotkeyJump label="区域截图" hotkey={cfg.screenshot_hotkey} onJump={() => navigateTo("hotkeys")} />
                    <HotkeyJump label="录制 GIF" hotkey={cfg.screenshot_gif_hotkey} onJump={() => navigateTo("hotkeys")} />
                  </>
                }
              />

              <h3>区域截图</h3>
              <div className="s-card">
                <Row label="快速保存目录" desc="留空时使用 Windows 图片目录下的 Ctrl Ctrl 文件夹">
                  <input
                    className="wide mono"
                    aria-label="快速保存目录"
                    placeholder="留空默认 图片\Ctrl Ctrl"
                    value={cfg.screenshot_save_dir}
                    onChange={(e) => setDebounced("screenshot_save_dir", e.target.value)}
                    onBlur={flushPending}
                  />
                </Row>
                <Row label="图片格式">
                  <select
                    aria-label="图片格式"
                    value={cfg.screenshot_format}
                    onChange={(e) => setNow("screenshot_format", e.target.value as Config["screenshot_format"])}
                  >
                    <option value="png">PNG</option>
                    <option value="jpg">JPEG</option>
                  </select>
                </Row>
                {cfg.screenshot_format === "jpg" && (
                  <Row label="JPEG 质量">
                    <input
                      aria-label="JPEG 质量"
                      className="num-input"
                      type="number"
                      min={1}
                      max={100}
                      value={cfg.screenshot_jpg_quality}
                      onChange={(e) => {
                        if (Number.isFinite(e.target.valueAsNumber)) {
                          setDebounced("screenshot_jpg_quality", Math.max(1, Math.min(100, e.target.valueAsNumber)));
                        }
                      }}
                      onBlur={flushPending}
                    />
                  </Row>
                )}
              </div>

              <h3 id="sec-capture-toolbar">截图工具栏</h3>
              <div className="s-card"><ToolbarSettings /></div>

              <h3>选区与外观</h3>
              <div className="s-card">
                {([
                  ["screenshot_snap_enabled", "启用边缘吸附"],
                  ["screenshot_smart_select", "智能识别窗口"],
                  ["screenshot_guides", "显示构图参考线"],
                  ["screenshot_loupe_enabled", "显示放大镜"],
                ] as const).map(([key, label]) => (
                  <Row key={key} label={label}><Switch checked={cfg[key]} onChange={(v) => setNow(key, v)} /></Row>
                ))}
                {([
                  ["screenshot_snap_distance", "吸附距离（像素）", 0, 100],
                  ["screenshot_mask_opacity", "遮罩不透明度（%）", 0, 100],
                  ["screenshot_loupe_scale", "放大镜尺寸倍率", 1, 5],
                  ["screenshot_delay_secs", "截图延迟（秒）", 0, 60],
                ] as const).map(([key, label, min, max]) => (
                  <Row key={key} label={label}><input aria-label={label} className="num-input" type="number" min={min} max={max} value={cfg[key]} onChange={(e) => { if (Number.isFinite(e.target.valueAsNumber)) setDebounced(key, Math.max(min, Math.min(max, Math.round(e.target.valueAsNumber)))); }} onBlur={flushPending} /></Row>
                ))}
                {([ ["screenshot_mask_color", "遮罩颜色"], ["screenshot_guide_color", "参考线颜色"] ] as const).map(([key, label]) => (
                  <Row key={key} label={label}><input aria-label={label} type="color" value={cfg[key]} onChange={(e) => setNow(key, e.target.value)} /></Row>
                ))}
                <Row label="参考线类型"><select value={cfg.screenshot_guide_mode} onChange={(e) => setNow("screenshot_guide_mode", e.target.value as Config["screenshot_guide_mode"])}><option value="thirds">三分线</option><option value="center">中心线</option><option value="both">两者</option></select></Row>
                <Row label="放大镜像素倍率"><select value={cfg.screenshot_loupe_zoom} onChange={(e) => setNow("screenshot_loupe_zoom", Number(e.target.value) as Config["screenshot_loupe_zoom"])}><option value={6}>6</option><option value={12}>12</option><option value={22}>22</option></select></Row>
                <Row label="确认时的默认操作" desc="选区完成后仍可编辑，再执行所选操作"><select value={cfg.screenshot_default_action === "review" ? "copy" : cfg.screenshot_default_action} onChange={(e) => setNow("screenshot_default_action", e.target.value as Config["screenshot_default_action"])}><option value="copy">复制</option><option value="save">保存</option><option value="pin">贴图</option></select></Row>
                <Row label="文件名模板" desc="支持 {timestamp}、{date}、{time}、{year}、{month}、{day}、{hour}、{minute}、{second}"><input className="wide mono" value={cfg.screenshot_filename_template} onChange={(e) => setDebounced("screenshot_filename_template", e.target.value)} onBlur={flushPending} /></Row>
              </div>

              <h3>取色、OCR 与贴图</h3>
              <div className="s-card">
                <Row label="取色格式"><select value={cfg.screenshot_color_format} onChange={(e) => setNow("screenshot_color_format", e.target.value as Config["screenshot_color_format"])}><option value="hex">HEX</option><option value="rgb">RGB</option><option value="hsl">HSL</option></select></Row>
                {([
                  ["screenshot_color_continuous", "连续取色"],
                  ["screenshot_ocr_review", "OCR 和翻译前先确认选区"],
                  ["screenshot_ocr_keep_lines", "OCR 保留换行"],
                  ["pin_default_locked", "贴图默认锁定"],
                  ["pin_default_dock", "贴图默认停靠"],
                  ["translate_compare", "截图翻译显示原文对照"],
                ] as const).map(([key, label]) => <Row key={key} label={label}><Switch checked={cfg[key]} onChange={(v) => setNow(key, v)} /></Row>)}
                {([
                  ["pin_default_opacity", "贴图默认不透明度（%）", 20, 100],
                  ["translate_font_size", "截图翻译字体大小（0 为自动）", 0, 100],
                ] as const).map(([key, label, min, max]) => <Row key={key} label={label}><input aria-label={label} className="num-input" type="number" min={min} max={max} value={cfg[key]} onChange={(e) => { if (Number.isFinite(e.target.valueAsNumber)) setDebounced(key, Math.max(min, Math.min(max, Math.round(e.target.valueAsNumber)))); }} onBlur={flushPending} /></Row>)}
                <Row label="截图翻译粒度"><select value={cfg.translate_granularity} onChange={(e) => setNow("translate_granularity", e.target.value as Config["translate_granularity"])}><option value="line">逐行</option><option value="block">文本块</option></select></Row>
              </div>

              <h3 id="sec-gif">GIF 录屏</h3>
              <div className="s-card">
                <Row label="录制时显示鼠标光标" desc="将当前鼠标指针合成进 GIF 画面，适合演示软件操作（也可在控制条实时切换）">
                  <Switch checked={cfg.gif_capture_cursor} onChange={(v) => setNow("gif_capture_cursor", v)} />
                </Row>
                <Row label="开始录制前倒计时" desc="点击开始录制后倒数，方便切换目标窗口">
                  <Switch checked={cfg.gif_countdown} onChange={(v) => setNow("gif_countdown", v)} />
                </Row>
                {([
                  ["gif_default_fps", "默认帧率（FPS）", 5, 20],
                  ["gif_countdown_secs", "倒计时（秒）", 0, 60],
                  ["gif_output_width", "输出宽度（0 为原始宽度）", 0, 7680],
                  ["gif_loop_count", "循环次数（0 为无限）", 0, 65535],
                  ["scroll_interval_ms", "自动滚动间隔（毫秒）", 20, 5000],
                ] as const).map(([key, label, min, max]) => <Row key={key} label={label}><input aria-label={label} className="num-input" type="number" min={min} max={max} value={cfg[key]} onChange={(e) => { if (Number.isFinite(e.target.valueAsNumber)) setDebounced(key, Math.max(min, Math.min(max, Math.round(e.target.valueAsNumber)))); }} onBlur={flushPending} /></Row>)}
              </div>

              <h3>长截图与录屏操作说明</h3>
              <div className="s-card">
                <div className="s-row sc-direct-row">
                  <div className="s-row-info">
                    <div className="s-row-label">长截图（滚动拼接）</div>
                    <div className="s-row-desc">
                      在主搜索框输入「长截图」、右键托盘菜单或在截图工具栏点击长截图图标 → 框选滚动区域 → 在绿框内手动向下滚轮或点「自动滚动」（移动鼠标或点击任意处即可随时暂停） → 滚完点控制条「完成并预览」裁剪保存，或按 Esc / 点「取消」随时结束
                    </div>
                  </div>
                </div>
                <div className="s-row sc-direct-row">
                  <div className="s-row-info">
                    <div className="s-row-label">GIF 区域录屏</div>
                    <div className="s-row-desc">
                      按录制热键{cfg.screenshot_gif_hotkey ? `（${cfg.screenshot_gif_hotkey}）` : ""}或搜索「录屏 / GIF」→ 框选区域并按 Enter 进入控制条 → 点「开始录制」开录 → 录完点红色「结束录制」{cfg.screenshot_gif_hotkey ? `或再按 ${cfg.screenshot_gif_hotkey}` : ""} 即可进入首尾裁剪与压缩导出
                    </div>
                  </div>
                </div>
              </div>
            </section>
          )}

          {tab === "about" && (() => {
            const upd = updateState?.update ?? null;
            const phase = updateState?.phase ?? "idle";
            const isPortable = updateState?.install_kind === "portable";
            const isSkipped = Boolean(upd && cfg.skipped_update_version && cfg.skipped_update_version === upd.version);
            const canAutoInstall = Boolean(upd?.asset_url && upd?.checksums_url);
            const pct =
              updateState?.total && updateState.total > 0
                ? Math.min(100, Math.round((updateState.downloaded / updateState.total) * 100))
                : null;
            const runCheck = () => {
              api.updaterCheck()
                .then((s) => {
                  setUpdateState(s);
                  if (s.phase === "up_to_date") showNotice("ok", "当前已是最新版本", 2200);
                  else if (s.phase === "available" && s.update) {
                    showNotice("ok", `发现新版本 v${s.update.version}`, 2800);
                  }
                })
                .catch((e) => showNotice("err", errText(e), 5000));
            };
            const runInstall = () => {
              api.updaterDownloadAndInstall().catch((e) => showNotice("err", errText(e), 5500));
            };
            const toggleSkip = () => {
              if (!upd) return;
              const nextVer = isSkipped ? "" : upd.version;
              api.updaterSkipVersion(nextVer)
                .then((latest) => {
                  cfgRef.current = latest;
                  setCfg(latest);
                  showNotice("ok", nextVer ? `已忽略 v${upd.version} 提醒` : "已恢复该版本提醒", 2200);
                })
                .catch((e) => showNotice("err", errText(e), 4500));
            };

            return (
            <section className="s-section">
              <SectionHead id="sec-about" title="关于" desc="版本信息、更新升级与本地运行说明" />
              <div className="s-card about-card">
                <div className="about-brand">
                  <img className="about-logo" src={appIcon} alt="Ctrl Ctrl" draggable={false} />
                  <div>
                    <div className="about-title-row">
                      <span className="about-name">Ctrl Ctrl</span>
                      <span className="about-ver">v{version}</span>
                      {updateState && (
                        <span className="about-kind">{isPortable ? "便携版" : "安装版"}</span>
                      )}
                    </div>
                    <div className="about-desc">Windows 轻量级全能效率启动器 · 本地优先存储，双击 Ctrl 即开即用</div>
                  </div>
                </div>
                <div className="about-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openUrl(REPO_URL).catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    GitHub 仓库
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openDataDir().catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    打开数据目录
                  </button>
                </div>
              </div>

              <h3 id="sec-updates">版本更新</h3>
              <div className="s-card">
                <Row
                  label={
                    phase === "available" && upd
                      ? `发现新版本 v${upd.version}`
                      : phase === "downloading"
                        ? `正在下载 v${upd?.version ?? ""}`
                        : phase === "verifying"
                          ? "正在校验安装包"
                          : phase === "installing"
                            ? "正在应用更新"
                            : "检查更新"
                  }
                  desc={
                    phase === "checking"
                      ? "正在连接 GitHub Releases 检查最新版本…"
                      : phase === "up_to_date"
                        ? `当前 v${version} 已是最新版本${updateState?.last_checked_ms ? ` · 上次检查 ${formatDate(updateState.last_checked_ms)}` : ""}`
                        : phase === "available" && upd
                          ? (
                            <span>
                              {isPortable
                                ? "便携版将下载压缩包、校验 SHA-256 后原地替换并自动重启"
                                : "安装版将下载安装程序、校验 SHA-256 后自动覆盖升级并重启"}
                              {upd.asset_size ? ` · ${formatBytes(upd.asset_size)}` : ""}
                              {isSkipped && <span className="ready-tag warn" style={{ marginLeft: 8 }}>已忽略提醒</span>}
                            </span>
                          )
                          : phase === "downloading"
                            ? `${formatBytes(updateState?.downloaded ?? 0)}${updateState?.total ? ` / ${formatBytes(updateState.total)}` : ""}${pct != null ? ` (${pct}%)` : ""}`
                            : phase === "verifying"
                              ? "正在核对 SHA256SUMS.txt 校验值，确保安装包完整可信…"
                              : phase === "installing"
                                ? isPortable
                                  ? "已替换新版程序，正在重启 Ctrl Ctrl…"
                                  : "正在覆盖安装新版本，完成后将自动重启…"
                                : phase === "error"
                                  ? <span className="about-tip err">{updateState?.error || "检查或更新失败"}</span>
                                  : `从 GitHub Releases 检查新版本并校验 SHA-256，复用当前代理设置${updateState?.last_checked_ms ? ` · 上次检查 ${formatDate(updateState.last_checked_ms)}` : ""}`
                  }
                >
                  {phase === "checking" && (
                    <button type="button" className="btn" disabled>检查中…</button>
                  )}
                  {(phase === "idle" || phase === "up_to_date" || phase === "error") && (
                    <>
                      <button type="button" className="btn primary" onClick={runCheck}>
                        {phase === "error" ? "重试检查" : "检查更新"}
                      </button>
                      {phase === "error" && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => api.openUrl(upd?.release_url || RELEASES_URL).catch(() => {})}
                        >
                          手动下载
                        </button>
                      )}
                    </>
                  )}
                  {phase === "available" && upd && (
                    <>
                      {canAutoInstall ? (
                        <button type="button" className="btn primary" onClick={runInstall}>
                          立即升级
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => api.openUrl(upd.release_url || RELEASES_URL).catch((e) => showNotice("err", errText(e), 4500))}
                        >
                          前往下载
                        </button>
                      )}
                      <button type="button" className="btn" onClick={toggleSkip}>
                        {isSkipped ? "恢复提醒" : "忽略此版本"}
                      </button>
                      <button type="button" className="btn" onClick={runCheck}>
                        重新检查
                      </button>
                    </>
                  )}
                  {phase === "downloading" && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => api.updaterCancelDownload().then(setUpdateState).catch(() => {})}
                    >
                      取消下载
                    </button>
                  )}
                  {(phase === "verifying" || phase === "installing") && (
                    <button type="button" className="btn" disabled>处理中…</button>
                  )}
                </Row>

                {(phase === "downloading" || phase === "verifying" || phase === "installing") && (
                  <div className="update-progress-wrap">
                    <div className="update-progress-track">
                      <div
                        className={`update-progress-fill${pct == null || phase !== "downloading" ? " indeterminate" : ""}`}
                        style={phase === "downloading" && pct != null ? { width: `${pct}%` } : undefined}
                      />
                    </div>
                  </div>
                )}

                {upd && (
                  <div className="update-notes-box">
                    <div className="update-notes-head">
                      <span className="update-notes-title">
                        v{upd.version} 更新内容
                        {upd.published_at ? ` · ${upd.published_at.slice(0, 10)}` : ""}
                      </span>
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => api.openUrl(upd.release_url || RELEASES_URL).catch((e) => showNotice("err", errText(e), 4500))}
                      >
                        在 GitHub 查看
                      </button>
                    </div>
                    <pre className="update-notes-body">{upd.notes || "暂无更新说明，可前往 GitHub Release 页面查看详情。"}</pre>
                  </div>
                )}

                <Row
                  label="启动时自动检查更新"
                  desc="启动后在后台静默检查 GitHub Releases，发现新版本时置顶显示在启动器首行；关闭后仅手动点击时联网"
                >
                  <Switch
                    checked={cfg.auto_check_updates ?? true}
                    onChange={(v) => setNow("auto_check_updates", v)}
                  />
                </Row>
              </div>

              <div className="s-card">
                <Row label="项目与版本发布" desc="采用 MITNC-1.1 协议 · 查看最新版本或提交 Bug / 功能建议">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openUrl(RELEASES_URL).catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    Releases
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.openUrl(ISSUES_URL).catch((e) => showNotice("err", errText(e), 4500))}
                  >
                    反馈问题
                  </button>
                </Row>
                <Row label="本地优先存储" desc="配置、剪贴板历史、文本片段与索引缓存均仅保存在本机数据目录，不上传云端">
                  <span className="ready-tag ok">仅本地</span>
                </Row>
                <Row label="快捷键与指令速查" desc="所有全局热键、工具模式前缀与内置操作均已归类至「快捷键与指令」页">
                  <button type="button" className="btn" onClick={() => navigateTo("hotkeys")}>
                    查看快捷键
                  </button>
                </Row>
              </div>
            </section>
            );
          })()}
        </main>
      </div>

      {modal?.kind === "ai-provider" && (
        <AiProviderModal
          initial={modal.provider}
          preset={modal.preset}
          onClose={() => setModal(null)}
          onSave={saveAiProvider}
          onDelete={modal.provider ? deleteAiProvider : undefined}
          onCacheModels={(providerId, models) => setAiModelLists((s) => ({ ...s, [providerId]: models }))}
        />
      )}

      {modal?.kind === "ai-translate" && (
        <AiTranslateModal
          key={modal.service?.id ?? "new"}
          initial={modal.service}
          providers={aiProviders}
          modelLists={aiModelLists}
          defaultName={uniqueName(aiProviders[0]?.name || "AI 翻译", aiTranslateServices.map((s) => s.name))}
          onFetchModels={fetchProviderModels}
          onClose={() => setModal(null)}
          onSave={saveAiTranslateService}
          onDuplicate={modal.service ? duplicateAiTranslateService : undefined}
          onDelete={modal.service ? deleteAiTranslateService : undefined}
          onManageProviders={() => {
            setModal(null);
            navigateTo("ai");
          }}
        />
      )}

      {modal?.kind === "trad-translate" && (
        <TraditionalTranslateModal
          provider={modal.provider}
          cfg={cfg}
          onClose={() => setModal(null)}
          onSave={(patch) => {
            const next: Config = { ...(cfgRef.current ?? cfg), ...patch };
            cfgRef.current = next;
            setCfg(next);
            setModal(null);
            void persistConfig(patch);
          }}
        />
      )}

      {modal?.kind === "vision-ocr" && (
        <VisionOcrModal
          cfg={cfg}
          providers={aiProviders}
          modelLists={aiModelLists}
          onFetchModels={fetchProviderModels}
          onClose={() => setModal(null)}
          onSave={(patch) => {
            const next: Config = { ...(cfgRef.current ?? cfg), ...patch };
            cfgRef.current = next;
            setCfg(next);
            setModal(null);
            void persistConfig(patch);
          }}
          onManageProviders={() => {
            setModal(null);
            navigateTo("ai");
          }}
        />
      )}
    </div>
  );
}
