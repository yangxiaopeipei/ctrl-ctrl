//! Applies hotkey configuration: double-tap modifiers via the keyboard hook,
//! regular accelerators via tauri-plugin-global-shortcut.
use crate::{config, hook, input, window};
use serde::Serialize;
use std::{collections::HashMap, str::FromStr, sync::{Mutex, OnceLock}};
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Clone, Serialize)]
pub struct HotkeyStatus {
    pub key: String,
    pub value: String,
    pub state: String,
    pub error: Option<String>,
}

#[derive(Default)]
struct Registrations {
    active: HashMap<&'static str, Shortcut>,
    statuses: Vec<HotkeyStatus>,
}

static REGISTRATIONS: OnceLock<Mutex<Registrations>> = OnceLock::new();

pub fn status() -> Vec<HotkeyStatus> {
    REGISTRATIONS.get_or_init(Default::default).lock().unwrap().statuses.clone()
}

fn entries(cfg: &config::Config) -> [(&'static str, &str, &'static str, &'static str); 10] {
    [
        ("hotkey", &cfg.hotkey, "search", "唤起启动器"),
        ("clipboard_hotkey", &cfg.clipboard_hotkey, "clipboard", "剪贴板浮窗"),
        ("translate_hotkey", &cfg.translate_hotkey, "translate", "划词翻译"),
        ("screenshot_hotkey", &cfg.screenshot_hotkey, "capture", "区域截图"),
        ("screenshot_ocr_hotkey", &cfg.screenshot_ocr_hotkey, "ocr", "截图 OCR"),
        ("screenshot_translate_hotkey", &cfg.screenshot_translate_hotkey, "capture-translate", "截图翻译"),
        ("screenshot_gif_hotkey", &cfg.screenshot_gif_hotkey, "capture-gif", "录制 GIF"),
        ("screenshot_scroll_hotkey", &cfg.screenshot_scroll_hotkey, "capture-scroll", "长截图"),
        ("color_picker_hotkey", &cfg.color_picker_hotkey, "capture-color", "屏幕取色器"),
        ("pin_hotkey", &cfg.pin_hotkey, "pin-clipboard", "剪贴板贴图"),
    ]
}

pub fn apply(app: &AppHandle) -> Vec<String> {
    apply_config(app, &config::get())
}

pub fn apply_config(app: &AppHandle, cfg: &config::Config) -> Vec<String> {
    let mut registrations = REGISTRATIONS.get_or_init(Default::default).lock().unwrap();
    let mut errors = Vec::new();
    let mut statuses = Vec::new();
    let mut requested = HashMap::new();
    let gs = app.global_shortcut();

    for (key, value, action, label) in entries(cfg) {
        let value = value.trim();
        let mode = if key == "hotkey" { match value {
            "DoubleCtrl" => 1, "DoubleAlt" => 2, "DoubleShift" => 3, _ => 0,
        }} else { 0 };
        let parsed = if value.is_empty() || mode != 0 { Ok(None) } else {
            Shortcut::from_str(value).map(Some).map_err(|e| e.to_string())
        };
        let result = parsed.and_then(|shortcut| {
            if mode != 0 {
                hook::installation_status()?;
            }
            if let Some(shortcut) = shortcut {
                if let Some(other) = requested.insert(shortcut, label) {
                    return Err(format!("与{other}快捷键冲突"));
                }
                if registrations.active.get(key) == Some(&shortcut) { return Ok(()); }
                if let Some((other_key, _)) = registrations.active.iter().find(|(k, s)| **k != key && **s == shortcut) {
                    return Err(format!("与当前生效的快捷键 {other_key} 冲突"));
                }
                gs.on_shortcut(shortcut, move |app, _, ev| {
                    if ev.state == ShortcutState::Pressed { dispatch(app, action); }
                }).map_err(|e| e.to_string())?;
                if let Some(old) = registrations.active.get(key).copied() {
                    if let Err(e) = gs.unregister(old) {
                        let rollback = gs.unregister(shortcut).err();
                        return Err(format!("无法注销原快捷键: {e}{}", rollback.map(|e| format!("；撤销新快捷键失败: {e}")).unwrap_or_default()));
                    }
                }
                registrations.active.insert(key, shortcut);
            } else if let Some(old) = registrations.active.get(key).copied() {
                gs.unregister(old).map_err(|e| e.to_string())?;
                registrations.active.remove(key);
            }
            if key == "hotkey" { hook::set_mode(mode); }
            Ok(())
        });
        let (state, error) = match result {
            Ok(()) => (if value.is_empty() { "disabled" } else { "registered" }, None),
            Err(error) => {
                let message = format!("{label}快捷键 {value} 注册失败: {error}");
                errors.push(message.clone());
                ("error", Some(message))
            }
        };
        statuses.push(HotkeyStatus { key: key.into(), value: value.into(), state: state.into(), error });
    }
    registrations.statuses = statuses;
    errors
}

pub fn dispatch(app: &AppHandle, action: &str) {
    match action {
        "translate" => {
            let app = app.clone();
            std::thread::spawn(move || match input::copy_selection() {
                Ok(text) => window::show(&app, "translate", Some(text)),
                Err(input::SelectionCopyError::NoSelection) => window::show(&app, "translate", None),
                Err(input::SelectionCopyError::Busy) => {}
                Err(err) => {
                    crate::capture_toast::show(
                        &app,
                        "warn",
                        "无法翻译选中文本",
                        err.message(),
                        4200,
                        vec![],
                        crate::capture_toast::ToastContext::default(),
                    );
                }
            });
        }
        "capture"
        | "ocr"
        | "capture-translate"
        | "capture-scroll"
        | "capture-gif"
        | "capture-color"
        | "pin-clipboard"
        | "pin-restore" => {
            let app = app.clone();
            let action = action.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                let result = match action.as_str() {
                    "pin-clipboard" => crate::pin::pin_from_clipboard(app.clone()).map(|_| ()),
                    "pin-restore" => crate::pin::pin_restore_last(app.clone()).map(|_| ()),
                    "capture-translate" => crate::screenshot::start_capture(&app, "translate"),
                    "capture-scroll" => crate::screenshot::start_capture(&app, "scroll"),
                    "capture-gif" => crate::capture_live::handle_gif_hotkey(&app),
                    "capture-color" => crate::screenshot::start_capture(&app, "color"),
                    intent => crate::screenshot::start_capture(&app, intent),
                };
                if let Err(error) = result {
                    crate::capture_toast::show(
                        &app,
                        "warn",
                        "无法执行操作",
                        error,
                        4200,
                        vec![],
                        crate::capture_toast::ToastContext::default(),
                    );
                }
            });
        }
        mode => window::toggle(app, mode),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_shortcuts_use_comparable_normalized_identities() {
        let first = Shortcut::from_str("Ctrl+Alt+A").unwrap();
        let reordered = Shortcut::from_str("Alt+Ctrl+A").unwrap();
        assert_eq!(first, reordered);
        assert!(Shortcut::from_str("Ctrl+NotAKey").is_err());
        for key in ["Ctrl+Delete", "Ctrl+Backspace", "Ctrl+Tab"] {
            assert!(Shortcut::from_str(key).is_ok(), "cannot parse {key}");
        }
    }

    #[test]
    fn default_shortcuts_have_no_duplicates() {
        let cfg = config::Config::default();
        let mut seen = std::collections::HashSet::new();
        for (key, value, _, _) in entries(&cfg) {
            if value.is_empty() || (key == "hotkey" && value.starts_with("Double")) {
                continue;
            }
            assert!(seen.insert(Shortcut::from_str(value).unwrap()), "duplicate default: {key}");
        }
    }
}
