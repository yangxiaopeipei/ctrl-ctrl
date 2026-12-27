import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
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
  text_chars: number | null;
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

export interface AiProvider {
  id: string;
  name: string;
  base_url: string;
  api_key: string;
  model: string;
}

export interface AiTranslateService {
  id: string;
  name: string;
  provider_id: string;
  model: string;
  mode: string;
  system_prompt: string;
  custom_prompt: string;
}

export const AI_ENGINE_PREFIX = "ai:";
export const BUILTIN_TRANSLATE_PROVIDERS = [
  "google",
  "bing",
  "volcengine",
  "baidu",
  "youdao",
  "deepl",
  "deeplx",
] as const;

export const AI_MODES: Record<string, string> = {
  smart: "智能翻译", literal: "精准直译", technical: "专业技术",
  business: "商务办公", polish: "润色改写", custom: "自定义",
};

export const magpieBaseUrl = () => invoke<string>("magpie_base_url");
export const aiModels = (provider: AiProvider) => invoke<string[]>("ai_models", { provider });
export const aiTest = (provider: AiProvider) => invoke<string>("ai_test", { provider });

export function isAiTranslateId(id: string): boolean {
  return id === "ai" || id.startsWith(AI_ENGINE_PREFIX);
}

export function aiEngineIdFromProviderKey(key: string): string | null {
  if (key.startsWith(AI_ENGINE_PREFIX)) return key.slice(AI_ENGINE_PREFIX.length);
  if (key === "ai") return "";
  return null;
}

export function aiProviderKey(engineId: string): string {
  return `${AI_ENGINE_PREFIX}${engineId}`;
}

export interface ResolvedAiEngine {
  engine: AiTranslateService | null;
  provider: AiProvider | null;
  displayName: string;
  effectiveModel: string;
  effectiveMode: string;
  systemPrompt: string;
  customPrompt: string;
  ready: boolean;
  iconHint: string;
}

export function resolveAiEngine(key: string, config: Config | null | undefined): ResolvedAiEngine {
  const services = config?.ai_translate_services ?? [];
  const providers = config?.ai_providers ?? [];
  const serviceId = aiEngineIdFromProviderKey(key);
  let service: AiTranslateService | null = null;
  if (serviceId) {
    service = services.find((s) => s.id === serviceId) ?? null;
  } else if (key === "ai") {
    service =
      (config?.ai_translate_provider
        ? services.find((s) => s.provider_id === config.ai_translate_provider)
        : undefined) ??
      services[0] ??
      null;
  }

  const providerId = service ? service.provider_id : (key === "ai" ? config?.ai_translate_provider ?? "" : "");
  const provider = providerId ? providers.find((p) => p.id === providerId) ?? null : null;
  const effectiveModel = service?.model?.trim() || provider?.model?.trim() || "";
  const effectiveMode = service?.mode?.trim() || config?.ai_mode || "smart";
  const systemPrompt = service?.system_prompt ?? "";
  const customPrompt = service ? (service.custom_prompt ?? "") : (config?.ai_custom_prompt ?? "");
  const displayName = service?.name?.trim() || effectiveModel || provider?.name?.trim() || "AI 翻译";
  const ready = Boolean((service || key === "ai") && provider && provider.base_url.trim() && effectiveModel);
  const iconHint = [service?.name, provider?.name, provider?.base_url, effectiveModel].filter(Boolean).join(" ");

  return {
    engine: service,
    provider,
    displayName,
    effectiveModel,
    effectiveMode,
    systemPrompt,
    customPrompt,
    ready,
    iconHint,
  };
}

export function startAiTranslation(
  text: string,
  target: string,
  mode: string,
  onDelta: (delta: string) => void,
  engineId?: string | null,
) {
  const requestId = crypto.randomUUID();
  let cancelled = false;
  let running = false;
  const result = (async () => {
    const unlisten = await getCurrentWebviewWindow().listen<{ id: string; delta: string }>(
      "ai-translation", ({ payload }) => {
        if (!cancelled && payload.id === requestId) onDelta(payload.delta);
      },
    );
    try {
      if (cancelled) throw new Error("翻译已取消");
      running = true;
      return await invoke<string>("ai_translate", {
        requestId,
        text,
        target,
        mode,
        engineId: engineId?.trim() || null,
      });
    } finally {
      running = false;
      unlisten();
    }
  })();
  return { result, cancel() {
    if (!cancelled && running) void invoke("ai_cancel", { requestId }).catch(() => {});
    cancelled = true;
  } };
}

export interface HotkeyStatus {
  key: string;
  value: string;
  state: "registered" | "disabled" | "error";
  error: string | null;
}

export interface Config {
  hotkey: string;
  clipboard_hotkey: string;
  translate_hotkey: string;
  screenshot_hotkey: string;
  screenshot_ocr_hotkey: string;
  screenshot_translate_hotkey: string;
  screenshot_gif_hotkey: string;
  screenshot_scroll_hotkey: string;
  color_picker_hotkey: string;
  pin_hotkey: string;
  screenshot_save_dir: string;
  screenshot_format: "png" | "jpg";
  screenshot_jpg_quality: number;
  screenshot_snap_enabled: boolean;
  screenshot_snap_distance: number;
  screenshot_smart_select: boolean;
  screenshot_mask_color: string;
  screenshot_mask_opacity: number;
  screenshot_guides: boolean;
  screenshot_guide_color: string;
  screenshot_guide_mode: "thirds" | "center" | "both";
  screenshot_loupe_enabled: boolean;
  screenshot_loupe_scale: number;
  screenshot_loupe_zoom: 6 | 12 | 22;
  screenshot_default_action: "copy" | "save" | "pin" | "review";
  screenshot_delay_secs: number;
  screenshot_filename_template: string;
  screenshot_color_format: "hex" | "rgb" | "hsl";
  screenshot_color_continuous: boolean;
  screenshot_ocr_review: boolean;
  screenshot_ocr_keep_lines: boolean;
  pin_default_opacity: number;
  pin_default_locked: boolean;
  pin_default_dock: boolean;
  translate_granularity: "line" | "block";
  translate_compare: boolean;
  translate_font_size: number;
  gif_default_fps: number;
  gif_countdown_secs: number;
  gif_output_width: number;
  gif_loop_count: number;
  scroll_interval_ms: number;
  ocr_engine: "windows" | "vision_api";
  ocr_lang: string;
  ocr_silent: boolean;
  gif_capture_cursor: boolean;
  gif_countdown: boolean;
  vision_api_base: string;
  vision_api_key: string;
  vision_api_model: string;
  launch_at_startup: boolean;
  auto_check_updates: boolean;
  skipped_update_version: string;
  show_home_dropdown: boolean;
  ip_auto_public: boolean;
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
  app_aliases: Record<string, string[]>;
  default_shell: string;
  shell_cwd: string;
  web_searches: WebSearch[];
  ai_providers: AiProvider[];
  ai_translate_services?: AiTranslateService[];
  ai_translate_provider: string;
  ai_mode: string;
  ai_trigger: string;
  ai_custom_prompt: string;
  ocr_ai_provider: string;
  translate_providers: string[];
  translate_target: string;
  google_base: string;
  deepl_key: string;
  deeplx_url: string;
  deeplx_token: string;
  baidu_appid: string;
  baidu_key: string;
  youdao_key: string;
  youdao_secret: string;
  volcengine_access_key: string;
  volcengine_secret_key: string;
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

export interface UpdateInfo {
  version: string;
  tag: string;
  release_url: string;
  published_at: string | null;
  notes: string;
  asset_name: string | null;
  asset_url: string | null;
  asset_size: number | null;
  checksums_url: string | null;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "installing"
  | "error";

export interface UpdateState {
  current_version: string;
  install_kind: "nsis" | "portable";
  phase: UpdatePhase;
  update: UpdateInfo | null;
  downloaded: number;
  total: number | null;
  last_checked_ms: number | null;
  error: string | null;
}

export const api = {
  startScreenshot: (intent: CaptureIntent) => invoke<void>("start_screenshot", { intent }),
  pinFromClipboard: () => invoke<string>("pin_from_clipboard"),
  pinFromClip: (clipId: number, mode: PinMode) => invoke<string>("pin_from_clip", { clipId, mode }),
  ocrLanguages: () => invoke<{ tag: string; name: string }[]>("ocr_languages"),
  testVision: (base: string, key: string, model: string) => invoke<void>("vision_test", { base, key, model }),
  getConfig: () => invoke<Config>("get_config"),
  getHotkeyStatus: () => invoke<HotkeyStatus[]>("get_hotkey_status"),
  getHotkeyDefaults: () => invoke<Config>("get_hotkey_defaults"),
  updateConfig: (patch: Partial<Config>) => invoke<Config>("update_config", { patch }),
  searchApps: (query: string) => invoke<AppItem[]>("search_apps", { query }),
  searchFiles: (query: string, limit: number) => invoke<FileHit[]>("search_files", { query, limit }),
  previewFile: (path: string) => invoke<FilePreview>("preview_file", { path }),
  everythingStatus: () => invoke<EverythingStatus>("everything_status"),
  launchEverything: () => invoke<boolean>("launch_everything"),
  setWindowTheme: (dark: boolean, skin?: string) => invoke<void>("set_window_theme", { dark, skin: skin ?? null }),
  setWindowMode: (mode: string) => invoke<void>("set_window_mode", { mode }),
  setMainHeight: (height: number) => invoke<void>("set_main_height", { height }),
  launchApp: (id: string, query = "") => invoke<void>("launch_app", { id, query }),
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
  reportSettingsFocus: (editable: boolean) => invoke<void>("report_settings_focus", { editable }),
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
  clipText: (id: number) => invoke<string>("clip_text", { id }),
  clipList: (query: string, limit: number | null = null) => invoke<Clip[]>("clip_list", { query, limit }),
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
  translate: async (text: string, provider: string, to: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    const cancel = () => { void invoke("cancel_translation", { provider, requestId }).catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await invoke<TranslateResult>("translate", { text, provider, to, requestId });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  },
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
  updaterGetState: () => invoke<UpdateState>("updater_get_state"),
  updaterCheck: () => invoke<UpdateState>("updater_check"),
  updaterDownloadAndInstall: () => invoke<void>("updater_download_and_install"),
  updaterCancelDownload: () => invoke<UpdateState>("updater_cancel_download"),
  updaterSkipVersion: (version: string) => invoke<Config>("updater_skip_version", { version }),
};

export interface ProviderMeta {
  name: string;
  short: string;
  color: string;
}

export const PROVIDER_META: Record<string, ProviderMeta> = {
  google: { name: "Google 翻译", short: "G", color: "#4285f4" },
  bing: { name: "微软翻译", short: "微", color: "#008373" },
  volcengine: { name: "火山翻译", short: "火", color: "#006eff" },
  baidu: { name: "百度翻译", short: "百", color: "#2932e1" },
  youdao: { name: "有道翻译", short: "有", color: "#e11d48" },
  deepl: { name: "DeepL", short: "DL", color: "#0f2b46" },
  deeplx: { name: "DeepLX", short: "DX", color: "#0284c7" },
  ai: { name: "AI 翻译", short: "AI", color: "#10a37f" },
};

export function deeplxReady(raw: string | undefined): boolean {
  const value = raw?.trim() ?? "";
  if (!value) return false;
  try {
    const url = new URL(value);
    const local = /^(localhost|127(?:\.\d+){3}|\[::1\])$/i.test(url.hostname);
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
      !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function visionReady(c: Config): boolean {
  const shared = (c.ai_providers ?? []).find((p) => p.id === c.ocr_ai_provider);
  if (c.ocr_ai_provider && !shared) return false;
  const base = shared?.base_url ?? c.vision_api_base;
  try {
    const url = new URL(base.trim());
    const local = /^(localhost|127(?:\.\d+){3}|\[::1\])$/i.test(url.hostname);
    return !!c.vision_api_model.trim() && (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export interface ProviderDisplayMeta extends ProviderMeta {
  subtitle?: string;
  iconHint?: string;
}

export function allTranslateProviderKeys(config: Config | null | undefined): string[] {
  const aiKeys = (config?.ai_translate_services ?? []).map((s) => aiProviderKey(s.id));
  const knownKeys: string[] = [
    ...BUILTIN_TRANSLATE_PROVIDERS,
    ...(aiKeys.length > 0 ? aiKeys : ["ai"]),
  ];
  const knownSet = new Set(knownKeys);
  const configured = config?.translate_providers ?? ["google", "bing", "baidu", "youdao", "deepl"];
  const ordered: string[] = [];
  for (const key of configured) {
    if (knownSet.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  for (const key of knownKeys) {
    if (!ordered.includes(key)) ordered.push(key);
  }
  return ordered;
}

export function providerDisplayMeta(p: string, config: Config | null | undefined): ProviderDisplayMeta {
  if (isAiTranslateId(p)) {
    const resolved = resolveAiEngine(p, config);
    const short = resolved.displayName.slice(0, 2).toUpperCase() || "AI";
    const subtitle = [
      resolved.provider?.name && resolved.provider.name !== resolved.displayName ? resolved.provider.name : "",
      resolved.effectiveModel,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      name: resolved.displayName,
      short,
      color: "#10a37f",
      subtitle: subtitle || undefined,
      iconHint: resolved.iconHint,
    };
  }
  return PROVIDER_META[p] ?? { name: p, short: p.slice(0, 1).toUpperCase(), color: "#6366f1" };
}

export function providerReady(p: string, c: Config): boolean {
  if (isAiTranslateId(p)) {
    return resolveAiEngine(p, c).ready;
  }
  switch (p) {
    case "google":
    case "bing":
      return true;
    case "volcengine":
      return !!(c.volcengine_access_key?.trim() && c.volcengine_secret_key?.trim());
    case "deepl":
      return !!c.deepl_key?.trim();
    case "deeplx":
      return deeplxReady(c.deeplx_url);
    case "baidu":
      return !!(c.baidu_appid?.trim() && c.baidu_key?.trim());
    case "youdao":
      return !!(c.youdao_key?.trim() && c.youdao_secret?.trim());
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
