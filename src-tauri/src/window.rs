//! Launcher & popup window management and Windows 11 DWM solid matte / native acrylic styling.
use crate::{config, input, paths, tray};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    ffi::c_void,
    sync::{atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering}, mpsc, OnceLock},
    time::Duration,
};
use tauri::{
    window::Color, AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl,
    WebviewWindowBuilder,
};
use windows::core::{s, w};
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMSBT_NONE, DWMSBT_TRANSIENTWINDOW, DWMWA_BORDER_COLOR,
    DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
    DWMWCP_ROUND, DWMWCP_ROUNDSMALL,
};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, GetWindowThreadProcessId, IsWindow, IsWindowVisible,
    PostThreadMessageW, TranslateMessage, EVENT_SYSTEM_FOREGROUND, MSG, WM_APP, WINEVENT_OUTOFCONTEXT,
};

const MAIN_W: f64 = 680.0;
const MAIN_H: f64 = 520.0;
const MAIN_MIN_H: f64 = 54.0;
const MAIN_COMPACT_LIGHT_H: f64 = 54.0;
const MAIN_COMPACT_HARDWARE_H: f64 = 58.0;
const CLIP_W: f64 = 388.0;
const CLIP_H: f64 = 560.0;
const TR_W: f64 = 496.0;
const TR_INIT_H: f64 = 192.0;
const BLUR_GRACE_MS: i64 = 550;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Destination {
    hwnd: isize,
    process_id: u32,
}

/// How an own-process window takes part in choosing where to paste.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OwnRole {
    /// Launcher popups (main, clipboard, translate): they paste into the window before them.
    Popup,
    /// The settings window: its inputs can receive a paste.
    Settings,
    /// Any other webview window of ours (pins, capture tools): never a paste target.
    Other,
    /// Not a webview window of ours (tray menu, tooltip): transient, keeps the target.
    Unknown,
}

static PREV: Mutex<Option<Destination>> = Mutex::new(None);
static WINDOW_ROLES: Mutex<Vec<(isize, OwnRole)>> = Mutex::new(Vec::new());
/// Whether the settings window last lost focus with an editable field focused.
static SETTINGS_EDITABLE: AtomicBool = AtomicBool::new(false);
static FOREGROUND_TRACKING: AtomicBool = AtomicBool::new(false);
static TRACKER_THREAD: AtomicU32 = AtomicU32::new(0);
static TRACKER_REQUESTS: OnceLock<mpsc::Sender<mpsc::SyncSender<Option<Destination>>>> = OnceLock::new();
const TRACKER_SNAPSHOT: u32 = WM_APP + 1;
static DARK: AtomicBool = AtomicBool::new(false);
static THEME_SKIN: Mutex<String> = Mutex::new(String::new());
static MODE: Mutex<String> = Mutex::new(String::new());
static LAST_MAIN_H: AtomicI64 = AtomicI64::new(520);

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

fn role_for_label(label: &str) -> OwnRole {
    match label {
        "main" | "clipboard" | "translate" => OwnRole::Popup,
        "settings" => OwnRole::Settings,
        _ => OwnRole::Other,
    }
}

/// Snapshots our webview windows' handles so the hook thread can classify them without Tauri calls.
fn refresh_window_roles(app: &AppHandle) {
    let roles = app.webview_windows().iter()
        .filter_map(|(label, w)| w.hwnd().ok().map(|h| (h.0 as isize, role_for_label(label))))
        .collect();
    *WINDOW_ROLES.lock() = roles;
}

fn own_role(hwnd: isize) -> OwnRole {
    WINDOW_ROLES.lock().iter().find(|(h, _)| *h == hwnd).map_or(OwnRole::Unknown, |(_, r)| *r)
}

fn observe_destination(previous: Option<Destination>, hwnd: isize, process_id: u32, own_process: u32, role: OwnRole) -> Option<Destination> {
    if hwnd == 0 || process_id == 0 {
        None
    } else if process_id != own_process {
        Some(Destination { hwnd, process_id })
    } else {
        match role {
            OwnRole::Popup | OwnRole::Unknown => previous,
            OwnRole::Settings => Some(Destination { hwnd, process_id }),
            OwnRole::Other => None,
        }
    }
}

fn observe_foreground(hwnd: isize) {
    let mut process_id = 0;
    if hwnd != 0 {
        unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut c_void), Some(&mut process_id)); }
    }
    let own_process = std::process::id();
    let role = if process_id == own_process { own_role(hwnd) } else { OwnRole::Unknown };
    let mut prev = PREV.lock();
    *prev = observe_destination(*prev, hwnd, process_id, own_process, role);
}

/// Reported by the settings page when it loses focus.
pub fn set_settings_editable(editable: bool) {
    SETTINGS_EDITABLE.store(editable, Ordering::SeqCst);
}

unsafe extern "system" fn foreground_changed(
    _: HWINEVENTHOOK, _: u32, hwnd: HWND, _: i32, _: i32, _: u32, _: u32,
) {
    observe_foreground(hwnd.0 as isize);
}

/// Listen out of process: this does not inject code into other applications.
pub fn start_foreground_tracking() {
    let (tx, rx) = mpsc::sync_channel(1);
    let (requests, request_rx) = mpsc::channel::<mpsc::SyncSender<Option<Destination>>>();
    let _ = TRACKER_REQUESTS.set(requests);
    std::thread::spawn(move || unsafe {
        let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None,
            Some(foreground_changed), 0, 0, WINEVENT_OUTOFCONTEXT);
        if hook.0.is_null() {
            let _ = tx.send(false);
            return;
        }
        TRACKER_THREAD.store(GetCurrentThreadId(), Ordering::SeqCst);
        FOREGROUND_TRACKING.store(true, Ordering::SeqCst);
        observe_foreground(input::foreground_hwnd());
        let _ = tx.send(true);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            if msg.message == TRACKER_SNAPSHOT {
                // A failed post or timeout can leave a disconnected request in front.
                while let Ok(reply) = request_rx.try_recv() {
                    if reply.send(*PREV.lock()).is_ok() { break; }
                }
            } else {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        FOREGROUND_TRACKING.store(false, Ordering::SeqCst);
    });
    if !rx.recv().unwrap_or(false) {
        eprintln!("无法跟踪前台窗口，粘贴将不可用");
    }
}

fn recent_destination() -> Option<Destination> {
    if !FOREGROUND_TRACKING.load(Ordering::SeqCst) {
        return None;
    }
    let (reply, response) = mpsc::sync_channel(1);
    TRACKER_REQUESTS.get()?.send(reply).ok()?;
    unsafe {
        PostThreadMessageW(TRACKER_THREAD.load(Ordering::SeqCst), TRACKER_SNAPSHOT, WPARAM(0), LPARAM(0)).ok()?;
    }
    response.recv_timeout(Duration::from_millis(250)).ok().flatten()
}

fn capture_prev_window(app: &AppHandle) {
    refresh_window_roles(app);
    let fg = input::foreground_hwnd();
    if fg != 0 {
        observe_foreground(fg);
    }
}

#[repr(C)]
struct DwmMargins {
    left: i32,
    right: i32,
    top: i32,
    bottom: i32,
}

#[link(name = "dwmapi")]
extern "system" {
    fn DwmExtendFrameIntoClientArea(hwnd: HWND, margins: *const DwmMargins) -> i32;
}

#[repr(C)]
struct AccentPolicy {
    accent_state: u32,
    accent_flags: u32,
    gradient_color: u32,
    animation_id: u32,
}

#[repr(C)]
struct WindowCompositionAttribData {
    attrib: u32,
    pv_data: *mut c_void,
    cb_data: usize,
}

/// Applies deep Gaussian acrylic blur via `SetWindowCompositionAttribute` (works even when
/// Windows global `EnableTransparency` is off, where `DWMSBT_TRANSIENTWINDOW` goes opaque).
unsafe fn set_swca_acrylic(hwnd: HWND, enable: bool, dark: bool) -> bool {
    type SetWcaFn = unsafe extern "system" fn(HWND, *mut WindowCompositionAttribData) -> i32;
    static FN: OnceLock<Option<SetWcaFn>> = OnceLock::new();
    let Some(func) = *FN.get_or_init(|| {
        let user32 = LoadLibraryW(w!("user32.dll")).ok()?;
        let proc = GetProcAddress(user32, s!("SetWindowCompositionAttribute"))?;
        Some(std::mem::transmute::<unsafe extern "system" fn() -> isize, SetWcaFn>(proc))
    }) else {
        return false;
    };
    // Alpha=1 triggers full 30px+ DWM acrylic Gaussian blur while letting CSS own the milky tint.
    let mut policy = AccentPolicy {
        accent_state: if enable { 4 } else { 0 }, // 4 = ACCENT_ENABLE_ACRYLICBLURBEHIND
        accent_flags: if enable { 2 } else { 0 },
        gradient_color: if dark { 0x011B_1718 } else { 0x01EC_F2F6 },
        animation_id: 0,
    };
    let mut data = WindowCompositionAttribData {
        attrib: 0x13, // WCA_ACCENT_POLICY
        pv_data: &mut policy as *mut _ as *mut c_void,
        cb_data: std::mem::size_of_val(&policy),
    };
    func(hwnd, &mut data) != 0
}

fn theme_is_dark(theme: &str) -> bool {
    match theme {
        "dark" | "pro-dark" | "glass-dark" | "nord" | "espresso" | "pixel-dark" => true,
        "system" | "system-hardware" | "system-glass" => system_apps_is_dark(),
        _ => false,
    }
}

fn resolved_skin(theme: &str, dark: bool) -> &'static str {
    match theme {
        "light" | "mint" | "pixel-light" => "light",
        "dark" | "nord" | "espresso" | "pixel-dark" => "dark",
        "glass-light" | "glass" => "glass-light",
        "glass-dark" => "glass-dark",
        "pro-dark" => "pro-dark",
        "system-hardware" if dark => "dark",
        "system-hardware" => "hardware",
        "system-glass" if dark => "glass-dark",
        "system-glass" => "glass-light",
        "system" if dark => "pro-dark",
        "system" => "light",
        _ => "hardware",
    }
}

/// Only floating launcher/popup/settings surfaces use desktop-through DWM acrylic;
/// image pins (`WS_EX_LAYERED` opacity) and capture editors keep opaque pixel canvases.
fn supports_glass_backdrop(label: &str) -> bool {
    matches!(
        label,
        "main" | "clipboard" | "translate" | "settings" | "capture-bar" | "capture-toast" | "pin-bar"
    )
}

fn skin_fallback_bg(skin: &str) -> Color {
    match skin {
        "glass-light" => Color(246, 242, 236, 255), // #F6F2EC
        "glass-dark" => Color(24, 23, 27, 255),     // #18171B
        "light" => Color(223, 238, 250, 255),       // #DFEEFA
        "pro-dark" => Color(23, 29, 39, 255),      // #171D27
        "dark" => Color(23, 24, 27, 255),           // #17181B
        _ => Color(243, 239, 232, 255),             // #F3EFE8
    }
}

/// Applies native Windows 11 corner preference, desktop-through acrylic/blur backdrop,
/// dark mode hint, theme-matched 1px border, and WebView2 alpha composition.
pub fn style_window_skin(win: &tauri::WebviewWindow, dark: bool, skin: &str) {
    let Ok(raw) = win.hwnd() else {
        return;
    };
    let hwnd = HWND(raw.0);
    let is_hardware = skin == "hardware" || skin == "dark";
    let is_glass = skin == "glass-light" || skin == "glass-dark";
    let want_glass_backdrop = is_glass && supports_glass_backdrop(win.label());
    let mut backdrop_active = false;
    let mut native_acrylic = false;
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
        let _ = set_swca_acrylic(hwnd, false, dark);
        if want_glass_backdrop {
            let margins = DwmMargins {
                left: -1,
                right: -1,
                top: -1,
                bottom: -1,
            };
            let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
            if system_transparency_enabled() {
                let backdrop = DWMSBT_TRANSIENTWINDOW;
                native_acrylic = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_SYSTEMBACKDROP_TYPE,
                    &backdrop as *const _ as *const c_void,
                    std::mem::size_of_val(&backdrop) as u32,
                )
                .is_ok();
                backdrop_active = native_acrylic;
            }
            if !backdrop_active {
                let backdrop = DWMSBT_NONE;
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_SYSTEMBACKDROP_TYPE,
                    &backdrop as *const _ as *const c_void,
                    std::mem::size_of_val(&backdrop) as u32,
                );
                backdrop_active = set_swca_acrylic(hwnd, true, dark);
            }
        }
        if !backdrop_active {
            let backdrop = DWMSBT_NONE;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE,
                &backdrop as *const _ as *const c_void,
                std::mem::size_of_val(&backdrop) as u32,
            );
            let margins = DwmMargins {
                left: 0,
                right: 0,
                top: 0,
                bottom: 0,
            };
            let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
        }
        // 0x00BBGGRR (or 0xFFFFFFFF = DWMWA_COLOR_DEFAULT native translucent glass border)
        let border_color: u32 = if native_acrylic {
            0xFFFF_FFFF
        } else {
            match skin {
                "hardware" => 0x00B1_B9BE,    // #BEB9B1 Retro Keycap Skirt Edge (Icon 56)
                "glass-light" => 0x00F4_F1EE, // #EEF1F4 Soft frost white rim
                "glass-dark" => 0x003C_3632,  // #32363C Soft smoky rim
                "pro-dark" => 0x0053_4133,
                "light" => 0x00E2_D2C5,
                _ if dark => 0x0045_3935,     // #353945 Retro Charcoal outer stroke
                _ => 0x00DF_D3CD,             // #CDD3DF Daylight Precision hairline
            }
        };
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &border_color as *const _ as *const c_void,
            std::mem::size_of_val(&border_color) as u32,
        );
    }
    // Set WebView2 controller background directly so tao's HWND WM_ERASEBKGND stays untouched.
    let bg = if backdrop_active {
        Color(0, 0, 0, 0)
    } else {
        skin_fallback_bg(skin)
    };
    let _ = AsRef::<tauri::Webview>::as_ref(win).set_background_color(Some(bg));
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

pub fn system_transparency_enabled() -> bool {
    read_personalize_light(&w!("EnableTransparency")).unwrap_or(true)
}

pub fn tray_is_dark() -> bool {
    system_taskbar_is_dark()
}

fn compact_main_height(skin: &str) -> f64 {
    if skin == "hardware" || skin == "dark" {
        MAIN_COMPACT_HARDWARE_H
    } else {
        MAIN_COMPACT_LIGHT_H
    }
}

pub fn init_appearance(app: &AppHandle) {
    let cfg = config::get();
    let dark = theme_is_dark(&cfg.theme);
    let skin = resolved_skin(&cfg.theme, dark);
    DARK.store(dark, Ordering::SeqCst);
    *THEME_SKIN.lock() = skin.to_string();
    for label in ["main", "clipboard", "translate", "settings"] {
        if let Some(win) = app.get_webview_window(label) {
            style_window_skin(&win, dark, skin);
        }
    }
    if !cfg.show_home_dropdown {
        resize_main_height(app, compact_main_height(skin));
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

fn clamped_vertical_origin(
    pos_y: i32,
    old_h_px: i32,
    new_h_px: i32,
    mon_y: i32,
    mon_h: i32,
) -> i32 {
    let max_y = mon_y + (mon_h - new_h_px).max(0);
    if new_h_px > old_h_px {
        pos_y.clamp(mon_y, max_y)
    } else {
        pos_y
    }
}

/// Adjusts only the main launcher window height via Tauri's `set_size` so
/// `tao`'s undecorated-shadow frame offsets and DPI scaling stay 100% consistent
/// (width stays locked at `MAIN_W` with zero horizontal drift).
pub fn resize_main_height(app: &AppHandle, height: f64) {
    let clamped_h = height.clamp(MAIN_MIN_H, MAIN_H).round() as i64;
    let prev_h = LAST_MAIN_H.swap(clamped_h, Ordering::SeqCst);
    if prev_h == clamped_h {
        return;
    }
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let _ = win.set_size(LogicalSize::new(MAIN_W, clamped_h as f64));
    if clamped_h <= prev_h || !win.is_visible().unwrap_or(false) {
        return;
    }
    if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
        if let Some(mon) = win.current_monitor().ok().flatten().or_else(|| {
            app.cursor_position()
                .ok()
                .and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten())
        }) {
            let work = mon.work_area();
            let (mp, ms, scale) = (work.position, work.size, mon.scale_factor());
            let old_h_px = (prev_h as f64 * scale).round() as i32;
            let ny = clamped_vertical_origin(
                pos.y,
                old_h_px,
                size.height as i32,
                mp.y,
                ms.height as i32,
            );
            if ny != pos.y {
                let _ = win.set_position(PhysicalPosition::new(pos.x, ny));
            }
        }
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
        let is_search_family = matches!(
            mode,
            "search" | "files" | "windows" | "kill" | "bookmarks" | "catalog"
        );
        if !is_search_family {
            resize_main_height(app, MAIN_H);
        }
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
                    hide_label(app, "clipboard");
                    return;
                }
            }
            show_clipboard(app, None);
        }
        "translate" => {
            if let Some(win) = app.get_webview_window("translate") {
                if win.is_visible().unwrap_or(false) {
                    hide_label(app, "translate");
                    return;
                }
            }
            show_translate(app, None, Some(true));
        }
        _ => {
            if let Some(win) = app.get_webview_window("main") {
                let visible = win.is_visible().unwrap_or(false);
                if visible && *MODE.lock() == mode {
                    hide_label(app, "main");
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
        if label == "main" {
            let _ = app.emit_to("main", "launcher-hide", ());
        } else if label == "clipboard" {
            let _ = app.emit_to("clipboard", "clipboard-hide", ());
        } else if label == "translate" {
            let _ = app.emit_to("translate", "translate-hide", ());
        }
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
    let work = mon.work_area();
    let (mp, ms, scale) = (work.position, work.size, mon.scale_factor());
    let margin = (10.0 * scale) as i32;
    let w_px = (w * scale).round() as i32;
    let h_px = (h * scale).round() as i32;
    let max_x = mp.x + (ms.width as i32 - w_px - margin).max(margin);
    let max_y = mp.y + (ms.height as i32 - h_px - margin).max(margin);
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
    let work = mon.work_area();
    let (mp, ms, scale) = (work.position, work.size, mon.scale_factor());
    let w = (MAIN_W * scale).round() as i32;
    let h = (MAIN_H * scale).round() as i32;
    let max_x = mp.x + (ms.width as i32 - w).max(0);
    let max_y = mp.y + (ms.height as i32 - h).max(0);
    let x = (mp.x + (ms.width as i32 - w) / 2).clamp(mp.x, max_x);
    let y = (mp.y + (ms.height as f64 * 0.18) as i32).clamp(mp.y, max_y);
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let cur_h = LAST_MAIN_H.load(Ordering::SeqCst) as f64;
    let _ = win.set_size(LogicalSize::new(MAIN_W, cur_h));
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
    let work = mon.work_area();
    let (mp, ms, scale) = (work.position, work.size, mon.scale_factor());
    let w = (w_log * scale).round() as i32;
    let h = (h_log * scale).round() as i32;
    let margin = (12.0 * scale) as i32;
    let min_x = mp.x + margin;
    let min_y = mp.y + margin;
    let max_x = (mp.x + ms.width as i32 - w - margin).max(min_x);
    let max_y = (mp.y + ms.height as i32 - h - margin).max(min_y);

    let (cx, cy) = (cursor.x.round() as i32, cursor.y.round() as i32);
    let (raw_x, raw_y) = if below_cursor {
        let gap = (18.0 * scale) as i32;
        let x = cx - w / 3;
        let below_y = cy + gap;
        let y = if below_y + h <= mp.y + ms.height as i32 - margin {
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

static PASTE_LOCK: Mutex<()> = Mutex::new(());

fn paste_matches(target: isize, foreground: isize, sequence: u32, current: u32) -> bool {
    target != 0 && target == foreground && sequence != 0 && sequence == current
}

/// Re-activates the previous external window and sends Ctrl+V.
/// Keeps the calling popup open if that popup is pinned.
/// Must be called off the main thread.
pub fn paste_from_window(app: &AppHandle, source_label: &str, write: impl FnOnce() -> Result<u32, String>) -> Result<(), String> {
    const ERROR: &str = "无法安全粘贴，请切换到目标窗口并重试";
    let _paste_guard = PASTE_LOCK.try_lock().ok_or("已有粘贴操作正在进行")?;
    if !FOREGROUND_TRACKING.load(Ordering::SeqCst) {
        return Err(ERROR.into());
    }
    let source = app.get_webview_window(source_label)
        .and_then(|win| win.hwnd().ok())
        .map(|hwnd| hwnd.0 as isize)
        .ok_or(ERROR)?;
    if source == 0 || input::foreground_hwnd() != source {
        return Err(ERROR.into());
    }
    // The snapshot request runs on the event thread after queued foreground events.
    let target = recent_destination().ok_or(ERROR)?;
    if input::foreground_hwnd() != source {
        return Err(ERROR.into());
    }
    let hwnd = HWND(target.hwnd as *mut c_void);
    let mut process_id = 0;
    let valid = unsafe {
        IsWindow(Some(hwnd)).as_bool() && IsWindowVisible(hwnd).as_bool()
            && GetWindowThreadProcessId(hwnd, Some(&mut process_id)) != 0
    };
    if !valid || process_id != target.process_id {
        return Err(ERROR.into());
    }
    if process_id == std::process::id() {
        let settings = app.get_webview_window("settings")
            .and_then(|win| win.hwnd().ok())
            .map(|hwnd| hwnd.0 as isize);
        if settings != Some(target.hwnd) {
            return Err(ERROR.into());
        }
        if !SETTINGS_EDITABLE.load(Ordering::SeqCst) {
            return Err("设置中没有选中的输入框，请先点击输入框再重试，或复制后手动粘贴".into());
        }
    }
    if input::foreground_hwnd() != source { return Err(ERROR.into()); }
    let sequence = write()?;
    let keep_open = matches!(source_label, "clipboard" | "translate")
        && pin_flag(source_label).load(Ordering::SeqCst);
    if !keep_open {
        hide_label(app, source_label);
        std::thread::sleep(Duration::from_millis(55));
    }
    let foreground = input::foreground_hwnd();
    if foreground != source && foreground != target.hwnd {
        return Err(ERROR.into());
    }
    input::activate_window(target.hwnd);
    // Chromium/Electron/Flutter windows restore their inner input focus a little after activation.
    std::thread::sleep(Duration::from_millis(180));
    if !input::wait_modifiers_released(Duration::from_millis(250)) {
        input::release_stuck_non_ctrl_modifiers();
    }
    let mut current_process = 0;
    if unsafe { !IsWindow(Some(hwnd)).as_bool() || GetWindowThreadProcessId(hwnd, Some(&mut current_process)) == 0 } || current_process != target.process_id {
        return Err(ERROR.into());
    }
    if !paste_matches(target.hwnd, input::foreground_hwnd(), sequence, unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() }) {
        return Err(ERROR.into());
    }
    input::send_ctrl_combo(0x56);
    Ok(())
}

/// Hides the main launcher, re-activates the previous window and sends Ctrl+V.
pub fn paste_to_prev(app: &AppHandle, write: impl FnOnce() -> Result<u32, String>) -> Result<(), String> {
    paste_from_window(app, "main", write)
}

fn valid_settings_tab(tab: Option<&str>) -> Option<&'static str> {
    match tab? {
        "general" | "appearance" => Some("general"),
        "hotkeys" => Some("hotkeys"),
        "search" | "files" | "websearch" | "bookmarks" | "terminal" => Some("search"),
        "clipboard" | "snippets" | "extensions" => Some("clipboard"),
        "translate" | "ocr" => Some("translate"),
        "ai" => Some("ai"),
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
        refresh_window_roles(app);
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
            refresh_window_roles(app);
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

pub fn spawn_settings_tab(app: &AppHandle, tab: &'static str) {
    let app = app.clone();
    std::thread::spawn(move || open_settings(&app, Some(tab)));
}

#[cfg(test)]
mod tests {
    use super::{
        clamped_vertical_origin, observe_destination, paste_matches, resolved_skin, role_for_label,
        supports_glass_backdrop, theme_is_dark, valid_settings_tab, Destination, OwnRole,
    };

    const EXT: OwnRole = OwnRole::Unknown;

    #[test]
    fn pinned_popup_tracks_latest_external_window() {
        let a = Some(Destination { hwnd: 10, process_id: 100 });
        let b = Some(Destination { hwnd: 20, process_id: 200 });
        let after_popup = observe_destination(a, 30, 1, 1, OwnRole::Popup);
        assert_eq!(after_popup, a);
        let after_switch = observe_destination(after_popup, 20, 200, 1, EXT);
        assert_eq!(after_switch, b);
        assert_eq!(observe_destination(after_switch, 30, 1, 1, OwnRole::Popup), b);
        assert_eq!(observe_destination(b, 0, 0, 1, EXT), None);
        assert_eq!(observe_destination(b, 40, 0, 1, EXT), None);
    }

    #[test]
    fn settings_window_replaces_older_external_target() {
        let a = Some(Destination { hwnd: 10, process_id: 100 });
        let settings = Some(Destination { hwnd: 50, process_id: 1 });
        // External A -> settings -> clipboard popup: the popup pastes into settings, never A.
        let in_settings = observe_destination(a, 50, 1, 1, OwnRole::Settings);
        assert_eq!(in_settings, settings);
        assert_eq!(observe_destination(in_settings, 30, 1, 1, OwnRole::Popup), settings);
        // External A -> main launcher -> clipboard popup inherits A.
        let via_main = observe_destination(a, 31, 1, 1, OwnRole::Popup);
        assert_eq!(observe_destination(via_main, 30, 1, 1, OwnRole::Popup), a);
        // A pinned popup used from settings follows a later switch to external B.
        let b = Some(Destination { hwnd: 20, process_id: 200 });
        assert_eq!(observe_destination(settings, 20, 200, 1, EXT), b);
    }

    #[test]
    fn other_own_windows_drop_target_and_transient_ones_keep_it() {
        let a = Some(Destination { hwnd: 10, process_id: 100 });
        assert_eq!(observe_destination(a, 60, 1, 1, OwnRole::Other), None);
        assert_eq!(observe_destination(a, 61, 1, 1, OwnRole::Unknown), a);
        assert_eq!(role_for_label("settings"), OwnRole::Settings);
        for label in ["main", "clipboard", "translate"] {
            assert_eq!(role_for_label(label), OwnRole::Popup);
        }
        assert_eq!(role_for_label("pin-1"), OwnRole::Other);
    }

    #[test]
    fn paste_rejects_foreground_or_clipboard_changes() {
        assert!(paste_matches(20, 20, 7, 7));
        assert!(!paste_matches(20, 30, 7, 7));
        assert!(!paste_matches(20, 20, 7, 8));
        assert!(!paste_matches(20, 20, 0, 0));
        assert!(!paste_matches(0, 0, 7, 7));
    }

    #[test]
    fn native_skin_matches_frontend_fallbacks() {
        for id in ["hardware", "keycap", "paper", "unknown"] {
            assert!(!theme_is_dark(id));
            assert_eq!(resolved_skin(id, true), "hardware");
        }
        for id in ["glass-light", "glass"] {
            assert!(!theme_is_dark(id));
            assert_eq!(resolved_skin(id, true), "glass-light");
        }
        assert!(theme_is_dark("glass-dark"));
        assert_eq!(resolved_skin("glass-dark", false), "glass-dark");
        assert!(theme_is_dark("pro-dark"));
        assert_eq!(resolved_skin("pro-dark", false), "pro-dark");
        assert_eq!(resolved_skin("system", true), "pro-dark");
        assert_eq!(resolved_skin("system", false), "light");
        assert_eq!(resolved_skin("system-hardware", false), "hardware");
        assert_eq!(resolved_skin("system-hardware", true), "dark");
        assert_eq!(resolved_skin("system-glass", false), "glass-light");
        assert_eq!(resolved_skin("system-glass", true), "glass-dark");
        assert!(supports_glass_backdrop("main"));
        assert!(supports_glass_backdrop("settings"));
        assert!(!supports_glass_backdrop("pin-1"));
        assert!(!supports_glass_backdrop("screenshot"));
    }

    #[test]
    fn vertical_resize_pins_top_and_clamps_bottom_work_area() {
        // Normal top-anchored expand and collapse preserve exact top edge.
        assert_eq!(clamped_vertical_origin(194, 58, 304, 0, 1028), 194);
        assert_eq!(clamped_vertical_origin(194, 480, 58, 0, 1028), 194);

        // Expanding near the bottom of the screen nudges upward above the taskbar.
        assert_eq!(clamped_vertical_origin(900, 58, 480, 0, 1028), 1028 - 480);
        assert_eq!(clamped_vertical_origin(-300, 58, 720, -1440, 1400), -760);
        assert_eq!(clamped_vertical_origin(-40, 58, 720, 48, 1000), 48);
        assert_eq!(clamped_vertical_origin(10, 58, 720, 0, 600), 0);
    }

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
