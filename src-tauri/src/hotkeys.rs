//! Applies hotkey configuration: double-tap modifiers via the keyboard hook,
//! regular accelerators via tauri-plugin-global-shortcut.
use crate::{config, hook, input, window};
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub fn apply(app: &AppHandle) -> Vec<String> {
    let cfg = config::get();
    let mut errors = vec![];
    let mode = match cfg.hotkey.as_str() {
        "DoubleCtrl" => 1,
        "DoubleAlt" => 2,
        "DoubleShift" => 3,
        _ => 0,
    };
    hook::set_mode(mode);

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let mut reg = |acc: &str, action: &'static str, label: &str| {
        let acc = acc.trim();
        if acc.is_empty() {
            return;
        }
        let res = gs.on_shortcut(acc, move |app, _sc, ev| {
            if ev.state == ShortcutState::Pressed {
                dispatch(app, action);
            }
        });
        if let Err(e) = res {
            errors.push(format!("{label}快捷键 {acc} 注册失败: {e}"));
        }
    };
    if mode == 0 {
        reg(&cfg.hotkey, "search", "主");
    }
    reg(&cfg.clipboard_hotkey, "clipboard", "剪贴板");
    reg(&cfg.translate_hotkey, "translate", "翻译");
    reg(&cfg.screenshot_hotkey, "capture", "截图");
    reg(&cfg.screenshot_ocr_hotkey, "ocr", "截图 OCR");
    reg(&cfg.screenshot_translate_hotkey, "capture-translate", "截图翻译");
    reg(&cfg.screenshot_gif_hotkey, "capture-gif", "录制 GIF");
    reg(&cfg.color_picker_hotkey, "capture-color", "屏幕取色器");
    reg(&cfg.pin_hotkey, "pin-clipboard", "剪贴板贴图");
    errors
}

pub fn dispatch(app: &AppHandle, action: &str) {
    match action {
        "translate" => {
            let app = app.clone();
            std::thread::spawn(move || {
                let text = input::copy_selection();
                window::show(&app, "translate", text);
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
                        None,
                        None,
                    );
                }
            });
        }
        mode => window::toggle(app, mode),
    }
}
