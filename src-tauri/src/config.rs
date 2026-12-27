use crate::paths;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use serde_json::Value;
use std::io::Write;
use std::path::Path;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WebSearch {
    pub keyword: String,
    pub name: String,
    /// URL template, `{query}` is replaced by the url-encoded query.
    pub url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    /// Legacy single model field kept for backwards compatibility & automatic migration.
    pub model: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiTranslateService {
    pub id: String,
    /// Display name shown in Settings, TranslatePopup and screenshot translation (editable).
    pub name: String,
    /// References an AiProvider.id configured under "AI 服务".
    pub provider_id: String,
    /// Model ID under the linked AI provider (e.g. "gemini-2.5-flash").
    pub model: String,
    /// Preset mode: smart | literal | technical | business | polish | custom
    pub mode: String,
    /// HapiGo-style System Role (角色描述) used in custom mode.
    pub system_prompt: String,
    /// HapiGo-style Prompt template supporting `{text}`, `{fromLang}`, `{toLang}`.
    pub custom_prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// "DoubleCtrl" | "DoubleAlt" | "DoubleShift" | accelerator such as "Alt+Space"
    pub hotkey: String,
    pub clipboard_hotkey: String,
    /// Copies the current selection and opens the translator.
    pub translate_hotkey: String,
    pub screenshot_hotkey: String,
    pub screenshot_ocr_hotkey: String,
    pub screenshot_translate_hotkey: String,
    pub screenshot_gif_hotkey: String,
    pub screenshot_scroll_hotkey: String,
    pub color_picker_hotkey: String,
    pub pin_hotkey: String,
    pub screenshot_save_dir: String,
    pub screenshot_format: String,
    pub screenshot_jpg_quality: u8,
    pub screenshot_snap_enabled: bool,
    pub screenshot_snap_distance: u32,
    pub screenshot_smart_select: bool,
    pub screenshot_mask_color: String,
    pub screenshot_mask_opacity: u8,
    pub screenshot_guides: bool,
    pub screenshot_guide_color: String,
    pub screenshot_guide_mode: String,
    pub screenshot_loupe_enabled: bool,
    pub screenshot_loupe_scale: u32,
    pub screenshot_loupe_zoom: u32,
    pub screenshot_default_action: String,
    pub screenshot_delay_secs: u32,
    pub screenshot_filename_template: String,
    pub screenshot_color_format: String,
    pub screenshot_color_continuous: bool,
    pub screenshot_ocr_review: bool,
    pub screenshot_ocr_keep_lines: bool,
    pub pin_default_opacity: u8,
    pub pin_default_locked: bool,
    pub pin_default_dock: bool,
    pub translate_granularity: String,
    pub translate_compare: bool,
    pub translate_font_size: u32,
    pub gif_default_fps: u32,
    pub gif_countdown_secs: u32,
    pub gif_output_width: u32,
    pub gif_loop_count: u32,
    pub scroll_interval_ms: u32,
    pub ocr_engine: String,
    pub ocr_lang: String,
    pub ocr_silent: bool,
    pub gif_capture_cursor: bool,
    pub gif_countdown: bool,
    pub vision_api_base: String,
    pub vision_api_key: String,
    pub vision_api_model: String,
    pub launch_at_startup: bool,
    pub auto_check_updates: bool,
    pub skipped_update_version: String,
    /// Whether the main launcher shows the dropdown panel when the search input is empty.
    pub show_home_dropdown: bool,
    pub ip_auto_public: bool,
    /// "system" | "light" | "dark"
    pub theme: String,
    /// Custom application font family name (empty = Windows 11 default stack)
    pub ui_font: String,

    pub clipboard_enabled: bool,
    pub clipboard_max: u32,
    /// Auto-delete unpinned clips older than N days (0 = never expire by time).
    pub clipboard_retention_days: u32,

    pub use_everything: bool,
    pub file_dirs: Vec<String>,
    pub bookmarks_enabled: bool,
    pub snippet_expand_enabled: bool,
    pub pinned_ids: Vec<String>,
    pub app_aliases: std::collections::HashMap<String, Vec<String>>,
    /// "sh" | "powershell" | "pwsh" | "cmd" | "wsl"
    pub default_shell: String,
    pub shell_cwd: String,
    pub web_searches: Vec<WebSearch>,

    pub ai_providers: Vec<AiProvider>,
    pub ai_translate_services: Vec<AiTranslateService>,
    pub ai_translate_provider: String,
    pub ai_mode: String,
    pub ai_trigger: String,
    pub ai_custom_prompt: String,
    pub ocr_ai_provider: String,
    /// Enabled providers in display order: google / bing / volcengine / baidu / youdao / deepl / deeplx / ai:<service_id>
    pub translate_providers: Vec<String>,
    pub translate_target: String,
    pub google_base: String,
    pub deepl_key: String,
    pub deeplx_url: String,
    pub deeplx_token: String,
    pub baidu_appid: String,
    pub baidu_key: String,
    pub youdao_key: String,
    pub youdao_secret: String,
    pub volcengine_access_key: String,
    pub volcengine_secret_key: String,
    pub proxy: String,
}

impl Default for Config {
    fn default() -> Self {
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        let ws = |k: &str, n: &str, u: &str| WebSearch {
            keyword: k.into(),
            name: n.into(),
            url: u.into(),
        };
        Self {
            hotkey: "DoubleCtrl".into(),
            clipboard_hotkey: "Alt+Shift+C".into(),
            translate_hotkey: "Alt+Shift+E".into(),
            screenshot_hotkey: "Alt+Shift+A".into(),
            screenshot_ocr_hotkey: "Alt+Shift+S".into(),
            screenshot_translate_hotkey: "Alt+Shift+D".into(),
            screenshot_gif_hotkey: "Alt+Shift+G".into(),
            screenshot_scroll_hotkey: String::new(),
            color_picker_hotkey: "Alt+Shift+P".into(),
            pin_hotkey: "Alt+Shift+W".into(),
            screenshot_save_dir: String::new(),
            screenshot_format: "png".into(),
            screenshot_jpg_quality: 92,
            screenshot_snap_enabled: true,
            screenshot_snap_distance: 10,
            screenshot_smart_select: true,
            screenshot_mask_color: "#000000".into(),
            screenshot_mask_opacity: 50,
            screenshot_guides: false,
            screenshot_guide_color: "#ffffff".into(),
            screenshot_guide_mode: "both".into(),
            screenshot_loupe_enabled: true,
            screenshot_loupe_scale: 1,
            screenshot_loupe_zoom: 12,
            screenshot_default_action: "copy".into(),
            screenshot_delay_secs: 0,
            screenshot_filename_template: "CtrlCtrl_{timestamp}".into(),
            screenshot_color_format: "hex".into(),
            screenshot_color_continuous: false,
            screenshot_ocr_review: false,
            screenshot_ocr_keep_lines: true,
            pin_default_opacity: 100,
            pin_default_locked: false,
            pin_default_dock: false,
            translate_granularity: "line".into(),
            translate_compare: false,
            translate_font_size: 0,
            gif_default_fps: 12,
            gif_countdown_secs: 3,
            gif_output_width: 0,
            gif_loop_count: 0,
            scroll_interval_ms: 120,
            ocr_engine: "windows".into(),
            ocr_lang: "auto".into(),
            ocr_silent: false,
            gif_capture_cursor: true,
            gif_countdown: true,
            vision_api_base: String::new(),
            vision_api_key: String::new(),
            vision_api_model: String::new(),
            launch_at_startup: false,
            auto_check_updates: true,
            skipped_update_version: String::new(),
            show_home_dropdown: false,
            ip_auto_public: true,
            theme: "hardware".into(),
            ui_font: String::new(),
            clipboard_enabled: true,
            clipboard_max: 500,
            clipboard_retention_days: 30,
            use_everything: true,
            file_dirs: ["Desktop", "Documents", "Downloads"]
                .iter()
                .map(|d| format!("{home}\\{d}"))
                .collect(),
            bookmarks_enabled: true,
            snippet_expand_enabled: true,
            pinned_ids: vec![],
            app_aliases: Default::default(),
            default_shell: "sh".into(),
            shell_cwd: home,
            web_searches: vec![
                ws("g", "Google", "https://www.google.com/search?q={query}"),
                ws("bd", "百度", "https://www.baidu.com/s?wd={query}"),
                ws("bing", "Bing", "https://www.bing.com/search?q={query}"),
                ws("gh", "GitHub", "https://github.com/search?q={query}"),
                ws("bili", "哔哩哔哩", "https://search.bilibili.com/all?keyword={query}"),
                ws("zh", "知乎", "https://www.zhihu.com/search?q={query}"),
                ws("wiki", "维基百科", "https://zh.wikipedia.org/w/index.php?search={query}"),
            ],
            ai_providers: vec![],
            ai_translate_services: vec![],
            ai_translate_provider: String::new(),
            ai_mode: "smart".into(),
            ai_trigger: "auto".into(),
            ai_custom_prompt: String::new(),
            ocr_ai_provider: String::new(),
            translate_providers: vec![
                "google".into(),
                "bing".into(),
                "baidu".into(),
                "youdao".into(),
                "deepl".into(),
            ],
            translate_target: "auto".into(),
            google_base: String::new(),
            deepl_key: String::new(),
            deeplx_url: String::new(),
            deeplx_token: String::new(),
            baidu_appid: String::new(),
            baidu_key: String::new(),
            youdao_key: String::new(),
            youdao_secret: String::new(),
            volcengine_access_key: String::new(),
            volcengine_secret_key: String::new(),
            proxy: String::new(),
        }
    }
}

const ENCRYPTED_PREFIX: &str = "dpapi:v1:";
const SECRET_FIELDS: &[&str] = &[
    "vision_api_key",
    "deepl_key",
    "deeplx_token",
    "baidu_key",
    "youdao_key",
    "youdao_secret",
    "volcengine_secret_key",
];

struct Store {
    config: Config,
    // Keep fields from newer versions even though Config does not know about them.
    document: Value,
    initialized: bool,
    load_error: Option<String>,
}

impl Default for Store {
    fn default() -> Self {
        Self { config: Config::default(), document: Value::Object(Default::default()), initialized: false, load_error: None }
    }
}

static CONFIG: LazyLock<RwLock<Store>> = LazyLock::new(|| RwLock::new(Store::default()));

fn file() -> std::path::PathBuf {
    paths::data_dir().join("config.json")
}

pub fn get() -> Config {
    CONFIG.read().config.clone()
}

pub fn app_preferences() -> (Vec<String>, std::collections::HashMap<String, Vec<String>>) {
    let store = CONFIG.read();
    (store.config.pinned_ids.clone(), store.config.app_aliases.clone())
}

pub fn proxy() -> String {
    CONFIG.read().config.proxy.trim().to_owned()
}

// DPAPI output is owned by Windows and must be released with LocalFree.
fn dpapi(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN};
    let len = u32::try_from(data.len()).map_err(|_| "secret is too large".to_string())?;
    let input = CRYPT_INTEGER_BLOB { cbData: len, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let result = if encrypt {
            CryptProtectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        } else {
            CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        };
        result.map_err(|e| format!("DPAPI failed: {e}"))?;
        let bytes = if output.cbData == 0 { Vec::new() } else { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(bytes)
    }
}

fn transform_secrets(document: &mut Value, encrypt: bool) -> Result<bool, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    fn transform(value: &mut Value, encrypt: bool) -> Result<bool, String> {
        let text = value.as_str().ok_or_else(|| "secret must be a string".to_string())?;
        if text.is_empty() { return Ok(false); }
        if encrypt {
            *value = Value::String(format!("{ENCRYPTED_PREFIX}{}", STANDARD.encode(dpapi(text.as_bytes(), true)?)));
            Ok(true)
        } else if let Some(encoded) = text.strip_prefix(ENCRYPTED_PREFIX) {
            let bytes = STANDARD.decode(encoded).map_err(|e| format!("invalid encrypted secret: {e}"))?;
            let decoded = dpapi(&bytes, false)?;
            *value = Value::String(String::from_utf8(decoded).map_err(|e| format!("invalid secret encoding: {e}"))?);
            Ok(false)
        } else if text.starts_with("dpapi:") {
            Err("unsupported or malformed encrypted secret".into())
        } else {
            Ok(true)
        }
    }
    let object = document.as_object_mut().ok_or_else(|| "config must be an object".to_string())?;
    let mut changed = false;
    for field in SECRET_FIELDS {
        if let Some(value) = object.get_mut(*field) {
            changed |= transform(value, encrypt).map_err(|e| format!("{field}: {e}"))?;
        }
    }
    if let Some(providers) = object.get_mut("ai_providers") {
        let providers = providers.as_array_mut().ok_or_else(|| "ai_providers must be an array".to_string())?;
        for (index, provider) in providers.iter_mut().enumerate() {
            let provider = provider.as_object_mut().ok_or_else(|| format!("ai_providers[{index}] must be an object"))?;
            if let Some(key) = provider.get_mut("api_key") {
                changed |= transform(key, encrypt).map_err(|e| format!("ai_providers[{index}].api_key: {e}"))?;
            }
        }
    }
    Ok(changed)
}

pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicU64, Ordering};
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let parent = target.parent().ok_or_else(|| "config path has no parent".to_string())?;
    let mut tmp = None;
    for _ in 0..100 {
        let path = parent.join(format!(".config-{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(handle) => { tmp = Some((path, handle)); break; }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("保存配置失败: {e}")),
        }
    }
    let (path, mut handle) = tmp.ok_or_else(|| "unable to create temporary config file".to_string())?;
    let result = (|| {
        handle.write_all(bytes).and_then(|_| handle.sync_all()).map_err(|e| format!("保存配置失败: {e}"))?;
        drop(handle);
        let from: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) }
            .map_err(|e| format!("保存配置失败: {e}"))
    })();
    if result.is_err() { let _ = std::fs::remove_file(&path); }
    result
}

fn persist(target: &Path, document: &Value) -> Result<(), String> {
    let mut encrypted = document.clone();
    transform_secrets(&mut encrypted, true)?;
    let bytes = serde_json::to_vec_pretty(&encrypted).map_err(|e| e.to_string())?;
    // Never replace a legacy plaintext configuration until its secrets can be recovered.
    transform_secrets(&mut encrypted, false)?;
    if &encrypted != document {
        return Err("密钥加密验证失败，原配置未改变".into());
    }
    atomic_write(target, &bytes)
}

fn migrate_ai_services(document: &mut Value, config: &mut Config) -> bool {
    let mut changed = false;
    let has_services_field = document.get("ai_translate_services").is_some();

    // 1. Migrate intermediate `ai_providers[*].models` + `ocr_ai_model` (if present) into `ai_translate_services` & `ocr_ai_provider`.
    let legacy_ocr_model_id = document
        .get("ocr_ai_model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    if let Some(doc_providers) = document.get_mut("ai_providers").and_then(Value::as_array_mut) {
        for (index, doc_provider) in doc_providers.iter_mut().enumerate() {
            let Some(obj) = doc_provider.as_object_mut() else { continue };
            let Some(models_val) = obj.remove("models") else { continue };
            changed = true;
            let provider_id = config
                .ai_providers
                .get(index)
                .map(|p| p.id.clone())
                .unwrap_or_default();
            let provider_model = config
                .ai_providers
                .get(index)
                .map(|p| p.model.clone())
                .unwrap_or_default();
            let Some(models) = models_val.as_array() else { continue };
            for item in models {
                let id = item.get("id").and_then(Value::as_str).unwrap_or("").trim();
                let name = item.get("name").and_then(Value::as_str).unwrap_or("").trim();
                let model = item.get("model").and_then(Value::as_str).unwrap_or("").trim();
                let mode = item.get("mode").and_then(Value::as_str).unwrap_or("smart").trim();
                let custom_prompt = item.get("custom_prompt").and_then(Value::as_str).unwrap_or("");
                let effective_model = if !model.is_empty() { model } else { provider_model.trim() };
                if !legacy_ocr_model_id.is_empty() && id == legacy_ocr_model_id && !provider_id.is_empty() {
                    config.ocr_ai_provider = provider_id.clone();
                    if !effective_model.is_empty() {
                        config.vision_api_model = effective_model.to_owned();
                    }
                }
                if has_services_field || id.is_empty() || provider_id.is_empty() {
                    continue;
                }
                if !config.ai_translate_services.iter().any(|s| s.id == id) {
                    config.ai_translate_services.push(AiTranslateService {
                        id: id.to_owned(),
                        name: if !name.is_empty() { name.to_owned() } else { effective_model.to_owned() },
                        provider_id: provider_id.clone(),
                        model: effective_model.to_owned(),
                        mode: if mode.is_empty() { "smart".into() } else { mode.to_owned() },
                        system_prompt: String::new(),
                        custom_prompt: custom_prompt.to_owned(),
                    });
                }
            }
        }
    }
    if let Some(object) = document.as_object_mut() {
        if object.remove("ocr_ai_model").is_some() {
            changed = true;
        }
    }

    // 2. Migrate intermediate `ai_translate_engines` (if present) into `ai_translate_services`.
    if let Some(engines_val) = document.as_object_mut().and_then(|o| o.remove("ai_translate_engines")) {
        changed = true;
        if !has_services_field {
            if let Some(entries) = engines_val.as_array() {
                for entry in entries {
                    let id = entry.get("id").and_then(Value::as_str).unwrap_or("").trim();
                    let provider_id = entry.get("provider_id").and_then(Value::as_str).unwrap_or("").trim();
                    let name = entry.get("name").and_then(Value::as_str).unwrap_or("").trim();
                    let model = entry.get("model").and_then(Value::as_str).unwrap_or("").trim();
                    let mode = entry.get("mode").and_then(Value::as_str).unwrap_or("smart").trim();
                    let custom_prompt = entry.get("custom_prompt").and_then(Value::as_str).unwrap_or("");
                    if id.is_empty() || config.ai_translate_services.iter().any(|s| s.id == id) {
                        continue;
                    }
                    let fallback_model = config
                        .ai_providers
                        .iter()
                        .find(|p| p.id == provider_id)
                        .map(|p| p.model.trim())
                        .unwrap_or("");
                    let effective_model = if !model.is_empty() { model } else { fallback_model };
                    config.ai_translate_services.push(AiTranslateService {
                        id: id.to_owned(),
                        name: if !name.is_empty() { name.to_owned() } else { "AI 翻译".into() },
                        provider_id: provider_id.to_owned(),
                        model: effective_model.to_owned(),
                        mode: if mode.is_empty() { "smart".into() } else { mode.to_owned() },
                        system_prompt: String::new(),
                        custom_prompt: custom_prompt.to_owned(),
                    });
                }
            }
        }
    }

    // 3. Migrate legacy v0.1.3 single-AI translation config (only when `ai_translate_services` was absent and still empty).
    if !has_services_field && config.ai_translate_services.is_empty() {
        let has_legacy_provider = !config.ai_translate_provider.trim().is_empty();
        let has_legacy_entry = config.translate_providers.iter().any(|p| p == "ai");
        if has_legacy_provider || has_legacy_entry {
            let service_id = "default".to_owned();
            let linked_provider = config
                .ai_providers
                .iter()
                .find(|p| p.id == config.ai_translate_provider);
            let provider_name = linked_provider
                .map(|p| p.name.trim())
                .filter(|n| !n.is_empty())
                .unwrap_or("AI 翻译");
            let provider_model = linked_provider
                .map(|p| p.model.trim())
                .unwrap_or("");
            config.ai_translate_services.push(AiTranslateService {
                id: service_id.clone(),
                name: provider_name.to_owned(),
                provider_id: config.ai_translate_provider.clone(),
                model: provider_model.to_owned(),
                mode: if config.ai_mode.trim().is_empty() {
                    "smart".into()
                } else {
                    config.ai_mode.trim().to_owned()
                },
                system_prompt: String::new(),
                custom_prompt: config.ai_custom_prompt.clone(),
            });
            changed = true;
        }
    }

    // 4. Replace legacy `"ai"` key in `translate_providers` with `"ai:<service_id>"`.
    if config.translate_providers.iter().any(|p| p == "ai") {
        if let Some(first) = config.ai_translate_services.first() {
            let key = format!("ai:{}", first.id);
            let mut replaced = Vec::with_capacity(config.translate_providers.len());
            for item in &config.translate_providers {
                let mapped = if item == "ai" { key.as_str() } else { item.as_str() };
                if !replaced.iter().any(|existing| existing == mapped) {
                    replaced.push(mapped.to_owned());
                }
            }
            config.translate_providers = replaced;
            changed = true;
        }
    }

    if changed {
        if let Some(object) = document.as_object_mut() {
            if let Ok(value) = serde_json::to_value(&config.ai_translate_services) {
                object.insert("ai_translate_services".into(), value);
            }
            if let Ok(value) = serde_json::to_value(&config.translate_providers) {
                object.insert("translate_providers".into(), value);
            }
            if !config.ocr_ai_provider.is_empty() {
                object.insert("ocr_ai_provider".into(), Value::String(config.ocr_ai_provider.clone()));
            }
            if !config.vision_api_model.is_empty() {
                object.insert("vision_api_model".into(), Value::String(config.vision_api_model.clone()));
            }
        }
    }
    changed
}

fn read_store(store: &mut Store, target: &Path) -> Result<(), String> {
    let result = (|| {
        let bytes = match std::fs::read(target) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                store.config = Config::default();
                store.document = Value::Object(Default::default());
                return Ok(());
            }
            Err(e) => return Err(format!("cannot read config: {e}")),
        };
        let mut document: Value = serde_json::from_slice(&bytes).map_err(|e| format!("invalid config: {e}"))?;
        let mut migrate = transform_secrets(&mut document, false)?;
        let mut config: Config = serde_json::from_value(document.clone()).map_err(|e| format!("invalid config: {e}"))?;
        config.clipboard_max = config.clipboard_max.clamp(10, 10_000);
        migrate |= migrate_ai_services(&mut document, &mut config);
        if migrate { persist(target, &document)?; }
        store.document = document;
        store.config = config;
        Ok(())
    })();
    store.initialized = true;
    store.load_error = result.as_ref().err().cloned();
    result
}

fn ready(store: &mut Store, target: &Path) -> Result<(), String> {
    if !store.initialized { read_store(store, target)?; }
    if let Some(error) = &store.load_error { return Err(format!("configuration load failed: {error}")); }
    Ok(())
}

pub fn load() -> Result<(), String> {
    read_store(&mut CONFIG.write(), &file())
}

fn merge(target: &mut Value, patch: Value) {
    match (target, patch) {
        (Value::Object(target), Value::Object(patch)) => {
            for (key, value) in patch { merge(target.entry(key).or_insert(Value::Null), value); }
        }
        (target, value) => *target = value,
    }
}

fn update_locked(store: &mut Store, target: &Path, patch: Value) -> Result<Config, String> {
    ready(store, target)?;
    let patch = patch.as_object().ok_or_else(|| "config patch must be an object".to_string())?;
    let known = serde_json::to_value(&store.config).map_err(|e| e.to_string())?;
    for key in patch.keys() {
        if known.get(key).is_none() { return Err(format!("unknown config field: {key}")); }
    }
    let mut document = store.document.clone();
    merge(&mut document, Value::Object(patch.clone()));
    let mut config: Config = serde_json::from_value(document.clone()).map_err(|e| format!("invalid config patch: {e}"))?;
    config.clipboard_max = config.clipboard_max.clamp(10, 10_000);
    document["clipboard_max"] = config.clipboard_max.into();
    persist(target, &document)?;
    store.config = config.clone();
    store.document = document;
    Ok(config)
}

pub fn update(patch: Value) -> Result<Config, String> {
    update_locked(&mut CONFIG.write(), &file(), patch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TestDir(std::path::PathBuf);
    impl TestDir {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!("ctrl-config-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn file(&self) -> std::path::PathBuf { self.0.join("config.json") }
    }
    impl Drop for TestDir {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn migrates_all_secrets_and_preserves_other_fields() {
        let dir = TestDir::new();
        let path = dir.file();
        let original = json!({"vision_api_key":"vision-value", "deepl_key":"deepl-value", "baidu_key":"baidu-value", "youdao_key":"youdao-value", "youdao_secret":"secret-value", "ai_providers":[{"id":"a","api_key":"provider-value","future":42}], "future_field":{"x":1}});
        std::fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();
        let mut store = Store::default();
        read_store(&mut store, &path).unwrap();
        let disk = std::fs::read_to_string(&path).unwrap();
        for value in ["vision-value", "deepl-value", "baidu-value", "youdao-value", "secret-value", "provider-value"] { assert!(!disk.contains(value)); }
        assert!(disk.contains(ENCRYPTED_PREFIX));
        assert_eq!(store.config.ai_providers[0].api_key, "provider-value");
        update_locked(&mut store, &path, json!({"theme":"dark"})).unwrap();
        let mut reloaded = Store::default();
        read_store(&mut reloaded, &path).unwrap();
        assert_eq!(reloaded.config.vision_api_key, "vision-value");
        assert_eq!(reloaded.config.youdao_secret, "secret-value");
        assert_eq!(reloaded.document["future_field"]["x"], 1);
        assert_eq!(reloaded.document["ai_providers"][0]["future"], 42);
    }

    #[test]
    fn invalid_load_blocks_updates_and_keeps_file() {
        for invalid in [r#"{"deepl_key":"dpapi:v1:!"}"#, r#"{"deepl_key":"dpapi:v2:AAAA"}"#, r#"{"deepl_key":"dpapi:v1:AAAA"}"#, "{"] {
            let dir = TestDir::new();
            let path = dir.file();
            std::fs::write(&path, invalid).unwrap();
            let mut store = Store::default();
            assert!(read_store(&mut store, &path).is_err());
            assert!(update_locked(&mut store, &path, json!({"theme":"dark"})).is_err());
            assert!(ready(&mut store, &path).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
        }
    }

    #[test]
    fn failed_replace_does_not_modify_destination_or_memory() {
        let dir = TestDir::new();
        let path = dir.file();
        std::fs::create_dir(&path).unwrap();
        let mut store = Store { initialized: true, ..Store::default() };
        assert!(update_locked(&mut store, &path, json!({"theme":"dark"})).is_err());
        assert_eq!(store.config.theme, Config::default().theme);
        assert!(path.is_dir());
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn invalid_patches_leave_state_and_file_unchanged() {
        let dir = TestDir::new();
        let path = dir.file();
        let mut store = Store::default();
        update_locked(&mut store, &path, json!({"deepl_key":"key", "theme":"dark"})).unwrap();
        let before = std::fs::read(&path).unwrap();
        for patch in [json!({"theme": 1}), json!({"unknown": true}), json!([])] {
            assert!(update_locked(&mut store, &path, patch).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            assert_eq!(store.config.theme, "dark");
            assert_eq!(store.config.deepl_key, "key");
        }
    }

    #[test]
    fn concurrent_patches_preserve_each_other() {
        let dir = TestDir::new();
        let path = dir.file();
        let store = std::sync::Arc::new(RwLock::new(Store::default()));
        std::thread::scope(|scope| {
            for (field, value) in [("theme", "dark"), ("proxy", "example")] {
                let store = store.clone();
                let path = path.clone();
                scope.spawn(move || { update_locked(&mut store.write(), &path, json!({field: value})).unwrap(); });
            }
        });
        let mut reloaded = Store::default();
        read_store(&mut reloaded, &path).unwrap();
        assert_eq!(reloaded.config.theme, "dark");
        assert_eq!(reloaded.config.proxy, "example");
    }

    #[test]
    fn ai_is_opt_in_and_preserves_existing_providers() {
        let mut cfg: Config = serde_json::from_str(r#"{"translate_providers":["deepl","google"]}"#).unwrap();
        assert_eq!(cfg.translate_providers, ["deepl", "google"]);
        assert!(cfg.ai_providers.is_empty());
        assert!(cfg.ocr_ai_provider.is_empty());
        assert_eq!(cfg.ai_mode, "smart");
        cfg.translate_providers.insert(0, "ai".into());
        cfg.ai_trigger = "manual".into();
        cfg.ai_translate_provider = "demo".into();
        cfg.ai_providers.push(super::AiProvider { id: "demo".into(), model: "group/example".into(), ..Default::default() });
        let saved: Config = serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(saved.ai_trigger, "manual");
        assert_eq!(saved.translate_providers, ["ai", "deepl", "google"]);
        assert_eq!(saved.ai_translate_provider, saved.ai_providers[0].id);
        assert_eq!(saved.ai_providers[0].model, "group/example");
    }

    #[test]
    fn migrates_legacy_single_ai_translation_into_services_once() {
        let dir = TestDir::new();
        let path = dir.file();
        let legacy = json!({
            "ai_providers": [{"id":"p1","name":"Magpie 网关","base_url":"http://127.0.0.1:3425/v1","api_key":"secret","model":"gpt-4o-mini"}],
            "ai_translate_provider": "p1",
            "ai_mode": "technical",
            "ai_custom_prompt": "keep code",
            "translate_providers": ["ai", "google", "ai"]
        });
        std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let mut store = Store::default();
        read_store(&mut store, &path).unwrap();
        assert_eq!(store.config.ai_translate_services.len(), 1);
        let svc = &store.config.ai_translate_services[0];
        assert_eq!(svc.id, "default");
        assert_eq!(svc.name, "Magpie 网关");
        assert_eq!(svc.provider_id, "p1");
        assert_eq!(svc.model, "gpt-4o-mini");
        assert_eq!(svc.mode, "technical");
        assert_eq!(svc.custom_prompt, "keep code");
        assert_eq!(store.config.translate_providers, ["ai:default", "google"]);

        // Clearing services persists an explicit empty array and must not re-migrate on next load.
        update_locked(&mut store, &path, json!({"ai_translate_services": [], "translate_providers": ["google"]})).unwrap();
        let mut reloaded = Store::default();
        read_store(&mut reloaded, &path).unwrap();
        assert!(reloaded.config.ai_translate_services.is_empty());
        assert_eq!(reloaded.config.translate_providers, ["google"]);
    }

    #[test]
    fn migrates_intermediate_provider_models_and_engines_into_services() {
        let dir = TestDir::new();
        let path = dir.file();
        let intermediate = json!({
            "ai_providers": [{
                "id":"p1","name":"Magpie","base_url":"http://127.0.0.1:3425/v1","api_key":"","model":"",
                "models":[
                    {"id":"m1","name":"Gemini 快译","model":"gemini-2.5-flash","mode":"smart","custom_prompt":""},
                    {"id":"m2","name":"Claude 精译","model":"claude-sonnet-4","mode":"custom","custom_prompt":"concise"}
                ]
            }],
            "ocr_ai_model": "m1",
            "translate_providers": ["ai:m1", "ai:m2"]
        });
        std::fs::write(&path, serde_json::to_vec(&intermediate).unwrap()).unwrap();
        let mut store = Store::default();
        read_store(&mut store, &path).unwrap();
        assert_eq!(store.config.ai_translate_services.len(), 2);
        assert_eq!(store.config.ai_translate_services[0].id, "m1");
        assert_eq!(store.config.ai_translate_services[1].name, "Claude 精译");
        assert_eq!(store.config.ocr_ai_provider, "p1");
        assert_eq!(store.config.vision_api_model, "gemini-2.5-flash");
        assert!(store.document["ai_providers"][0].get("models").is_none());
        assert!(store.document.get("ocr_ai_model").is_none());
    }

    #[test]
    fn screenshot_defaults_preserve_existing_settings() {
        let old = r#"{"translate_hotkey":"Alt+Y","clipboard_max":1000,"pinned_ids":["app:notepad"]}"#;
        let cfg: Config = serde_json::from_str(old).unwrap();
        assert_eq!(cfg.translate_hotkey, "Alt+Y");
        assert_eq!(cfg.clipboard_max, 1000);
        assert_eq!(cfg.pinned_ids, ["app:notepad"]);
        assert_eq!(cfg.clipboard_hotkey, "Alt+Shift+C");
        assert_eq!(cfg.screenshot_hotkey, "Alt+Shift+A");
        assert_eq!(cfg.screenshot_ocr_hotkey, "Alt+Shift+S");
        assert_eq!(cfg.screenshot_translate_hotkey, "Alt+Shift+D");
        assert_eq!(cfg.screenshot_gif_hotkey, "Alt+Shift+G");
        assert!(cfg.screenshot_scroll_hotkey.is_empty());
        assert_eq!(cfg.screenshot_snap_distance, 10);
        assert_eq!(cfg.screenshot_default_action, "copy");
        assert_eq!(cfg.screenshot_delay_secs, 0);
        assert_eq!(cfg.gif_default_fps, 12);
        assert_eq!(cfg.gif_countdown_secs, 3);
        assert_eq!(cfg.gif_output_width, 0);
        assert_eq!(cfg.gif_loop_count, 0);
        assert_eq!(cfg.translate_font_size, 0);
        let round_trip: Config = serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(round_trip.screenshot_filename_template, cfg.screenshot_filename_template);
        assert_eq!(round_trip.scroll_interval_ms, cfg.scroll_interval_ms);
        assert_eq!(cfg.color_picker_hotkey, "Alt+Shift+P");
        assert_eq!(cfg.pin_hotkey, "Alt+Shift+W");
        assert_eq!(cfg.ocr_engine, "windows");
        assert!(!cfg.show_home_dropdown);
        let disabled: Config = serde_json::from_str(r#"{"screenshot_hotkey":""}"#).unwrap();
        assert!(disabled.screenshot_hotkey.is_empty());
        let expanded: Config = serde_json::from_str(r#"{"show_home_dropdown":true}"#).unwrap();
        assert!(expanded.show_home_dropdown);
    }
}
