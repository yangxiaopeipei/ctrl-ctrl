//! Lightweight non-focus-stealing bottom-right toast for silent OCR and capture feedback.
use crate::{pin, window};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use windows::Win32::{
    Foundation::HWND,
    UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE},
};

const TOAST_LABEL: &str = "capture-toast";
const TOAST_W: f64 = 382.0;
const TOAST_H: f64 = 128.0;

#[derive(Clone, Debug, Serialize)]
pub struct ToastAction {
    pub id: String,
    pub label: String,
    pub primary: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct ToastPayload {
    pub id: u64,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub duration_ms: u64,
    pub actions: Vec<ToastAction>,
}

pub struct SilentOcrContext {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
}

struct ToastSlot {
    payload: ToastPayload,
    reveal_path: Option<String>,
    ocr_ctx: Option<SilentOcrContext>,
    color_value: Option<String>,
    open_url: Option<String>,
}

static TOAST: Mutex<Option<ToastSlot>> = Mutex::new(None);
static TOAST_CREATE: Mutex<()> = Mutex::new(());
static NEXT_TOAST_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct ToastContext {
    pub reveal_path: Option<String>,
    pub ocr_ctx: Option<SilentOcrContext>,
    pub(crate) color_value: Option<String>,
    pub open_url: Option<String>,
}

pub fn show(
    app: &AppHandle,
    kind: &str,
    title: impl Into<String>,
    body: impl Into<String>,
    duration_ms: u64,
    actions: Vec<ToastAction>,
    context: ToastContext,
) {
    let payload = ToastPayload {
        id: NEXT_TOAST_ID.fetch_add(1, Ordering::Relaxed),
        kind: kind.to_string(),
        title: title.into(),
        body: body.into(),
        duration_ms,
        actions,
    };
    show_slot(app, ToastSlot {
        payload,
        reveal_path: context.reveal_path,
        ocr_ctx: context.ocr_ctx,
        color_value: context.color_value,
        open_url: context.open_url,
    });
}

pub fn show_color(app: &AppHandle, color: String) {
    show(
        app,
        "success",
        "已取色并复制",
        color.clone(),
        3400,
        vec![ToastAction {
            id: "open_color".into(),
            label: "色值面板".into(),
            primary: true,
        }],
        ToastContext { color_value: Some(color), ..Default::default() },
    );
}

fn show_slot(app: &AppHandle, slot: ToastSlot) {
    let payload = slot.payload.clone();
    *TOAST.lock() = Some(slot);

    if let Some(win) = app.get_webview_window(TOAST_LABEL) {
        position_bottom_right(app, &win);
        crate::input::show_window_no_activate(&win);
        let _ = win.emit("capture-toast-update", &payload);
        return;
    }

    // WebView2 window creation must run off the main UI thread to avoid deadlocking the event loop.
    let app_clone = app.clone();
    let payload_clone = payload.clone();
    std::thread::spawn(move || {
        let _create_guard = TOAST_CREATE.lock();
        if TOAST.lock().as_ref().map(|s| s.payload.id) != Some(payload_clone.id) {
            return;
        }
        if let Some(win) = app_clone.get_webview_window(TOAST_LABEL) {
            position_bottom_right(&app_clone, &win);
            crate::input::show_window_no_activate(&win);
            let _ = win.emit("capture-toast-update", &payload_clone);
            return;
        }
        let Ok(win) = WebviewWindowBuilder::new(
            &app_clone,
            TOAST_LABEL,
            WebviewUrl::App("index.html".into()),
        )
        .title("Ctrl Ctrl 提示")
        .inner_size(TOAST_W, TOAST_H)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .focused(false)
        .build() else {
            return;
        };
        if let Ok(raw) = win.hwnd() {
            unsafe {
                let _ = SetWindowDisplayAffinity(
                    HWND(raw.0),
                    WDA_EXCLUDEFROMCAPTURE,
                );
            }
        }
        window::style_window(&win, window::is_dark());
        if TOAST.lock().as_ref().map(|s| s.payload.id) != Some(payload_clone.id) {
            return;
        }
        position_bottom_right(&app_clone, &win);
        crate::input::show_window_no_activate(&win);
        let _ = win.emit("capture-toast-update", &payload_clone);
    });
}

fn position_bottom_right(app: &AppHandle, win: &tauri::WebviewWindow) {
    let mon = app
        .cursor_position()
        .ok()
        .and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten())
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = mon else {
        return;
    };
    let work = mon.work_area();
    let scale = mon.scale_factor();
    let w_px = (TOAST_W * scale).round() as i32;
    let h_px = (TOAST_H * scale).round() as i32;
    let margin = (18.0 * scale).round() as i32;
    let x = work.position.x + work.size.width as i32 - w_px - margin;
    let y = work.position.y + work.size.height as i32 - h_px - margin;
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

pub fn hide(app: &AppHandle) {
    *TOAST.lock() = None;
    if let Some(win) = app.get_webview_window(TOAST_LABEL) {
        crate::input::hide_window_raw(&win);
    }
}

#[tauri::command]
pub fn toast_get_state() -> Option<ToastPayload> {
    TOAST.lock().as_ref().map(|s| s.payload.clone())
}

#[tauri::command]
pub fn toast_dismiss(app: AppHandle, id: Option<u64>) {
    let should_hide = {
        let mut guard = TOAST.lock();
        if let Some(slot) = guard.as_ref() {
            if id.is_none() || id == Some(slot.payload.id) {
                *guard = None;
                true
            } else {
                false
            }
        } else {
            true
        }
    };
    if should_hide {
        hide(&app);
    }
}

// Async so `open_ocr` / `open_translate` create pin WebView2 windows off the main UI thread.
#[tauri::command(async)]
pub fn toast_action(app: AppHandle, id: u64, action: String) -> Result<(), String> {
    let taken = {
        let mut guard = TOAST.lock();
        if guard.as_ref().is_some_and(|s| s.payload.id == id) {
            guard.take()
        } else {
            None
        }
    };
    hide(&app);
    let Some(slot) = taken else {
        return Ok(());
    };
    match action.as_str() {
        "open_ocr" | "open_translate" => {
            if let Some(ctx) = slot.ocr_ctx {
                let mode = if action == "open_translate" {
                    pin::PinMode::Translate
                } else {
                    pin::PinMode::Ocr
                };
                let _ = pin::create_image_pin(&app, ctx.rgba, ctx.width, ctx.height, ctx.x, ctx.y, mode)?;
            }
        }
        "open_color" => {
            if let Some(color) = slot.color_value {
                window::show_main(&app, "calc", Some(format!("color {color}")));
            }
        }
        "open_url" => {
            if let Some(url) = slot.open_url.and_then(|u| crate::ocr::safe_http_url(&u)) {
                let _ = app.opener().open_url(url, None::<&str>);
            }
        }
        "reveal" => {
            if let Some(path) = slot.reveal_path {
                let _ = std::process::Command::new("explorer.exe")
                    .arg(format!("/select,{path}"))
                    .spawn();
            }
        }
        _ => {}
    }
    Ok(())
}
