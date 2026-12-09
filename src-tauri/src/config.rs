use crate::paths;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WebSearch {
    pub keyword: String,
    pub name: String,
    /// URL template, `{query}` is replaced by the url-encoded query.
    pub url: String,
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
    pub color_picker_hotkey: String,
    pub pin_hotkey: String,
    pub screenshot_save_dir: String,
    pub screenshot_format: String,
    pub screenshot_jpg_quality: u8,
    pub ocr_engine: String,
    pub ocr_lang: String,
    pub ocr_silent: bool,
    pub gif_capture_cursor: bool,
    pub gif_countdown: bool,
    pub vision_api_base: String,
    pub vision_api_key: String,
    pub vision_api_model: String,
    pub launch_at_startup: bool,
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
    /// "sh" | "powershell" | "pwsh" | "cmd" | "wsl"
    pub default_shell: String,
    pub shell_cwd: String,
    pub web_searches: Vec<WebSearch>,

    /// Enabled providers in display order: google / baidu / youdao / deepl
    pub translate_providers: Vec<String>,
    pub translate_target: String,
    pub google_base: String,
    pub deepl_key: String,
    pub baidu_appid: String,
    pub baidu_key: String,
    pub youdao_key: String,
    pub youdao_secret: String,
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
            color_picker_hotkey: "Alt+Shift+P".into(),
            pin_hotkey: "Alt+Shift+W".into(),
            screenshot_save_dir: String::new(),
            screenshot_format: "png".into(),
            screenshot_jpg_quality: 92,
            ocr_engine: "windows".into(),
            ocr_lang: "auto".into(),
            ocr_silent: false,
            gif_capture_cursor: true,
            gif_countdown: true,
            vision_api_base: String::new(),
            vision_api_key: String::new(),
            vision_api_model: String::new(),
            launch_at_startup: false,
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
            translate_providers: vec![
                "google".into(),
                "baidu".into(),
                "youdao".into(),
                "deepl".into(),
            ],
            translate_target: "auto".into(),
            google_base: String::new(),
            deepl_key: String::new(),
            baidu_appid: String::new(),
            baidu_key: String::new(),
            youdao_key: String::new(),
            youdao_secret: String::new(),
            proxy: String::new(),
        }
    }
}

static CONFIG: LazyLock<RwLock<Config>> = LazyLock::new(|| RwLock::new(Config::default()));

fn file() -> std::path::PathBuf {
    paths::data_dir().join("config.json")
}

pub fn get() -> Config {
    CONFIG.read().clone()
}

pub fn load() {
    if let Ok(s) = std::fs::read_to_string(file()) {
        match serde_json::from_str::<Config>(&s) {
            Ok(mut c) => {
                c.clipboard_max = c.clipboard_max.clamp(10, 10_000);
                *CONFIG.write() = c;
            }
            Err(e) => eprintln!("invalid config.json: {e}"),
        }
    }
}

pub fn save(mut c: Config) -> Result<(), String> {
    c.clipboard_max = c.clipboard_max.clamp(10, 10_000);
    let s = serde_json::to_string_pretty(&c).map_err(|e| e.to_string())?;
    let target = file();
    let tmp = target.with_extension("json.tmp");
    std::fs::write(&tmp, &s).map_err(|e| format!("保存配置失败: {e}"))?;
    if std::fs::rename(&tmp, &target).is_err() {
        // Windows rename can fail if target is open; fall back to direct overwrite.
        std::fs::write(&target, &s).map_err(|e| format!("保存配置失败: {e}"))?;
        let _ = std::fs::remove_file(&tmp);
    }
    *CONFIG.write() = c;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Config;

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
        assert_eq!(cfg.color_picker_hotkey, "Alt+Shift+P");
        assert_eq!(cfg.pin_hotkey, "Alt+Shift+W");
        assert_eq!(cfg.ocr_engine, "windows");
        let disabled: Config = serde_json::from_str(r#"{"screenshot_hotkey":""}"#).unwrap();
        assert!(disabled.screenshot_hotkey.is_empty());
    }
}
