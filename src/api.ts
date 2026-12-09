import { invoke } from "@tauri-apps/api/core";
import type { ThemeId } from "./themes";

export type ClipKind = "text" | "image" | "files";

export interface AppItem {
  id: string;
  name: string;
  path: string | null;
  icon: string | null;
}

export interface FileHit {
  path: string;
  name: string;
  is_dir: boolean;
  icon: string | null;
}

export interface FilePreview {
  path: string;
  name: string;
  is_dir: boolean;
  size: number | null;
  modified_ms: number | null;
  ext: string;
  kind: "dir" | "image" | "text" | "binary";
  text: string | null;
  image: string | null;
  children: string[];
  child_count: number;
}

export interface Clip {
  id: number;
  kind: ClipKind;
  content: string;
  source: string | null;
  created_at: number;
  pinned: boolean;
  width: number | null;
  height: number | null;
}

export interface ClipStats {
  total: number;
  pinned: number;
  image_count: number;
  disk_bytes: number;
}

export interface EverythingStatus {
  running: boolean;
  installed: boolean;
  exe_path: string | null;
}

export interface Snippet {
  id: number;
  name: string;
  keyword: string;
  content: string;
  created_at: number;
  updated_at: number;
}

export interface OpenWindow {
  hwnd: number;
  title: string;
  process: string;
  exe: string | null;
  icon: string | null;
}

export interface ProcItem {
  pid: number;
  name: string;
  mem_mb: number;
}

export interface FontInfo {
  name: string;
  mono: boolean;
}

export interface BookmarkItem {
  title: string;
  url: string;
  folder: string;
  browser: string;
}

export interface ShellInfo {
  id: string;
  name: string;
  bin: string;
  available: boolean;
}

export interface ShellOutput {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  shell: string;
  cwd: string;
  truncated?: boolean;
}

export interface NetAdapterInfo {
  name: string;
  desc: string;
  ipv4: string;
  prefix: number;
  ipv6: string | null;
  gateway: string | null;
  dns: string[];
  mac: string | null;
  is_virtual: boolean;
  is_primary: boolean;
}

export interface LocalNetInfo {
  hostname: string;
  primary_ipv4: string | null;
  primary_gateway: string | null;
  adapters: NetAdapterInfo[];
}

export interface IpGeo {
  ip: string;
  location: string;
  isp: string;
}

export interface IpLookupResult {
  host: string;
  ip: string;
  resolved: string[];
  location: string;
  isp: string;
  asn: string;
}

export interface TranslateResult {
  provider: string;
  text: string;
  detected: string | null;
  phonetic: string | null;
  dict: string[];
}

export interface WebSearch {
  keyword: string;
  name: string;
  url: string;
}

export interface Config {
  hotkey: string;
  clipboard_hotkey: string;
  translate_hotkey: string;
  screenshot_hotkey: string;
  screenshot_ocr_hotkey: string;
  screenshot_translate_hotkey: string;
  screenshot_gif_hotkey: string;
  color_picker_hotkey: string;
  pin_hotkey: string;
  screenshot_save_dir: string;
  screenshot_format: "png" | "jpg";
  screenshot_jpg_quality: number;
  ocr_engine: "windows" | "vision_api";
  ocr_lang: string;
  ocr_silent: boolean;
  gif_capture_cursor: boolean;
  gif_countdown: boolean;
  vision_api_base: string;
  vision_api_key: string;
  vision_api_model: string;
  launch_at_startup: boolean;
  theme: ThemeId;
  ui_font: string;
  clipboard_enabled: boolean;
  clipboard_max: number;
  clipboard_retention_days: number;
  use_everything: boolean;
  file_dirs: string[];
  bookmarks_enabled: boolean;
  snippet_expand_enabled: boolean;
  pinned_ids: string[];
  default_shell: string;
  shell_cwd: string;
  web_searches: WebSearch[];
  translate_providers: string[];
  translate_target: string;
  google_base: string;
  deepl_key: string;
  baidu_appid: string;
  baidu_key: string;
  youdao_key: string;
  youdao_secret: string;
  proxy: string;
}

export type CaptureIntent = "capture" | "ocr" | "translate" | "scroll" | "gif" | "color";
export type PinMode = "pin" | "ocr" | "translate";

export interface FxRatesSnapshot {
  rates: Record<string, number>;
  source: "live" | "cache" | "stale" | "fallback";
  updated_at: number;
  provider_updated_at: number | null;
}

export const api = {
  startScreenshot: (intent: CaptureIntent) => invoke<void>("start_screenshot", { intent }),
  pinFromClipboard: () => invoke<string>("pin_from_clipboard"),
  pinFromClip: (clipId: number, mode: PinMode) => invoke<string>("pin_from_clip", { clipId, mode }),
  ocrLanguages: () => invoke<{ tag: string; name: string }[]>("ocr_languages"),
  testVision: (base: string, key: string, model: string) => invoke<void>("vision_test", { base, key, model }),
  getConfig: () => invoke<Config>("get_config"),
  saveConfig: (config: Config) => invoke<string[]>("save_config", { config }),
  searchApps: (query: string) => invoke<AppItem[]>("search_apps", { query }),
  searchFiles: (query: string, limit: number) => invoke<FileHit[]>("search_files", { query, limit }),
  previewFile: (path: string) => invoke<FilePreview>("preview_file", { path }),
  everythingStatus: () => invoke<EverythingStatus>("everything_status"),
  launchEverything: () => invoke<boolean>("launch_everything"),
  setWindowTheme: (dark: boolean, skin?: string) => invoke<void>("set_window_theme", { dark, skin: skin ?? null }),
  setWindowMode: (mode: string) => invoke<void>("set_window_mode", { mode }),
  setMainHeight: (height: number) => invoke<void>("set_main_height", { height }),
  launchApp: (id: string) => invoke<void>("launch_app", { id }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  runAsAdmin: (path: string) => invoke<void>("run_as_admin", { path }),
  openWithDialog: (path: string) => invoke<void>("open_with_dialog", { path }),
  copyFileEntity: (path: string) => invoke<void>("copy_file_entity", { path }),
  trashFile: (path: string) => invoke<void>("trash_file", { path }),
  closeWindowHandle: (hwnd: number) => invoke<void>("close_window_handle", { hwnd }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  hide: () => invoke<void>("hide_window"),
  setPinned: (pinned: boolean) => invoke<void>("set_pinned", { pinned }),
  openLauncher: (mode?: string, text?: string | null) =>
    invoke<void>("open_launcher", { mode: mode ?? "search", text: text ?? null }),
  openClipboard: (query?: string | null) => invoke<void>("open_clipboard", { query: query ?? null }),
  openTranslate: (text?: string | null, expand?: boolean | null) =>
    invoke<void>("open_translate", { text: text ?? null, expand: expand ?? null }),
  resizePopup: (width: number, height: number) => invoke<void>("resize_popup", { width, height }),
  openSettings: (tab?: string) => invoke<void>("open_settings", { tab: tab ?? null }),
  takeSettingsTab: () => invoke<string | null>("take_settings_tab"),
  openDataDir: () => invoke<void>("open_data_dir"),
  reindex: () => invoke<void>("reindex"),
  quit: () => invoke<void>("quit"),
  clipList: (query: string, limit = 300) => invoke<Clip[]>("clip_list", { query, limit }),
  clipImage: (id: number) => invoke<string>("clip_image", { id }),
  clipThumb: (id: number) => invoke<string>("clip_thumb", { id }),
  clipPaste: (id: number) => invoke<void>("clip_paste", { id }),
  clipCopy: (id: number) => invoke<void>("clip_copy", { id }),
  clipDelete: (id: number) => invoke<void>("clip_delete", { id }),
  clipPin: (id: number, pinned: boolean) => invoke<void>("clip_pin", { id, pinned }),
  clipClear: () => invoke<void>("clip_clear"),
  clipCleanup: () => invoke<number>("clip_cleanup"),
  clipStats: () => invoke<ClipStats>("clip_stats"),
  copyText: (text: string) => invoke<void>("copy_text", { text }),
  pasteText: (text: string) => invoke<void>("paste_text", { text }),
  translate: (text: string, provider: string, to: string) =>
    invoke<TranslateResult>("translate", { text, provider, to }),
  snippetList: (query: string) => invoke<Snippet[]>("snippet_list", { query }),
  snippetSave: (id: number | null, name: string, keyword: string, content: string) =>
    invoke<Snippet>("snippet_save", { id, name, keyword, content }),
  snippetDelete: (id: number) => invoke<void>("snippet_delete", { id }),
  snippetExpand: (template: string) => invoke<string>("snippet_expand", { template }),
  snippetPaste: (id: number) => invoke<void>("snippet_paste", { id }),
  listWindows: (query: string) => invoke<OpenWindow[]>("list_windows", { query }),
  focusWindow: (hwnd: number) => invoke<void>("focus_window", { hwnd }),
  listProcesses: (query: string) => invoke<ProcItem[]>("list_processes", { query }),
  killProcess: (pid: number) => invoke<void>("kill_process", { pid }),
  runSystemAction: (action: string) => invoke<string>("run_system_action", { action }),
  listSystemFonts: () => invoke<FontInfo[]>("list_system_fonts"),
  searchBookmarks: (query: string, limit = 12) => invoke<BookmarkItem[]>("search_bookmarks", { query, limit }),
  bookmarkCount: () => invoke<number>("bookmark_count"),
  openBookmark: (url: string) => invoke<void>("open_bookmark", { url }),
  listShells: () => invoke<ShellInfo[]>("list_shells"),
  runShell: (command: string, shell: string, cwd?: string) =>
    invoke<ShellOutput>("run_shell", { command, shell, cwd: cwd ?? null }),
  cancelShell: () => invoke<boolean>("cancel_shell"),
  openShellTerminal: (command: string, shell: string, cwd?: string) =>
    invoke<void>("open_shell_terminal", { command, shell, cwd: cwd ?? null }),
  getFxRates: (force = false) => invoke<FxRatesSnapshot>("get_fx_rates", { force }),
  computeHashes: (text: string) => invoke<Record<string, string>>("compute_hashes", { text }),
  netLocal: () => invoke<LocalNetInfo>("net_local"),
  netDirect: () => invoke<IpGeo | null>("net_direct"),
  netExit: () => invoke<IpGeo | null>("net_exit"),
  netLookup: (target: string) => invoke<IpLookupResult>("net_lookup", { target }),
};

export interface ProviderMeta {
  name: string;
  short: string;
  color: string;
}

export const PROVIDER_META: Record<string, ProviderMeta> = {
  google: { name: "Google 翻译", short: "G", color: "#4285f4" },
  baidu: { name: "百度翻译", short: "百", color: "#2932e1" },
  youdao: { name: "有道翻译", short: "有", color: "#e11d48" },
  deepl: { name: "DeepL", short: "DL", color: "#0f2b46" },
};

export function providerReady(p: string, c: Config): boolean {
  switch (p) {
    case "google":
      return true;
    case "deepl":
      return !!c.deepl_key.trim();
    case "baidu":
      return !!(c.baidu_appid.trim() && c.baidu_key.trim());
    case "youdao":
      return !!(c.youdao_key.trim() && c.youdao_secret.trim());
    default:
      return false;
  }
}

export function timeAgo(ms: number): string {
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`;
  return new Date(ms).toLocaleDateString();
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDate(ms: number | null | undefined): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const COLOR_RE =
  /^(#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(\s*,\s*(0|1|0?\.\d+))?\s*\))$/i;

export function detectColor(text: string): string | null {
  const s = text.trim();
  if (s.length > 42) return null;
  return COLOR_RE.test(s) ? s : null;
}

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
