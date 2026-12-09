//! Launcher & popup window management and Windows 11 DWM solid matte styling.
use crate::{config, input, paths, tray};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    ffi::c_void,
    sync::atomic::{AtomicBool, AtomicI64, AtomicIsize, Ordering},
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMSBT_NONE, DWMWA_BORDER_COLOR, DWMWA_SYSTEMBACKDROP_TYPE,
    DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DWMWCP_ROUNDSMALL,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

const MAIN_W: f64 = 840.0;
const MAIN_H: f64 = 540.0;
const MAIN_MIN_H: f64 = 260.0;
const CLIP_W: f64 = 388.0;
const CLIP_H: f64 = 560.0;
const TR_W: f64 = 440.0;
const TR_INIT_H: f64 = 192.0;
const BLUR_GRACE_MS: i64 = 550;

static PREV: AtomicIsize = AtomicIsize::new(0);
static DARK: AtomicBool = AtomicBool::new(false);
static THEME_SKIN: Mutex<String> = Mutex::new(String::new());
static MODE: Mutex<String> = Mutex::new(String::new());
static LAST_MAIN_H: AtomicI64 = AtomicI64::new(540);

static PINNED_MAIN: AtomicBool = AtomicBool::new(false);
static PINNED_CLIP: AtomicBool = AtomicBool::new(false);
static PINNED_TR: AtomicBool = AtomicBool::new(false);

static SHOWN_MAIN: AtomicI64 = AtomicI64::new(0);
static SHOWN_CLIP: AtomicI64 = AtomicI64::new(0);
static SHOWN_TR: AtomicI64 = AtomicI64::new(0);
static PENDING_SETTINGS_TAB: Mutex<Option<&'static str>> = Mutex::new(None);

fn pin_flag(label: &str) -> &'static AtomicBool {
    match label {
        "clipboard" => &PINNED_CLIP,
        "translate" => &PINNED_TR,
        _ => &PINNED_MAIN,
    }
}

fn shown_stamp(label: &str) -> &'static AtomicI64 {
    match label {
        "clipboard" => &SHOWN_CLIP,
        "translate" => &SHOWN_TR,
        _ => &SHOWN_MAIN,
    }
}

pub fn is_own_hwnd(app: &AppHandle, hwnd: isize) -> bool {
    hwnd != 0 && app.webview_windows().values().any(|w| {
        w.hwnd().is_ok_and(|handle| handle.0 as isize == hwnd)
    })
}

fn capture_prev_window(app: &AppHandle) {
    let fg = input::foreground_hwnd();
    if fg != 0 && !is_own_hwnd(app, fg) {
        PREV.store(fg, Ordering::SeqCst);
    }
}

fn theme_is_dark(theme: &str) -> bool {
    match theme {
        "dark" | "nord" | "espresso" | "pixel-dark" => true,
        "light" | "hardware" | "paper" | "mint" | "pixel-light" => false,
        _ => system_apps_is_dark(),
    }
}

fn resolved_skin(theme: &str, dark: bool) -> &'static str {
    match theme {
        "hardware" | "paper" => "hardware",
        "light" | "mint" | "pixel-light" => "light",
        "dark" | "nord" | "espresso" | "pixel-dark" => "dark",
        _ => {
            if dark {
                "dark"
            } else {
                "light"
            }
        }
    }
}

/// Applies native Windows 11 corner preference (crisp small-radius for hardware skin, standard round otherwise),
/// solid backdrop, dark mode hint, and theme-matched 1px hardware border.
pub fn style_window_skin(win: &tauri::WebviewWindow, dark: bool, skin: &str) {
    let Ok(raw) = win.hwnd() else {
        return;
    };
    let hwnd = HWND(raw.0 as *mut c_void);
    let is_hardware = skin == "hardware" || skin == "dark";
    // 0x00BBGGRR
    let border_color: u32 = match skin {
        "hardware" => 0x00B1_B9BE, // #BEB9B1 Retro Keycap Skirt Edge (Icon 56)
        _ if dark => 0x0045_3935,  // #353945 Retro Charcoal outer stroke
        _ => 0x00DF_D3CD,          // #CDD3DF Daylight Precision hairline
    };
    unsafe {
        let corner = if is_hardware {
            DWMWCP_ROUNDSMALL
        } else {
            DWMWCP_ROUND
        };
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const _ as *const c_void,
            std::mem::size_of_val(&corner) as u32,
        );
        let dark_val: u32 = if dark { 1 } else { 0 };
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark_val as *const _ as *const c_void,
            std::mem::size_of_val(&dark_val) as u32,
        );
        let backdrop = DWMSBT_NONE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE,
            &backdrop as *const _ as *const c_void,
            std::mem::size_of_val(&backdrop) as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &border_color as *const _ as *const c_void,
            std::mem::size_of_val(&border_color) as u32,
        );
    }
}

pub fn style_window(win: &tauri::WebviewWindow, dark: bool) {
    let skin = THEME_SKIN.lock().clone();
    style_window_skin(win, dark, resolved_skin(&skin, dark));
}

fn read_personalize_light(value: &windows::core::PCWSTR) -> Option<bool> {
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            *value,
            RRF_RT_REG_DWORD,
            None,
            Some(&mut data as *mut u32 as *mut c_void),
            Some(&mut size),
        )
    };
    if status.0 == 0 {
        Some(data != 0)
    } else {
        None
    }
}

pub fn system_taskbar_is_dark() -> bool {
    !read_personalize_light(&w!("SystemUsesLightTheme")).unwrap_or(false)
}

pub fn system_apps_is_dark() -> bool {
    !read_personalize_light(&w!("AppsUseLightTheme")).unwrap_or(false)
}

pub fn tray_is_dark() -> bool {
    system_taskbar_is_dark()
}

pub fn init_appearance(app: &AppHandle) {
    let theme = config::get().theme;
    let dark = theme_is_dark(&theme);
    let skin = resolved_skin(&theme, dark);
    DARK.store(dark, Ordering::SeqCst);
    *THEME_SKIN.lock() = skin.to_string();
    for label in ["main", "clipboard", "translate", "settings"] {
        if let Some(win) = app.get_webview_window(label) {
            style_window_skin(&win, dark, skin);
        }
    }
}

pub fn is_dark() -> bool {
    DARK.load(Ordering::SeqCst)
}

pub fn set_theme(app: &AppHandle, dark: bool, skin: Option<&str>) {
    let cfg_theme = config::get().theme;
    let resolved = resolved_skin(skin.unwrap_or(&cfg_theme), dark);
    DARK.store(dark, Ordering::SeqCst);
    *THEME_SKIN.lock() = resolved.to_string();
    for (label, win) in app.webview_windows() {
        if label != "screenshot" {
            style_window_skin(&win, dark, resolved);
        }
    }
    tray::update_icon(app, system_taskbar_is_dark());
}

pub fn set_mode(mode: &str) {
    *MODE.lock() = mode.to_string();
}

/// Adjusts the main launcher window height while keeping its top-left anchor fixed.
pub fn resize_main_height(app: &AppHandle, height: f64) {
    let clamped = height.clamp(MAIN_MIN_H, MAIN_H).round() as i64;
    if LAST_MAIN_H.swap(clamped, Ordering::SeqCst) == clamped {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_size(LogicalSize::new(MAIN_W, clamped as f64));
    }
}

#[derive(Clone, Serialize)]
struct ShowPayload {
    mode: String,
    text: Option<String>,
}

#[derive(Clone, Serialize)]
struct ClipShowPayload {
    query: Option<String>,
}

#[derive(Clone, Serialize)]
struct TranslateShowPayload {
    text: Option<String>,
}

fn focus_win(app: &AppHandle, win: &tauri::WebviewWindow, label: &'static str) {
    let ours = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    shown_stamp(label).store(paths::now_ms(), Ordering::SeqCst);
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.run_on_main_thread(move || {
        shown_stamp(label).store(paths::now_ms(), Ordering::SeqCst);
        input::force_foreground(ours);
    });
}

pub fn show_clipboard(app: &AppHandle, query: Option<String>) {
    capture_prev_window(app);
    hide_label(app, "main");
    let Some(win) = app.get_webview_window("clipboard") else {
        return;
    };
    if !win.is_visible().unwrap_or(false) {
        let _ = win.set_size(LogicalSize::new(CLIP_W, CLIP_H));
        position_near_cursor(app, &win, CLIP_W, CLIP_H, false);
    }
    focus_win(app, &win, "clipboard");
    let _ = app.emit_to("clipboard", "clipboard-show", ClipShowPayload { query });
}

pub fn show_translate(app: &AppHandle, text: Option<String>, _expand: Option<bool>) {
    capture_prev_window(app);
    hide_label(app, "main");
    let Some(win) = app.get_webview_window("translate") else {
        return;
    };
    let clean = text.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });
    let was_visible = win.is_visible().unwrap_or(false);
    if !was_visible || !PINNED_TR.load(Ordering::SeqCst) {
        let _ = win.set_size(LogicalSize::new(TR_W, TR_INIT_H));
        position_near_cursor(app, &win, TR_W, TR_INIT_H, true);
    }
    focus_win(app, &win, "translate");
    let _ = app.emit_to("translate", "translate-show", TranslateShowPayload { text: clean });
}

/// Opens the main launcher window directly in the given mode (including inline
/// `clipboard`), routing `translate` to the sole standalone popup.
pub fn show_main(app: &AppHandle, mode: &str, text: Option<String>) {
    if mode == "translate" {
        show_translate(app, text, None);
        return;
    }
    capture_prev_window(app);
    hide_label(app, "clipboard");
    hide_label(app, "translate");
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if !win.is_visible().unwrap_or(false) {
        position_main(app, &win);
    }
    *MODE.lock() = mode.to_string();
    focus_win(app, &win, "main");
    let _ = app.emit_to(
        "main",
        "launcher-show",
        ShowPayload {
            mode: mode.into(),
            text,
        },
    );
}

pub fn show(app: &AppHandle, mode: &str, text: Option<String>) {
    match mode {
        "clipboard" => {
            show_clipboard(app, text);
            return;
        }
        "translate" => {
            show_translate(app, text, None);
            return;
        }
        _ => {}
    }
    show_main(app, mode, text);
}

pub fn toggle(app: &AppHandle, mode: &str) {
    match mode {
        "clipboard" => {
            if let Some(win) = app.get_webview_window("clipboard") {
                if win.is_visible().unwrap_or(false) {
                    let _ = win.hide();
                    return;
                }
            }
            show_clipboard(app, None);
        }
        "translate" => {
            if let Some(win) = app.get_webview_window("translate") {
                if win.is_visible().unwrap_or(false) {
                    let _ = win.hide();
                    return;
                }
            }
            show_translate(app, None, Some(true));
        }
        _ => {
            if let Some(win) = app.get_webview_window("main") {
                let visible = win.is_visible().unwrap_or(false);
                if visible && *MODE.lock() == mode {
                    let _ = win.hide();
                    return;
                }
            }
            show(app, mode, None);
        }
    }
}

pub fn hide_label(app: &AppHandle, label: &str) {
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.hide();
    }
}

pub fn hide(app: &AppHandle) {
    hide_label(app, "main");
}

pub fn on_blur_window(app: &AppHandle, label: &str) {
    if pin_flag(label).load(Ordering::SeqCst) {
        return;
    }
    if paths::now_ms() - shown_stamp(label).load(Ordering::SeqCst) < BLUR_GRACE_MS {
        return;
    }
    hide_label(app, label);
}

pub fn set_pinned_window(label: &str, p: bool) {
    pin_flag(label).store(p, Ordering::SeqCst);
}

/// Dynamically adjusts popup window size while keeping the top edge pinned,
/// nudging upward only if the new bottom would clip below the monitor work area.
pub fn resize_popup(app: &AppHandle, label: &str, width: f64, height: f64) {
    let Some(win) = app.get_webview_window(label) else {
        return;
    };
    let w = width.clamp(320.0, 640.0);
    let h = height.clamp(160.0, 620.0);
    let _ = win.set_size(LogicalSize::new(w, h));
    let Ok(pos) = win.outer_position() else {
        return;
    };
    let Ok(Some(mon)) = win.current_monitor().or_else(|_| {
        app.cursor_position()
            .and_then(|c| app.monitor_from_point(c.x, c.y))
    }) else {
        return;
    };
    let (mp, ms, scale) = (mon.position(), mon.size(), mon.scale_factor());
    let margin = (10.0 * scale) as i32;
    let taskbar_margin = (52.0 * scale) as i32;
    let w_px = (w * scale).round() as i32;
    let h_px = (h * scale).round() as i32;
    let max_x = mp.x + (ms.width as i32 - w_px - margin).max(margin);
    let max_y = mp.y + (ms.height as i32 - h_px - taskbar_margin).max(margin);
    let nx = pos.x.clamp(mp.x + margin, max_x);
    let ny = pos.y.clamp(mp.y + margin, max_y);
    if nx != pos.x || ny != pos.y {
        let _ = win.set_position(PhysicalPosition::new(nx, ny));
    }
}

fn position_main(app: &AppHandle, win: &tauri::WebviewWindow) {
    let Ok(cursor) = app.cursor_position() else {
        return;
    };
    let Ok(Some(mon)) = app.monitor_from_point(cursor.x, cursor.y) else {
        return;
    };
    let (mp, ms, scale) = (mon.position(), mon.size(), mon.scale_factor());
    let w = (MAIN_W * scale) as i32;
    let h = (MAIN_H * scale) as i32;
    let taskbar_margin = (52.0 * scale) as i32;
    let max_x = mp.x + (ms.width as i32 - w).max(0);
    let max_y = mp.y + (ms.height as i32 - h - taskbar_margin).max(0);
    let x = (mp.x + (ms.width as i32 - w) / 2).clamp(mp.x, max_x);
    let y = (mp.y + (ms.height as f64 * 0.18) as i32).clamp(mp.y, max_y);
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

/// Positions compact popups near the cursor, automatically clamping inside monitor work area.
/// When `below_cursor` is true (selection translate), anchors cleanly below cursor and flips above if near bottom.
fn position_near_cursor(
    app: &AppHandle,
    win: &tauri::WebviewWindow,
    w_log: f64,
    h_log: f64,
    below_cursor: bool,
) {
    let Ok(cursor) = app.cursor_position() else {
        return;
    };
    let Ok(Some(mon)) = app.monitor_from_point(cursor.x, cursor.y) else {
        return;
    };
    let (mp, ms, scale) = (mon.position(), mon.size(), mon.scale_factor());
    let w = (w_log * scale).round() as i32;
    let h = (h_log * scale).round() as i32;
    let margin = (12.0 * scale) as i32;
    let taskbar_margin = (52.0 * scale) as i32;
    let min_x = mp.x + margin;
    let min_y = mp.y + margin;
    let max_x = (mp.x + ms.width as i32 - w - margin).max(min_x);
    let max_y = (mp.y + ms.height as i32 - h - taskbar_margin).max(min_y);

    let (cx, cy) = (cursor.x.round() as i32, cursor.y.round() as i32);
    let (raw_x, raw_y) = if below_cursor {
        let gap = (18.0 * scale) as i32;
        let x = cx - w / 3;
        let below_y = cy + gap;
        let y = if below_y + h <= mp.y + ms.height as i32 - taskbar_margin {
            below_y
        } else {
            cy - h - gap
        };
        (x, y)
    } else {
        let gap = (14.0 * scale) as i32;
        let right_x = cx + gap;
        let x = if right_x + w <= mp.x + ms.width as i32 - margin {
            right_x
        } else {
            cx - w - gap
        };
        let y = cy - (56.0 * scale) as i32;
        (x, y)
    };

    let x = raw_x.clamp(min_x, max_x);
    let y = raw_y.clamp(min_y, max_y);
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

/// Re-activates the previous external window and sends Ctrl+V.
/// Keeps the calling popup open if that popup is pinned.
/// Must be called off the main thread.
pub fn paste_from_window(app: &AppHandle, source_label: &str) {
    let keep_open = matches!(source_label, "clipboard" | "translate")
        && pin_flag(source_label).load(Ordering::SeqCst);
    if !keep_open {
        hide_label(app, source_label);
        std::thread::sleep(Duration::from_millis(55));
    }
    input::activate_window(PREV.load(Ordering::SeqCst));
    std::thread::sleep(Duration::from_millis(115));
    input::send_ctrl_combo(0x56);
}

/// Hides the main launcher, re-activates the previous window and sends Ctrl+V.
pub fn paste_to_prev(app: &AppHandle) {
    paste_from_window(app, "main");
}

fn valid_settings_tab(tab: Option<&str>) -> Option<&'static str> {
    match tab? {
        "general" | "appearance" => Some("general"),
        "hotkeys" => Some("hotkeys"),
        "search" | "files" | "websearch" | "bookmarks" | "terminal" => Some("search"),
        "clipboard" | "snippets" | "extensions" => Some("clipboard"),
        "translate" | "ocr" => Some("translate"),
        "capture" | "screenshot" | "gif" => Some("capture"),
        "about" => Some("about"),
        _ => None,
    }
}

pub fn take_settings_tab() -> Option<&'static str> {
    PENDING_SETTINGS_TAB.lock().take()
}

pub fn open_settings(app: &AppHandle, tab: Option<&str>) {
    let target_tab = valid_settings_tab(tab);
    hide_label(app, "main");
    if let Some(w) = app.get_webview_window("settings") {
        *PENDING_SETTINGS_TAB.lock() = None;
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if let Some(t) = target_tab {
            let _ = w.emit("settings-tab", t);
        }
        return;
    }
    *PENDING_SETTINGS_TAB.lock() = target_tab;
    let res = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl 设置")
        .inner_size(900.0, 650.0)
        .min_inner_size(740.0, 520.0)
        .visible(false)
        .center()
        .build();
    match res {
        Ok(w) => {
            let dark = DARK.load(Ordering::SeqCst);
            style_window(&w, dark);
            let _ = w.show();
            let _ = w.set_focus();
        }
        Err(e) => {
            *PENDING_SETTINGS_TAB.lock() = None;
            eprintln!("failed to open settings: {e}");
        }
    }
}

/// Opens settings from a non-async context (tray, etc.) without blocking the event loop.
pub fn spawn_settings(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || open_settings(&app, None));
}

#[cfg(test)]
mod tests {
    use super::valid_settings_tab;

    #[test]
    fn settings_tab_routing_accepts_categorized_and_legacy_ids() {
        for id in [
            "general",
            "hotkeys",
            "search",
            "clipboard",
            "translate",
            "capture",
            "about",
        ] {
            assert_eq!(valid_settings_tab(Some(id)), Some(id));
        }
        assert_eq!(valid_settings_tab(Some("appearance")), Some("general"));
        assert_eq!(valid_settings_tab(Some("files")), Some("search"));
        assert_eq!(valid_settings_tab(Some("websearch")), Some("search"));
        assert_eq!(valid_settings_tab(Some("bookmarks")), Some("search"));
        assert_eq!(valid_settings_tab(Some("terminal")), Some("search"));
        assert_eq!(valid_settings_tab(Some("snippets")), Some("clipboard"));
        assert_eq!(valid_settings_tab(Some("extensions")), Some("clipboard"));
        assert_eq!(valid_settings_tab(Some("ocr")), Some("translate"));
        assert_eq!(valid_settings_tab(Some("screenshot")), Some("capture"));
        assert_eq!(valid_settings_tab(Some("gif")), Some("capture"));
        assert_eq!(valid_settings_tab(Some("unknown")), None);
        assert_eq!(valid_settings_tab(None), None);
    }
}
