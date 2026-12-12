//! Live scrolling screenshot stitching, 3-stage GIF screen recording, and post-capture preview/export.
use crate::{
    capture_toast::{self, ToastAction},
    clipboard, config, icons, pin,
    screenshot::{self, RectPx},
    window,
};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    borrow::Cow,
    ffi::c_void,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicI8, AtomicIsize, AtomicU32, AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use windows::{
    core::w,
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::{
            BeginPaint, CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, EndPaint,
            FillRect, InvalidateRect, SetWindowRgn, PAINTSTRUCT, RGN_DIFF,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_WHEEL,
                MOUSEINPUT, VK_LBUTTON, VK_RBUTTON,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos,
                GetMessageW, GetSystemMetrics, GetWindowLongPtrW, PostMessageW, PostQuitMessage,
                RegisterClassW, SetCursorPos, SetWindowDisplayAffinity, SetWindowLongPtrW,
                ShowWindow, GWLP_USERDATA, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
                SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE,
                WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_PAINT, WNDCLASSW, WS_EX_NOACTIVATE,
                WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
            },
        },
    },
};

const BAR_LABEL: &str = "capture-bar";
const PREVIEW_LABEL: &str = "gif-preview";
const SCROLL_PREVIEW_LABEL: &str = "scroll-preview";
const MAX_SCROLL_HEIGHT: u32 = 20_000;
const MAX_GIF_FRAMES: usize = 600;
const MAX_GIF_BYTES: usize = 512 * 1024 * 1024;
const MAX_GIF_DIM: u32 = 1280;
const PREVIEW_MAX_DIM: u32 = 720;

// 0x00BBGGRR border colors
const COLOR_RED: isize = 0x0044_44EF; // #EF4444 recording
const COLOR_GREEN: isize = 0x005E_C522; // #22C55E scrolling
const COLOR_CYAN: isize = 0x00F8_BD38; // #38BDF8 ready
const COLOR_AMBER: isize = 0x000B_9EF5; // #F59E0B countdown / paused

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveKind {
    Scroll,
    Gif,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LivePhase {
    Ready,
    Countdown,
    Recording,
    Paused,
}

#[derive(Clone, Debug, Serialize)]
pub struct LiveState {
    pub id: u64,
    pub kind: LiveKind,
    pub phase: LivePhase,
    pub width: u32,
    pub height: u32,
    pub frames: usize,
    pub elapsed_ms: u64,
    pub fps: u32,
    pub paused: bool,
    pub auto_scroll: bool,
    /// Auto-scroll direction: `1` = downward, `-1` = upward.
    pub scroll_dir: i8,
    pub encoding: bool,
    pub countdown: u8,
    pub countdown_secs: u8,
    pub capture_cursor: bool,
    pub countdown_enabled: bool,
    pub hotkey: String,
    pub approx_mb: f32,
    pub hint: String,
    pub error: Option<String>,
    pub skipped_frames: usize,
    pub scroll_problem_y: Option<u32>,
    pub can_undo: bool,
}

struct ScrollData {
    width: u32,
    height: u32,
    stitched: Vec<u8>,
    /// Row offset of `prev_frame`'s top edge inside `stitched`.
    viewport_y: usize,
    prev_frame: Vec<u8>,
    frame_h: u32,
    stitched_frames: usize,
    stagnant_auto: u32,
    last_dir: i8,
}

// Only the sticky edge can be overwritten when extending a capture. Keep at most
// one edge and the previous viewport instead of cloning the entire stitched image.
struct ScrollUndo {
    height: u32,
    viewport_y: usize,
    last_dir: i8,
    prepend: bool,
    edge: Vec<u8>,
    frame: Vec<u8>,
}

impl ScrollUndo {
    fn before(data: &ScrollData, matched: &ScrollMatch) -> Self {
        let prepend = matched.delta < 0;
        let stride = data.width as usize * 4;
        let rows = if prepend { matched.sticky_top } else { matched.sticky_bot };
        let len = rows.min(data.frame_h as usize) * stride;
        let start = if prepend { 0 } else { data.stitched.len() - len };
        Self {
            height: data.height,
            viewport_y: data.viewport_y,
            last_dir: data.last_dir,
            prepend,
            edge: data.stitched[start..start + len].to_vec(),
            frame: data.prev_frame.clone(),
        }
    }

    fn restore(self, data: &mut ScrollData) {
        let len = self.height as usize * data.width as usize * 4;
        if self.prepend {
            let offset = data.stitched.len() - len;
            data.stitched.copy_within(offset.., 0);
        }
        data.stitched.truncate(len);
        let start = if self.prepend { 0 } else { len - self.edge.len() };
        data.stitched[start..start + self.edge.len()].copy_from_slice(&self.edge);
        data.prev_frame = self.frame;
        data.height = self.height;
        data.viewport_y = self.viewport_y;
        data.last_dir = self.last_dir;
        data.stitched_frames -= 1;
        data.stagnant_auto = 0;
    }
}

struct GifData {
    width: u32,
    height: u32,
    /// Each entry is (RGBA pixels, delay in centiseconds (10ms units)).
    frames: Vec<(Vec<u8>, u16)>,
    raw_bytes: usize,
    /// True while the most recent frame still carries only its provisional nominal delay.
    last_provisional: bool,
}

enum LivePayload {
    Scroll(ScrollData),
    Gif(GifData),
}

struct LiveSession {
    id: u64,
    kind: LiveKind,
    phase: LivePhase,
    rect: RectPx,
    recorded_ms: u64,
    segment_started_at: Option<Instant>,
    stop: Arc<AtomicBool>,
    border_hwnd: Arc<AtomicIsize>,
    paused: Arc<AtomicBool>,
    auto_scroll: Arc<AtomicBool>,
    auto_scroll_gen: Arc<AtomicU64>,
    scroll_gate: Arc<Mutex<()>>,
    scroll_dir: Arc<AtomicI8>,
    fps: Arc<AtomicU32>,
    capture_cursor: Arc<AtomicBool>,
    countdown_enabled: bool,
    countdown_secs: u8,
    countdown: u8,
    encoding: bool,
    hint: String,
    error: Option<String>,
    skipped_frames: usize,
    scroll_problem_y: Option<u32>,
    scroll_undo: Option<ScrollUndo>,
    payload: LivePayload,
}

struct RecordedGif {
    id: u64,
    rect: RectPx,
    width: u32,
    height: u32,
    preview_width: u32,
    preview_height: u32,
    fps: u32,
    capture_cursor: bool,
    countdown_enabled: bool,
    frames: Arc<Vec<(Vec<u8>, u16)>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct GifPreviewMeta {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub preview_width: u32,
    pub preview_height: u32,
    pub frame_count: usize,
    pub delays_cs: Vec<u16>,
    pub total_ms: u64,
    pub fps: u32,
}

#[derive(Clone, Debug, Serialize)]
pub struct GifEncodeProgress {
    pub id: u64,
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct GifExportResult {
    pub path: String,
    pub size_bytes: u64,
    pub clipboard_error: Option<String>,
}

struct RecordedScroll {
    id: u64,
    rect: RectPx,
    width: u32,
    height: u32,
    stitched_frames: usize,
    rgba: Arc<Vec<u8>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ScrollPreviewMeta {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub stitched_frames: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct ScrollExportResult {
    pub path: Option<String>,
    pub size_bytes: Option<u64>,
    pub clipboard_error: Option<String>,
    pub width: u32,
    pub height: u32,
}

static LIVE: Mutex<Option<LiveSession>> = Mutex::new(None);
static PREVIEW_GIF: Mutex<Option<RecordedGif>> = Mutex::new(None);
static PREVIEW_SCROLL: Mutex<Option<RecordedScroll>> = Mutex::new(None);
static ACTIVE_ENCODE: Mutex<Option<(u64, Arc<AtomicBool>)>> = Mutex::new(None);

fn cancel_active_encode(id: Option<u64>) {
    if let Some((job_id, cancel)) = ACTIVE_ENCODE.lock().as_ref() {
        if id.is_none() || id == Some(*job_id) {
            cancel.store(true, Ordering::SeqCst);
        }
    }
}

struct EncodeJob(Arc<AtomicBool>);
impl Drop for EncodeJob {
    fn drop(&mut self) {
        let mut active = ACTIVE_ENCODE.lock();
        if active.as_ref().is_some_and(|(_, job)| Arc::ptr_eq(job, &self.0)) {
            *active = None;
        }
    }
}

fn check_encode_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::SeqCst) { Err("已取消导出".into()) } else { Ok(()) }
}
static NEXT_LIVE_ID: AtomicU64 = AtomicU64::new(1);

fn current_elapsed_ms(s: &LiveSession) -> u64 {
    s.recorded_ms
        + s.segment_started_at
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(0)
}

fn snapshot_locked(s: &LiveSession) -> LiveState {
    let (width, height, frames, approx_mb) = match &s.payload {
        LivePayload::Scroll(d) => (
            d.width,
            d.height,
            d.stitched_frames,
            d.stitched.len() as f32 / (1024.0 * 1024.0),
        ),
        LivePayload::Gif(d) => (
            d.width,
            d.height,
            d.frames.len(),
            d.raw_bytes as f32 / (1024.0 * 1024.0),
        ),
    };
    LiveState {
        id: s.id,
        kind: s.kind,
        phase: s.phase,
        width,
        height,
        frames,
        elapsed_ms: current_elapsed_ms(s),
        fps: s.fps.load(Ordering::Relaxed),
        paused: s.paused.load(Ordering::Relaxed),
        auto_scroll: s.auto_scroll.load(Ordering::Relaxed),
        scroll_dir: s.scroll_dir.load(Ordering::Relaxed),
        encoding: s.encoding,
        countdown: s.countdown,
        countdown_secs: s.countdown_secs,
        capture_cursor: s.capture_cursor.load(Ordering::Relaxed),
        countdown_enabled: s.countdown_enabled,
        hotkey: config::get().screenshot_gif_hotkey,
        approx_mb,
        hint: s.hint.clone(),
        error: s.error.clone(),
        skipped_frames: s.skipped_frames,
        scroll_problem_y: s.scroll_problem_y,
        can_undo: s.scroll_undo.is_some(),
    }
}

fn emit_state(app: &AppHandle, state: &LiveState) {
    if let Some(win) = app.get_webview_window(BAR_LABEL) {
        let _ = win.emit("capture-live-state", state);
    }
}

fn close_bar(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(BAR_LABEL) {
        let _ = win.destroy();
    }
}

/// Brings the active live capture control bar to front so the user can finish or cancel it.
pub fn reveal_bar(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(BAR_LABEL) {
        let _ = win.unminimize();
        crate::input::show_window_no_activate(&win);
        if let Ok(raw) = win.hwnd() {
            let raw_hwnd = raw.0 as isize;
            let _ = app.run_on_main_thread(move || {
                crate::input::force_foreground(raw_hwnd);
            });
        }
    }
}

/// Temporarily clears `always_on_top` while a native modal file dialog is open so the dialog
/// is never hidden behind a topmost preview window, and restores topmost state on drop.
struct TopmostPauseGuard {
    win: Option<WebviewWindow>,
}

impl TopmostPauseGuard {
    fn pause(win: Option<WebviewWindow>) -> Self {
        if let Some(ref w) = win {
            let _ = w.set_always_on_top(false);
        }
        Self { win }
    }
}

impl Drop for TopmostPauseGuard {
    fn drop(&mut self) {
        if let Some(ref w) = self.win {
            let _ = w.set_always_on_top(true);
            let _ = w.set_focus();
        }
    }
}

fn take_gif_preview_if(slot: &mut Option<RecordedGif>, expected_id: Option<u64>) -> bool {
    if slot.as_ref().map(|s| s.id) != expected_id {
        return false;
    }
    *slot = None;
    true
}

fn close_preview(app: &AppHandle, expected_id: Option<u64>) -> bool {
    let mut slot = PREVIEW_GIF.lock();
    if !take_gif_preview_if(&mut slot, expected_id) {
        return false;
    }
    cancel_active_encode(expected_id);
    if let Some(win) = app.get_webview_window(PREVIEW_LABEL) {
        let _ = win.destroy();
    }
    true
}

fn take_scroll_preview_if(slot: &mut Option<RecordedScroll>, expected_id: Option<u64>) -> bool {
    if expected_id.is_some_and(|id| slot.as_ref().map(|s| s.id) != Some(id)) {
        return false;
    }
    *slot = None;
    true
}

fn close_scroll_preview(app: &AppHandle, expected_id: Option<u64>) {
    // Keep replacement and destruction serialized: an old export must not destroy
    // the window after a new preview has been installed.
    let mut slot = PREVIEW_SCROLL.lock();
    if take_scroll_preview_if(&mut slot, expected_id) {
        if let Some(win) = app.get_webview_window(SCROLL_PREVIEW_LABEL) {
            let _ = win.destroy();
        }
    }
}

pub fn is_running() -> bool {
    LIVE.lock().is_some()
}

/// True when global Escape should cancel the active live capture without interfering
/// with pressing Escape inside a recorded app during active GIF capture.
pub fn wants_global_escape() -> bool {
    let guard = LIVE.lock();
    match guard.as_ref() {
        Some(s) => {
            s.kind == LiveKind::Scroll
                || matches!(s.phase, LivePhase::Ready | LivePhase::Countdown)
        }
        None => false,
    }
}

pub fn cancel_ready_or_scroll(app: &AppHandle) {
    if wants_global_escape() {
        stop_existing(app);
    }
}

/// Smart toggle for the global GIF hotkey:
/// - Active GIF recording/paused -> stop & open preview window
/// - Ready -> begin recording
/// - Countdown -> cancel
/// - Idle -> start screenshot overlay with `"gif"` intent
pub fn handle_gif_hotkey(app: &AppHandle) -> Result<(), String> {
    let action = {
        let guard = LIVE.lock();
        match guard.as_ref() {
            Some(s) if s.kind == LiveKind::Gif => match s.phase {
                LivePhase::Ready => Some("begin"),
                LivePhase::Countdown => Some("cancel"),
                LivePhase::Recording | LivePhase::Paused => Some("stop"),
            },
            Some(_) => {
                drop(guard);
                reveal_bar(app);
                return Err("当前正在进行长截图，请先在控制条中完成或取消".into());
            }
            None => None,
        }
    };
    match action {
        Some("begin") => live_gif_begin(app.clone()).map(|_| ()),
        Some("cancel") => {
            stop_existing(app);
            Ok(())
        }
        Some("stop") => live_gif_stop_to_preview(app.clone()),
        _ => screenshot::start_capture(app, "gif"),
    }
}

static BORDER_CLASS: OnceLock<()> = OnceLock::new();

unsafe extern "system" fn border_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let bgr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as u32;
            let brush = CreateSolidBrush(COLORREF(if bgr == 0 { COLOR_RED as u32 } else { bgr }));
            let r = RECT {
                left: ps.rcPaint.left,
                top: ps.rcPaint.top,
                right: ps.rcPaint.right,
                bottom: ps.rcPaint.bottom,
            };
            let _ = FillRect(hdc, &r, brush);
            let _ = DeleteObject(brush.into());
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn set_border_color(slot: &AtomicIsize, color_bgr: isize) {
    let raw = slot.load(Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            let hwnd = HWND(raw as *mut c_void);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, color_bgr);
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
    }
}

fn spawn_border_overlay(rect: RectPx, color_bgr: isize, stop: Arc<AtomicBool>) -> Arc<AtomicIsize> {
    let hwnd_slot = Arc::new(AtomicIsize::new(0));
    let slot = hwnd_slot.clone();
    std::thread::spawn(move || unsafe {
        let Ok(hinst) = GetModuleHandleW(None) else {
            return;
        };
        BORDER_CLASS.get_or_init(|| {
            let wc = WNDCLASSW {
                lpfnWndProc: Some(border_wnd_proc),
                hInstance: hinst.into(),
                lpszClassName: w!("PipeCaptureBorder"),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
        });
        let pad = 2i32;
        let w = rect.width as i32 + pad * 2;
        let h = rect.height as i32 + pad * 2;
        let Ok(hwnd) = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
            w!("PipeCaptureBorder"),
            w!(""),
            WS_POPUP,
            rect.x - pad,
            rect.y - pad,
            w,
            h,
            None,
            None,
            Some(hinst.into()),
            None,
        ) else {
            return;
        };
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, color_bgr);
        let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        let outer = CreateRectRgn(0, 0, w, h);
        let inner = CreateRectRgn(pad, pad, w - pad, h - pad);
        CombineRgn(Some(outer), Some(outer), Some(inner), RGN_DIFF);
        let _ = DeleteObject(inner.into());
        SetWindowRgn(hwnd, Some(outer), true);

        slot.store(hwnd.0 as isize, Ordering::SeqCst);
        if stop.load(Ordering::SeqCst) {
            slot.store(0, Ordering::SeqCst);
            let _ = DestroyWindow(hwnd);
            return;
        }
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            DispatchMessageW(&msg);
        }
        slot.store(0, Ordering::SeqCst);
    });
    hwnd_slot
}

fn close_border_overlay(slot: &AtomicIsize) {
    let raw = slot.swap(0, Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            let _ = PostMessageW(Some(HWND(raw as *mut c_void)), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
}

fn monitor_for_rect(app: &AppHandle, win: &WebviewWindow, rect: RectPx) -> Option<tauri::Monitor> {
    let cx = rect.x.saturating_add(rect.width as i32 / 2);
    let cy = rect.y.saturating_add(rect.height as i32 / 2);
    if let Ok(monitors) = app.available_monitors() {
        if let Some(m) = monitors.into_iter().find(|m| {
            let p = m.position();
            let s = m.size();
            cx >= p.x
                && cx < p.x.saturating_add(s.width as i32)
                && cy >= p.y
                && cy < p.y.saturating_add(s.height as i32)
        }) {
            return Some(m);
        }
    }
    win.current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn open_bar(app: &AppHandle, rect: RectPx, kind: LiveKind) -> Result<(), String> {
    close_bar(app);
    let bar_w: f64 = if kind == LiveKind::Scroll { 660.0 } else { 624.0 };
    let bar_h: f64 = 78.0;
    let win = WebviewWindowBuilder::new(app, BAR_LABEL, WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl 录制控制条")
        .inner_size(bar_w, bar_h)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .focused(false)
        .build()
        .map_err(|e| e.to_string())?;

    if let Ok(raw) = win.hwnd() {
        unsafe {
            let _ = SetWindowDisplayAffinity(HWND(raw.0), WDA_EXCLUDEFROMCAPTURE);
        }
    }
    window::style_window(&win, window::is_dark());

    let mon = monitor_for_rect(app, &win, rect);
    let (wx, wy, ww, wh, scale) = if let Some(ref m) = mon {
        let work = m.work_area();
        (
            work.position.x,
            work.position.y,
            work.size.width as i32,
            work.size.height as i32,
            m.scale_factor(),
        )
    } else {
        let (vx, vy, vw, vh) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        (vx, vy, vw, vh, win.scale_factor().unwrap_or(1.0))
    };
    let bw_px = (bar_w * scale).round() as i32;
    let bh_px = (bar_h * scale).round() as i32;
    let margin = (10.0 * scale).round() as i32;
    let min_x = wx + margin;
    let max_x = (wx + ww - bw_px - margin).max(min_x);
    let x = (rect.x + (rect.width as i32 - bw_px) / 2).clamp(min_x, max_x);
    let below = rect.y + rect.height as i32 + margin;
    let above = rect.y - bh_px - margin;
    let min_y = wy + margin;
    let max_y = (wy + wh - bh_px - margin).max(min_y);
    let y = if below <= max_y {
        below.max(min_y)
    } else if above >= min_y {
        above.min(max_y)
    } else {
        max_y
    };
    let _ = win.set_position(PhysicalPosition::new(x, y));
    crate::input::show_window_no_activate(&win);
    Ok(())
}

fn open_preview_window(app: &AppHandle, rect: RectPx) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(PREVIEW_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("gif-preview-ready", ());
        return Ok(());
    }
    let w_log = 720.0;
    let h_log = 560.0;
    let win = WebviewWindowBuilder::new(app, PREVIEW_LABEL, WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl GIF 预览与导出")
        .inner_size(w_log, h_log)
        .min_inner_size(560.0, 440.0)
        .resizable(true)
        .maximizable(false)
        .minimizable(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(false)
        .shadow(true)
        .visible(false)
        .center()
        .build()
        .map_err(|e| e.to_string())?;
    window::style_window(&win, window::is_dark());
    if let Some(mon) = monitor_for_rect(app, &win, rect) {
        let work = mon.work_area();
        let scale = mon.scale_factor();
        let wp = (w_log * scale).round() as i32;
        let hp = (h_log * scale).round() as i32;
        let margin = (16.0 * scale).round() as i32;
        let min_x = work.position.x + margin;
        let min_y = work.position.y + margin;
        let max_x = (work.position.x + work.size.width as i32 - wp - margin).max(min_x);
        let max_y = (work.position.y + work.size.height as i32 - hp - margin).max(min_y);
        let cx = (rect.x + rect.width as i32 / 2 - wp / 2).clamp(min_x, max_x);
        let cy = (rect.y + rect.height as i32 / 2 - hp / 2).clamp(min_y, max_y);
        let _ = win.set_position(PhysicalPosition::new(cx, cy));
    }
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

/// Computes sampled mean absolute RGB difference between two same-size RGBA frames.
fn frame_diff(a: &[u8], b: &[u8], w: u32, h: u32) -> f32 {
    if a.len() != b.len() || w == 0 || h == 0 {
        return 255.0;
    }
    let stride = w as usize * 4;
    let right_skip = if w >= 100 {
        ((w as usize) / 20).clamp(20, 36)
    } else {
        ((w as usize) / 4).min(18)
    };
    let x_end = (w as usize).saturating_sub(right_skip).max(1);
    let step_x = (x_end / 40).max(1);
    let step_y = (h as usize / 36).max(1);
    let mut sum = 0u64;
    let mut cnt = 0u64;
    for y in (0..h as usize).step_by(step_y) {
        let row = y * stride;
        for x in (0..x_end).step_by(step_x) {
            let i = row + x * 4;
            sum += a[i].abs_diff(b[i]) as u64
                + a[i + 1].abs_diff(b[i + 1]) as u64
                + a[i + 2].abs_diff(b[i + 2]) as u64;
            cnt += 3;
        }
    }
    if cnt == 0 {
        255.0
    } else {
        sum as f32 / cnt as f32
    }
}

/// Records one newly captured GIF frame into `d`, attributing the elapsed `dt_cs` strictly to the
/// previously displayed frame and merging static runs without double-counting delays.
fn push_gif_frame(
    d: &mut GifData,
    scaled: Vec<u8>,
    dt_cs: u16,
    nominal_cs: u16,
    after_resume: bool,
) -> bool {
    push_gif_frame_with_limits(d, scaled, dt_cs, nominal_cs, after_resume, MAX_GIF_FRAMES, MAX_GIF_BYTES)
}

fn push_gif_frame_with_limits(
    d: &mut GifData, scaled: Vec<u8>, dt_cs: u16, nominal_cs: u16,
    after_resume: bool, max_frames: usize, max_bytes: usize,
) -> bool {
    let can_allocate = d.frames.len() < max_frames && d.raw_bytes.saturating_add(scaled.len()) <= max_bytes;
    if after_resume && !can_allocate && d.frames.last().is_some_and(|frame| frame.0 == scaled) {
        return true;
    }
    if d.frames.is_empty() || after_resume {
        if !can_allocate { return false; }
        d.raw_bytes += scaled.len();
        d.frames.push((scaled, nominal_cs));
        d.last_provisional = true;
        return true;
    }
    let identical = d.frames.last().unwrap().0 == scaled;
    let previous = &mut d.frames.last_mut().unwrap().1;
    let duration = if d.last_provisional { dt_cs as u32 } else { *previous as u32 + dt_cs as u32 };
    if identical {
        if duration <= u16::MAX as u32 {
            *previous = duration as u16;
            d.last_provisional = false;
            return true;
        }
        // Split a long static run only when its GIF delay field overflows.
        if !can_allocate {
            *previous = u16::MAX;
            d.last_provisional = false;
            return false;
        }
        *previous = u16::MAX;
        d.raw_bytes += scaled.len();
        d.frames.push((scaled, (duration - u16::MAX as u32) as u16));
        d.last_provisional = false;
        return true;
    }
    *previous = duration.min(u16::MAX as u32) as u16;
    d.last_provisional = false;
    if !can_allocate { return false; }
    d.raw_bytes += scaled.len();
    d.frames.push((scaled, nominal_cs));
    d.last_provisional = true;
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ScrollMatch {
    /// Signed scroll offset in pixels (`> 0` downward, `< 0` upward).
    delta: i32,
    /// Detected fixed/sticky header rows at top of the viewport.
    sticky_top: usize,
    /// Detected fixed/sticky footer rows at bottom of the viewport.
    sticky_bot: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScrollApply {
    Extended,
    Moved,
    HitLimit,
}

/// Mean absolute RGB difference on a single row inside `[x_start, x_end)`.
fn row_diff(a: &[u8], b: &[u8], y: usize, stride: usize, x_start: usize, x_end: usize, step_x: usize) -> f32 {
    let row = y * stride;
    let mut sum = 0u64;
    let mut cnt = 0u64;
    for x in (x_start..x_end).step_by(step_x) {
        let i = row + x * 4;
        sum += a[i].abs_diff(b[i]) as u64
            + a[i + 1].abs_diff(b[i + 1]) as u64
            + a[i + 2].abs_diff(b[i + 2]) as u64;
        cnt += 3;
    }
    if cnt == 0 {
        255.0
    } else {
        sum as f32 / cnt as f32
    }
}

/// Measures unchanged edge bands (sticky header / sticky footer) shared between `prev` and `next`.
fn detect_sticky_edges(
    prev: &[u8],
    next: &[u8],
    h: usize,
    stride: usize,
    x_start: usize,
    x_end: usize,
    step_x: usize,
) -> (usize, usize) {
    let max_edge = (h / 3).min(h.saturating_sub(24));
    let mut top = 0usize;
    while top < max_edge && row_diff(prev, next, top, stride, x_start, x_end, step_x) < 2.2 {
        top += 1;
    }
    let mut bot = 0usize;
    let bot_limit = max_edge.min(h.saturating_sub(top + 24));
    while bot < bot_limit && row_diff(prev, next, h - 1 - bot, stride, x_start, x_end, step_x) < 2.2 {
        bot += 1;
    }
    (top, bot)
}

/// Finds the signed vertical scroll offset (in pixels) between `prev` and `next`:
/// - `delta > 0` when scrolled downward (content moved up, new pixels at bottom)
/// - `delta < 0` when scrolled upward (content moved down, new pixels at top)
fn find_vertical_scroll(
    prev: &[u8],
    next: &[u8],
    w: u32,
    h: u32,
    prefer_dir: i8,
) -> Option<ScrollMatch> {
    if h < 24 || w < 8 {
        return None;
    }
    if frame_diff(prev, next, w, h) < 0.6 {
        return None;
    }
    let h_usize = h as usize;
    let stride = w as usize * 4;
    let x_start = ((w as usize) / 25).min(12);
    let right_skip = if w >= 100 {
        ((w as usize) / 20).clamp(20, 36)
    } else {
        ((w as usize) / 4).min(20)
    };
    let x_end = (w as usize).saturating_sub(right_skip).max(x_start + 1);
    let step_x = ((x_end - x_start) / 48).max(1);

    let (sticky_top, sticky_bot) =
        detect_sticky_edges(prev, next, h_usize, stride, x_start, x_end, step_x);
    let top_skip = sticky_top.max(4).min(h_usize / 3);
    let bot_skip = sticky_bot.max(4).min(h_usize / 3);
    let min_overlap = (h_usize / 8).clamp(16, 64);
    let max_dy = h_usize.saturating_sub(top_skip + bot_skip + min_overlap);
    if max_dy < 4 {
        return None;
    }

    // Evaluates `(shift_err, zero_a, zero_b)` on the exact same overlap grid:
    // - `shift_err`: mean |a[y + dy] - b[y]|
    // - `zero_a`:    mean |a[y + dy] - b[y + dy]| (source band actually changed?)
    // - `zero_b`:    mean |a[y] - b[y]|           (target band actually changed?)
    let eval_shift = |a: &[u8], b: &[u8], dy: usize| -> (f32, f32, f32) {
        let usable_end = h_usize.saturating_sub(bot_skip + dy);
        if usable_end <= top_skip + 12 {
            return (f32::MAX, 0.0, 0.0);
        }
        let rows = usable_end - top_skip;
        let step_y = (rows / 48).max(1);
        let mut s_sum = 0u64;
        let mut za_sum = 0u64;
        let mut zb_sum = 0u64;
        let mut cnt = 0u64;
        for y in (top_skip..usable_end).step_by(step_y) {
            let hi_row = (y + dy) * stride;
            let lo_row = y * stride;
            for x in (x_start..x_end).step_by(step_x) {
                let xo = x * 4;
                let hi = hi_row + xo;
                let lo = lo_row + xo;
                s_sum += a[hi].abs_diff(b[lo]) as u64
                    + a[hi + 1].abs_diff(b[lo + 1]) as u64
                    + a[hi + 2].abs_diff(b[lo + 2]) as u64;
                za_sum += a[hi].abs_diff(b[hi]) as u64
                    + a[hi + 1].abs_diff(b[hi + 1]) as u64
                    + a[hi + 2].abs_diff(b[hi + 2]) as u64;
                zb_sum += a[lo].abs_diff(b[lo]) as u64
                    + a[lo + 1].abs_diff(b[lo + 1]) as u64
                    + a[lo + 2].abs_diff(b[lo + 2]) as u64;
                cnt += 3;
            }
        }
        if cnt == 0 {
            (f32::MAX, 0.0, 0.0)
        } else {
            let n = cnt as f32;
            (s_sum as f32 / n, za_sum as f32 / n, zb_sum as f32 / n)
        }
    };

    let (zero_err, _, _) = eval_shift(prev, next, 0);
    if zero_err < 0.5 {
        return None;
    }

    let best_in_dir = |a: &[u8], b: &[u8]| -> Option<(usize, f32)> {
        let mut best_dy = 0usize;
        let mut best_err = f32::MAX;
        for dy in (4..=max_dy).step_by(2) {
            let (err, za, zb) = eval_shift(a, b, dy);
            if za.min(zb) >= 0.45 && err < best_err {
                best_err = err;
                best_dy = dy;
            }
        }
        if best_dy == 0 {
            return None;
        }
        let mut fine_dy = 0usize;
        let mut fine_err = f32::MAX;
        let lo = best_dy.saturating_sub(2).max(3);
        let hi = (best_dy + 2).min(max_dy);
        for dy in lo..=hi {
            let (err, za, zb) = eval_shift(a, b, dy);
            let min_z = za.min(zb);
            if min_z >= 0.45
                && err < 14.0
                && err < min_z * 0.78
                && err < zero_err * 0.78
                && err < fine_err
            {
                fine_err = err;
                fine_dy = dy;
            }
        }
        (fine_dy >= 3).then_some((fine_dy, fine_err))
    };

    let down = best_in_dir(prev, next);
    let up = best_in_dir(next, prev);
    let delta = match (down, up) {
        (Some((d_dy, d_err)), Some((u_dy, u_err))) => {
            if (d_err - u_err).abs() <= 0.6 && prefer_dir != 0 {
                if prefer_dir > 0 {
                    d_dy as i32
                } else {
                    -(u_dy as i32)
                }
            } else if d_err <= u_err {
                d_dy as i32
            } else {
                -(u_dy as i32)
            }
        }
        (Some((d_dy, _)), None) => d_dy as i32,
        (None, Some((u_dy, _))) => -(u_dy as i32),
        (None, None) => return None,
    };
    Some(ScrollMatch {
        delta,
        sticky_top,
        sticky_bot,
    })
}

/// Applies a newly captured frame at `matched` into `ScrollData`.
/// Extends bottom on downward scroll (replacing any sticky footer seam), prepends top on upward
/// scroll (replacing any sticky header seam), and tracks `viewport_y` without duplicating pixels
/// when scrolling back over already-captured content.
fn apply_scroll_frame(d: &mut ScrollData, frame: Vec<u8>, matched: ScrollMatch) -> ScrollApply {
    let stride = d.width as usize * 4;
    let frame_h = d.frame_h as usize;
    let delta = matched.delta;
    if delta > 0 {
        let dy = delta as usize;
        let new_y = d.viewport_y.saturating_add(dy);
        let new_bottom = new_y.saturating_add(frame_h);
        if new_bottom > d.height as usize {
            let extra = (new_bottom - d.height as usize).min(frame_h);
            if d.height.saturating_add(extra as u32) > MAX_SCROLL_HEIGHT {
                return ScrollApply::HitLimit;
            }
            let trim_bot = matched
                .sticky_bot
                .min(frame_h.saturating_sub(extra))
                .min(d.height as usize);
            if trim_bot > 0 {
                let keep_bytes = d.stitched.len().saturating_sub(trim_bot * stride);
                d.stitched.truncate(keep_bytes);
            }
            let src_start = (frame_h - extra - trim_bot) * stride;
            d.stitched.extend_from_slice(&frame[src_start..]);
            d.height += extra as u32;
            d.viewport_y = (d.height as usize).saturating_sub(frame_h);
            d.prev_frame = frame;
            d.stitched_frames += 1;
            d.last_dir = 1;
            ScrollApply::Extended
        } else {
            d.viewport_y = new_y;
            d.prev_frame = frame;
            d.last_dir = 1;
            ScrollApply::Moved
        }
    } else if delta < 0 {
        let dy = (-delta) as usize;
        if dy > d.viewport_y {
            let extra = (dy - d.viewport_y).min(frame_h);
            if d.height.saturating_add(extra as u32) > MAX_SCROLL_HEIGHT {
                return ScrollApply::HitLimit;
            }
            let trim_top = matched
                .sticky_top
                .min(frame_h.saturating_sub(extra))
                .min(d.height as usize);
            let prepend_bytes = (extra + trim_top) * stride;
            let keep_start = trim_top * stride;
            let mut next_stitched =
                Vec::with_capacity(prepend_bytes + d.stitched.len().saturating_sub(keep_start));
            next_stitched.extend_from_slice(&frame[..prepend_bytes]);
            next_stitched.extend_from_slice(&d.stitched[keep_start..]);
            d.stitched = next_stitched;
            d.height += extra as u32;
            d.viewport_y = 0;
            d.prev_frame = frame;
            d.stitched_frames += 1;
            d.last_dir = -1;
            ScrollApply::Extended
        } else {
            d.viewport_y -= dy;
            d.prev_frame = frame;
            d.last_dir = -1;
            ScrollApply::Moved
        }
    } else {
        ScrollApply::Moved
    }
}

/// Computes target dimensions when fitting within `max_dim` proportionally.
fn fit_dims(w: u32, h: u32, max_dim: u32) -> (u32, u32) {
    if max_dim == 0 || (w <= max_dim && h <= max_dim) {
        return (w, h);
    }
    let scale = (max_dim as f64 / w.max(h) as f64).min(1.0);
    let dw = ((w as f64 * scale).round() as u32).max(1);
    let dh = ((h as f64 * scale).round() as u32).max(1);
    (dw, dh)
}

/// Bilinear RGBA downscale for crisp UI text in resized GIFs.
fn downscale_rgba_bilinear(rgba: &[u8], w: u32, h: u32, max_dim: u32) -> (Vec<u8>, u32, u32) {
    resize_pixels(rgba, w, h, max_dim, false)
}

pub(crate) fn resize_pixels(rgba: &[u8], w: u32, h: u32, max_dim: u32, keep_alpha: bool) -> (Vec<u8>, u32, u32) {
    let (dw, dh) = fit_dims(w, h, max_dim);
    if dw == w && dh == h {
        return (rgba.to_vec(), w, h);
    }
    let mut out = vec![0u8; (dw as usize) * (dh as usize) * 4];
    let scale_x = w as f32 / dw as f32;
    let scale_y = h as f32 / dh as f32;
    let w_max = (w - 1) as usize;
    let h_max = (h - 1) as usize;
    let stride = w as usize * 4;
    for y in 0..dh as usize {
        let sy = ((y as f32 + 0.5) * scale_y - 0.5).clamp(0.0, h_max as f32);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(h_max);
        let wy = sy - y0 as f32;
        let wy0 = 1.0 - wy;
        let row0 = y0 * stride;
        let row1 = y1 * stride;
        let drow = y * dw as usize * 4;
        for x in 0..dw as usize {
            let sx = ((x as f32 + 0.5) * scale_x - 0.5).clamp(0.0, w_max as f32);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(w_max);
            let wx = sx - x0 as f32;
            let wx0 = 1.0 - wx;
            let i00 = row0 + x0 * 4;
            let i10 = row0 + x1 * 4;
            let i01 = row1 + x0 * 4;
            let i11 = row1 + x1 * 4;
            let w00 = wx0 * wy0;
            let w10 = wx * wy0;
            let w01 = wx0 * wy;
            let w11 = wx * wy;
            let di = drow + x * 4;
            out[di + 3] = 255;
            for c in 0..(if keep_alpha { 4 } else { 3 }) {
                let v = rgba[i00 + c] as f32 * w00
                    + rgba[i10 + c] as f32 * w10
                    + rgba[i01 + c] as f32 * w01
                    + rgba[i11 + c] as f32 * w11;
                out[di + c] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    (out, dw, dh)
}

fn send_wheel(dir: i8, viewport_h: u32) {
    let notches: i32 = if viewport_h < 320 {
        1
    } else if viewport_h < 600 {
        2
    } else {
        3
    };
    let delta: i32 = if dir < 0 { notches * 120 } else { -notches * 120 };
    unsafe {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    mouseData: delta as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    ..Default::default()
                },
            },
        };
        SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
    }
}

fn current_cursor_pos() -> Option<(i32, i32)> {
    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt).ok().map(|_| (pt.x, pt.y)) }
}

fn mouse_button_down() -> bool {
    unsafe {
        (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16 & 0x8000) != 0
    }
}

fn left_button_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

/// Picks a point inside `rect` that does not overlap the floating capture control bar.
fn pick_auto_scroll_point(app: &AppHandle, rect: RectPx) -> (i32, i32) {
    let bar_bounds = app.get_webview_window(BAR_LABEL).and_then(|w| {
        let pos = w.outer_position().ok()?;
        let size = w.outer_size().ok()?;
        Some((
            pos.x - 6,
            pos.y - 6,
            pos.x.saturating_add(size.width as i32) + 6,
            pos.y.saturating_add(size.height as i32) + 6,
        ))
    });
    let in_bar = |x: i32, y: i32| -> bool {
        bar_bounds
            .map(|(l, t, r, b)| x >= l && x <= r && y >= t && y <= b)
            .unwrap_or(false)
    };
    let cx = rect.x.saturating_add(rect.width as i32 / 2);
    let cy = rect.y.saturating_add(rect.height as i32 / 2);
    let h = rect.height as i32;
    let w = rect.width as i32;
    let candidates = [
        (cx, cy),
        (cx, rect.y.saturating_add((h / 4).max(10).min(h - 10))),
        (cx, rect.y.saturating_add((h * 3 / 4).max(10).min(h - 10))),
        (
            rect.x.saturating_add((w / 4).max(10).min(w - 10)),
            rect.y.saturating_add((h / 4).max(10).min(h - 10)),
        ),
        (
            rect.x.saturating_add(10.min(w - 1)),
            rect.y.saturating_add(10.min(h - 1)),
        ),
    ];
    for (px, py) in candidates {
        if !in_bar(px, py) {
            return (px, py);
        }
    }
    (cx, cy)
}

fn user_interrupted_auto_scroll(anchor: (i32, i32)) -> bool {
    if mouse_button_down() {
        return true;
    }
    if let Some((px, py)) = current_cursor_pos() {
        return (px - anchor.0).abs() > 28 || (py - anchor.1).abs() > 28;
    }
    false
}

fn stop_existing(app: &AppHandle) {
    if let Some(prev) = LIVE.lock().take() {
        prev.stop.store(true, Ordering::SeqCst);
        close_border_overlay(&prev.border_hwnd);
    }
    close_bar(app);
}

pub fn cancel_if_running(app: &AppHandle) {
    stop_existing(app);
}

#[tauri::command]
pub async fn screenshot_start_scroll(
    window: WebviewWindow,
    session_id: u64,
    rect: RectPx,
) -> Result<(), String> {
    if rect.width < 32 || rect.height < 48 {
        return Err("长截图选区太小（至少 32×48 px），请框选更大的滚动区域".into());
    }
    let abs = screenshot::consume_session_rect(&window, session_id, rect)?;
    let app = window.app_handle().clone();
    stop_existing(&app);
    close_scroll_preview(&app, None);
    std::thread::sleep(Duration::from_millis(60));
    let initial = match unsafe { screenshot::capture_pixels(abs.x, abs.y, abs.width, abs.height) } {
        Ok(px) => px,
        Err(err) => {
            capture_toast::show(
                &app,
                "warn",
                "长截图启动失败",
                err.clone(),
                4200,
                vec![],
                crate::capture_toast::ToastContext::default(),
            );
            return Err(err);
        }
    };
    let id = NEXT_LIVE_ID.fetch_add(1, Ordering::Relaxed);
    let stop = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let auto_scroll = Arc::new(AtomicBool::new(false));
    let auto_scroll_gen = Arc::new(AtomicU64::new(0));
    let scroll_gate = Arc::new(Mutex::new(()));
    let scroll_dir = Arc::new(AtomicI8::new(1));
    let fps = Arc::new(AtomicU32::new(6));
    let capture_cursor = Arc::new(AtomicBool::new(false));

    let border_hwnd = spawn_border_overlay(abs, COLOR_GREEN, stop.clone());
    *LIVE.lock() = Some(LiveSession {
        id,
        kind: LiveKind::Scroll,
        phase: LivePhase::Recording,
        rect: abs,
        recorded_ms: 0,
        segment_started_at: Some(Instant::now()),
        stop: stop.clone(),
        border_hwnd,
        paused: paused.clone(),
        auto_scroll: auto_scroll.clone(),
        auto_scroll_gen: auto_scroll_gen.clone(),
        scroll_gate: scroll_gate.clone(),
        scroll_dir: scroll_dir.clone(),
        fps,
        capture_cursor,
        countdown_enabled: false,
        countdown_secs: 0,
        countdown: 0,
        encoding: false,
        hint: "绿框内上下滚轮均可手动拼接，或点「自动滚动」；滚完点「完成并预览」".into(),
        error: None,
        skipped_frames: 0,
        scroll_problem_y: None,
        scroll_undo: None,
        payload: LivePayload::Scroll(ScrollData {
            width: abs.width,
            height: abs.height,
            stitched: initial.clone(),
            viewport_y: 0,
            prev_frame: initial,
            frame_h: abs.height,
            stitched_frames: 1,
            stagnant_auto: 0,
            last_dir: 0,
        }),
    });

    if let Err(err) = open_bar(&app, abs, LiveKind::Scroll) {
        stop_existing(&app);
        capture_toast::show(
            &app,
            "warn",
            "长截图控制条打开失败",
            err.clone(),
            4200,
            vec![],
            crate::capture_toast::ToastContext::default(),
        );
        return Err(err);
    }

    std::thread::spawn(move || {
        let mut auto_anchor: Option<(i32, i32)> = None;
        let mut seen_auto_gen: u64 = 0;

        let pause_auto_on_mouse = |app: &AppHandle, id: u64, auto_scroll: &AtomicBool| {
            auto_scroll.store(false, Ordering::Relaxed);
            let maybe = {
                let mut guard = LIVE.lock();
                guard.as_mut().filter(|s| s.id == id).map(|s| {
                    s.hint = "已暂停自动滚动（检测到鼠标操作），可手动上下滚轮或点「完成并预览」".into();
                    snapshot_locked(s)
                })
            };
            if let Some(st) = maybe {
                emit_state(app, &st);
            }
        };

        while !stop.load(Ordering::Relaxed) {
            let _gate = scroll_gate.lock();
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let mut is_auto = auto_scroll.load(Ordering::Relaxed);
            let cur_dir = scroll_dir.load(Ordering::Relaxed);
            if paused.load(Ordering::Relaxed) {
                auto_anchor = None;
                std::thread::sleep(Duration::from_millis(120));
                continue;
            }
            if is_auto {
                let gen = auto_scroll_gen.load(Ordering::Relaxed);
                if auto_anchor.is_none() || seen_auto_gen != gen {
                    seen_auto_gen = gen;
                    // Wait briefly for the user to release the mouse button used to click "自动滚动".
                    let mut waited = 0u32;
                    while left_button_down() && waited < 400 {
                        if stop.load(Ordering::Relaxed)
                            || paused.load(Ordering::Relaxed)
                            || !auto_scroll.load(Ordering::Relaxed)
                        {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                        waited += 20;
                    }
                    if stop.load(Ordering::Relaxed)
                        || paused.load(Ordering::Relaxed)
                        || !auto_scroll.load(Ordering::Relaxed)
                    {
                        auto_anchor = None;
                        continue;
                    }
                    let (cx, cy) = pick_auto_scroll_point(&app, abs);
                    unsafe {
                        let _ = SetCursorPos(cx, cy);
                    }
                    auto_anchor = Some(current_cursor_pos().unwrap_or((cx, cy)));
                } else if let Some(anchor) = auto_anchor {
                    if user_interrupted_auto_scroll(anchor) {
                        auto_anchor = None;
                        pause_auto_on_mouse(&app, id, &auto_scroll);
                        is_auto = false;
                    }
                }
                if is_auto {
                    send_wheel(cur_dir, abs.height);
                    let anchor = auto_anchor;
                    let interval = config::get().scroll_interval_ms.clamp(20, 5000) as u64;
                    let mut waited = 0;
                    while waited < interval {
                        let step = (interval - waited).min(40);
                        std::thread::sleep(Duration::from_millis(step));
                        waited += step;
                        if stop.load(Ordering::SeqCst) {
                            // Let the wheel movement settle before the finisher captures it.
                            std::thread::sleep(Duration::from_millis(interval - waited));
                            auto_anchor = None;
                            is_auto = false;
                            break;
                        }
                        if paused.load(Ordering::Relaxed) || !auto_scroll.load(Ordering::Relaxed) {
                            auto_anchor = None;
                            is_auto = false;
                            break;
                        }
                        if let Some(a) = anchor {
                            if user_interrupted_auto_scroll(a) {
                                auto_anchor = None;
                                pause_auto_on_mouse(&app, id, &auto_scroll);
                                is_auto = false;
                                break;
                            }
                        }
                    }
                }
            } else {
                auto_anchor = None;
                std::thread::sleep(Duration::from_millis(50));
            }
            if stop.load(Ordering::Relaxed) || paused.load(Ordering::Relaxed) {
                continue;
            }
            let Ok(frame) =
                (unsafe { screenshot::capture_pixels(abs.x, abs.y, abs.width, abs.height) })
            else {
                continue;
            };
            let maybe_state = {
                let mut guard = LIVE.lock();
                let Some(s) = guard.as_mut().filter(|s| s.id == id) else {
                    break;
                };
                if let LivePayload::Scroll(d) = &mut s.payload {
                    let prefer = if is_auto { cur_dir } else { d.last_dir };
                    let matched = find_vertical_scroll(&d.prev_frame, &frame, d.width, d.frame_h, prefer);
                    let valid = matched.filter(|m| {
                        !is_auto || (cur_dir >= 0 && m.delta > 0) || (cur_dir < 0 && m.delta < 0)
                    });
                    if let Some(m) = valid {
                        let extends = if m.delta > 0 {
                            d.viewport_y.saturating_add(m.delta as usize).saturating_add(d.frame_h as usize) > d.height as usize
                        } else {
                            m.delta < 0 && (-m.delta) as usize > d.viewport_y
                        };
                        let previous = extends.then(|| ScrollUndo::before(d, &m));
                        match apply_scroll_frame(d, frame, m) {
                            ScrollApply::Extended => {
                                s.scroll_undo = previous;
                                s.scroll_problem_y = None;
                                d.stagnant_auto = 0;
                                s.hint = format!("已拼接 {} 帧", d.stitched_frames);
                                Some(snapshot_locked(s))
                            }
                            ScrollApply::Moved => {
                                if is_auto {
                                    d.stagnant_auto = 0;
                                }
                                None
                            }
                            ScrollApply::HitLimit => {
                                auto_scroll.store(false, Ordering::Relaxed);
                                auto_anchor = None;
                                s.hint = "已达最大拼接高度，请点「完成并预览」或直接复制/保存".into();
                                Some(snapshot_locked(s))
                            }
                        }
                    } else if frame_diff(&d.prev_frame, &frame, d.width, d.frame_h) >= 0.6 {
                        auto_scroll.store(false, Ordering::Relaxed);
                        auto_anchor = None;
                        d.stagnant_auto = 0;
                        let problem_y = d.viewport_y.min(d.height as usize) as u32;
                        if s.scroll_problem_y == Some(problem_y) && !is_auto {
                            None
                        } else {
                            s.scroll_problem_y = Some(problem_y);
                            s.hint = format!("画面在约 {problem_y} px 处变化但无法匹配；请滚回上一位置后慢速重试，或完成预览");
                            Some(snapshot_locked(s))
                        }
                    } else if is_auto {
                        d.stagnant_auto += 1;
                        if d.stagnant_auto >= 3 {
                            auto_scroll.store(false, Ordering::Relaxed);
                            auto_anchor = None;
                            d.stagnant_auto = 0;
                            s.hint = if cur_dir < 0 {
                                "画面未变化，可能已到顶部；可继续重试或完成预览".into()
                            } else {
                                "画面未变化，可能已到底部；可继续重试或完成预览".into()
                            };
                            Some(snapshot_locked(s))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(st) = maybe_state {
                emit_state(&app, &st);
            }
        }
    });
    Ok(())
}

/// Initializes a GIF session in `Ready` phase (user adjusts FPS/cursor/countdown before recording).
fn start_gif_ready(
    app: &AppHandle,
    abs: RectPx,
    fps: Option<u32>,
    capture_cursor_opt: Option<bool>,
    countdown_opt: Option<bool>,
    close_existing_preview: bool,
) -> Result<(), String> {
    stop_existing(app);
    if close_existing_preview {
        let id = PREVIEW_GIF.lock().as_ref().map(|g| g.id);
        close_preview(app, id);
    }
    let cfg = config::get();
    let (gw, gh) = fit_dims(abs.width, abs.height, MAX_GIF_DIM);
    let target_fps = fps.unwrap_or(cfg.gif_default_fps).clamp(5, 20);
    let use_cursor = capture_cursor_opt.unwrap_or(cfg.gif_capture_cursor);
    let use_countdown = countdown_opt.unwrap_or(cfg.gif_countdown);
    let id = NEXT_LIVE_ID.fetch_add(1, Ordering::Relaxed);
    let stop = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let auto_scroll = Arc::new(AtomicBool::new(false));
    let auto_scroll_gen = Arc::new(AtomicU64::new(0));
    let scroll_gate = Arc::new(Mutex::new(()));
    let scroll_dir = Arc::new(AtomicI8::new(1));
    let fps_atom = Arc::new(AtomicU32::new(target_fps));
    let capture_cursor = Arc::new(AtomicBool::new(use_cursor));

    let border_hwnd = spawn_border_overlay(abs, COLOR_CYAN, stop.clone());
    *LIVE.lock() = Some(LiveSession {
        id,
        kind: LiveKind::Gif,
        phase: LivePhase::Ready,
        rect: abs,
        recorded_ms: 0,
        segment_started_at: None,
        stop,
        border_hwnd,
        paused,
        auto_scroll,
        auto_scroll_gen,
        scroll_gate,
        scroll_dir,
        fps: fps_atom,
        capture_cursor,
        countdown_enabled: use_countdown,
        countdown_secs: cfg.gif_countdown_secs.min(60) as u8,
        countdown: 0,
        encoding: false,
        hint: "确认参数后点「开始录制」开录，录完点「结束录制」进入剪辑".into(),
        error: None,
        skipped_frames: 0,
        scroll_problem_y: None,
        scroll_undo: None,
        payload: LivePayload::Gif(GifData {
            width: gw,
            height: gh,
            frames: Vec::new(),
            raw_bytes: 0,
            last_provisional: false,
        }),
    });

    if let Err(err) = open_bar(app, abs, LiveKind::Gif) {
        stop_existing(app);
        capture_toast::show(
            app,
            "warn",
            "录制控制条打开失败",
            err.clone(),
            4200,
            vec![],
            crate::capture_toast::ToastContext::default(),
        );
        return Err(err);
    }
    Ok(())
}

#[tauri::command]
pub async fn screenshot_start_gif(
    window: WebviewWindow,
    session_id: u64,
    rect: RectPx,
    fps: Option<u32>,
) -> Result<(), String> {
    if rect.width < 16 || rect.height < 16 {
        return Err("GIF 录制选区太小（至少 16×16 px），请框选更大的区域".into());
    }
    let abs = screenshot::consume_session_rect(&window, session_id, rect)?;
    let app = window.app_handle().clone();
    start_gif_ready(&app, abs, fps, None, None, true)
}

#[tauri::command]
pub fn live_gif_set_options(
    app: AppHandle,
    fps: Option<u32>,
    capture_cursor: Option<bool>,
    countdown_enabled: Option<bool>,
) -> Option<LiveState> {
    let mut guard = LIVE.lock();
    let s = guard.as_mut()?;
    if let Some(f) = fps {
        s.fps.store(f.clamp(5, 20), Ordering::Relaxed);
    }
    if let Some(c) = capture_cursor {
        s.capture_cursor.store(c, Ordering::Relaxed);
    }
    if let Some(cd) = countdown_enabled {
        s.countdown_enabled = cd;
    }
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Some(st)
}

#[tauri::command]
pub fn live_gif_reselect(app: AppHandle) -> Result<(), String> {
    stop_existing(&app);
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = screenshot::start_capture(&app_clone, "gif");
    });
    Ok(())
}

#[tauri::command]
pub fn live_gif_begin(app: AppHandle) -> Result<LiveState, String> {
    let (id, abs, stop, paused, fps_atom, capture_cursor, border_hwnd, countdown_secs, init_state) = {
        let mut guard = LIVE.lock();
        let s = guard
            .as_mut()
            .filter(|s| s.kind == LiveKind::Gif && s.phase == LivePhase::Ready)
            .ok_or("当前不处于录制就绪状态")?;
        let use_cd = s.countdown_enabled && s.countdown_secs > 0;
        if use_cd {
            s.phase = LivePhase::Countdown;
            s.countdown = s.countdown_secs;
            s.hint = "准备开始…".into();
            set_border_color(&s.border_hwnd, COLOR_AMBER);
        } else {
            s.phase = LivePhase::Recording;
            s.countdown = 0;
            s.recorded_ms = 0;
            s.segment_started_at = Some(Instant::now());
            s.hint = "录制中…".into();
            set_border_color(&s.border_hwnd, COLOR_RED);
        }
        s.error = None;
        let st = snapshot_locked(s);
        (
            s.id,
            s.rect,
            s.stop.clone(),
            s.paused.clone(),
            s.fps.clone(),
            s.capture_cursor.clone(),
            s.border_hwnd.clone(),
            if use_cd { s.countdown_secs } else { 0 },
            st,
        )
    };
    emit_state(&app, &init_state);

    let app_thread = app.clone();
    std::thread::spawn(move || {
        if countdown_secs > 0 {
            for sec in (1..=countdown_secs).rev() {
                let st = {
                    let mut guard = LIVE.lock();
                    let Some(s) = guard.as_mut().filter(|s| s.id == id) else {
                        return;
                    };
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    s.countdown = sec;
                    s.hint = format!("{sec} 秒后开始录制…");
                    snapshot_locked(s)
                };
                emit_state(&app_thread, &st);
                for _ in 0..10 {
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            if stop.load(Ordering::Relaxed) {
                return;
            }
            let st = {
                let mut guard = LIVE.lock();
                let Some(s) = guard.as_mut().filter(|s| s.id == id) else {
                    return;
                };
                s.phase = LivePhase::Recording;
                s.countdown = 0;
                s.recorded_ms = 0;
                s.segment_started_at = Some(Instant::now());
                s.hint = "录制中…".into();
                set_border_color(&border_hwnd, COLOR_RED);
                snapshot_locked(s)
            };
            emit_state(&app_thread, &st);
        }

        // Capture initial frame immediately on recording start.
        let mut last_tick = Instant::now();
        let mut last_emit = Instant::now();
        let mut first = true;
        let mut was_paused = false;
        while !stop.load(Ordering::Relaxed) {
            let cur_fps = fps_atom.load(Ordering::Relaxed).clamp(5, 20);
            let interval = Duration::from_millis((1000 / cur_fps) as u64);
            if paused.load(Ordering::Relaxed) {
                was_paused = true;
                std::thread::sleep(Duration::from_millis(80));
                last_tick = Instant::now();
                continue;
            }
            if !first && !was_paused {
                let elapsed = last_tick.elapsed();
                if elapsed < interval {
                    std::thread::sleep(interval - elapsed);
                }
            }
            if stop.load(Ordering::Relaxed) || paused.load(Ordering::Relaxed) {
                continue;
            }
            let nominal_cs = ((100 + cur_fps / 2) / cur_fps).clamp(4, 100) as u16;
            let after_resume = was_paused && !first;
            was_paused = false;
            let missed = if !first && !after_resume {
                (last_tick.elapsed().as_millis() / interval.as_millis()).saturating_sub(1) as usize
            } else {
                0
            };
            let dt_cs = if first {
                first = false;
                last_tick = Instant::now();
                nominal_cs
            } else {
                let dt_ms = last_tick.elapsed().as_millis() as u64;
                last_tick = Instant::now();
                ((dt_ms + 5) / 10).clamp(4, u16::MAX as u64) as u16
            };

            let draw_cursor = capture_cursor.load(Ordering::Relaxed);
            let raw = match unsafe {
                screenshot::capture_pixels_opts(abs.x, abs.y, abs.width, abs.height, draw_cursor)
            } {
                Ok(raw) => raw,
                Err(err) => {
                    let state = {
                        let mut guard = LIVE.lock();
                        guard.as_mut().filter(|s| s.id == id && !stop.load(Ordering::SeqCst)).map(|s| {
                            s.skipped_frames = s.skipped_frames.saturating_add(missed + 1);
                            paused.store(true, Ordering::SeqCst);
                            if let Some(seg) = s.segment_started_at.take() {
                                s.recorded_ms += seg.elapsed().as_millis() as u64;
                            }
                            s.phase = LivePhase::Paused;
                            s.error = Some(format!("画面捕获失败：{err}"));
                            s.hint = "录制已暂停，可重试或结束录制".into();
                            set_border_color(&s.border_hwnd, COLOR_AMBER);
                            snapshot_locked(s)
                        })
                    };
                    if let Some(st) = state { emit_state(&app_thread, &st); }
                    continue;
                }
            };
            let scaled = if abs.width.max(abs.height) <= MAX_GIF_DIM {
                raw
            } else {
                downscale_rgba_bilinear(&raw, abs.width, abs.height, MAX_GIF_DIM).0
            };

            let maybe_state = {
                let mut guard = LIVE.lock();
                let Some(s) = guard.as_mut().filter(|s| s.id == id) else {
                    break;
                };
                if s.encoding {
                    break;
                }
                s.skipped_frames = s.skipped_frames.saturating_add(missed);
                if let LivePayload::Gif(d) = &mut s.payload {
                    if !push_gif_frame(d, scaled, dt_cs, nominal_cs, after_resume) {
                        paused.store(true, Ordering::Relaxed);
                        if let Some(seg) = s.segment_started_at.take() {
                            s.recorded_ms += seg.elapsed().as_millis() as u64;
                        }
                        s.phase = LivePhase::Paused;
                        set_border_color(&s.border_hwnd, COLOR_AMBER);
                        s.hint = "已达录制上限并自动暂停，请点「结束录制」进入剪辑导出".into();
                        Some(snapshot_locked(s))
                    } else if last_emit.elapsed() >= Duration::from_millis(200) {
                        last_emit = Instant::now();
                        Some(snapshot_locked(s))
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(st) = maybe_state {
                emit_state(&app_thread, &st);
            }
        }
    });

    Ok(init_state)
}

#[tauri::command]
pub fn live_get_state() -> Option<LiveState> {
    LIVE.lock().as_ref().map(snapshot_locked)
}

#[tauri::command]
pub fn live_toggle_auto_scroll(app: AppHandle) -> Option<LiveState> {
    let mut guard = LIVE.lock();
    let s = guard.as_mut()?;
    let next = !s.auto_scroll.load(Ordering::Relaxed);
    s.auto_scroll.store(next, Ordering::Relaxed);
    if next {
        s.paused.store(false, Ordering::Relaxed);
        s.auto_scroll_gen.fetch_add(1, Ordering::Relaxed);
        if let LivePayload::Scroll(d) = &mut s.payload {
            d.stagnant_auto = 0;
        }
        let dir = s.scroll_dir.load(Ordering::Relaxed);
        s.hint = if dir < 0 {
            "正在自动向上滚动拼接… 移动鼠标、点击任意处或点「停止滚动」可随时停下".into()
        } else {
            "正在自动向下滚动拼接… 移动鼠标、点击任意处或点「停止滚动」可随时停下".into()
        };
    } else {
        s.hint = "已停止自动滚动，可继续手动上下滚轮，或点「完成并预览」结束".into();
    }
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Some(st)
}

#[tauri::command]
pub fn live_set_scroll_dir(app: AppHandle, dir: i8) -> Option<LiveState> {
    let mut guard = LIVE.lock();
    let s = guard.as_mut()?;
    let next_dir = if dir < 0 { -1 } else { 1 };
    s.scroll_dir.store(next_dir, Ordering::Relaxed);
    if let LivePayload::Scroll(d) = &mut s.payload {
        d.stagnant_auto = 0;
    }
    if s.auto_scroll.load(Ordering::Relaxed) {
        s.auto_scroll_gen.fetch_add(1, Ordering::Relaxed);
        s.hint = if next_dir < 0 {
            "正在自动向上滚动拼接… 移动鼠标、点击任意处或点「停止滚动」可随时停下".into()
        } else {
            "正在自动向下滚动拼接… 移动鼠标、点击任意处或点「停止滚动」可随时停下".into()
        };
    } else {
        s.hint = if next_dir < 0 {
            "已切换为向上自动滚动，点「自动滚动」开始或手动上下滚轮".into()
        } else {
            "已切换为向下自动滚动，点「自动滚动」开始或手动上下滚轮".into()
        };
    }
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Some(st)
}

#[tauri::command]
pub fn live_scroll_undo(app: AppHandle) -> Result<LiveState, String> {
    let (id, gate) = {
        let guard = LIVE.lock();
        let s = guard.as_ref().filter(|s| s.kind == LiveKind::Scroll).ok_or("当前没有长截图")?;
        (s.id, s.scroll_gate.clone())
    };
    let _gate = gate.lock();
    let mut guard = LIVE.lock();
    let s = guard.as_mut().filter(|s| s.id == id).ok_or("长截图已结束")?;
    let previous = s.scroll_undo.take().ok_or("没有可撤销的拼接")?;
    let LivePayload::Scroll(data) = &mut s.payload else { return Err("当前没有长截图".into()) };
    previous.restore(data);
    s.auto_scroll.store(false, Ordering::SeqCst);
    s.paused.store(true, Ordering::SeqCst);
    if let Some(seg) = s.segment_started_at.take() {
        s.recorded_ms += seg.elapsed().as_millis() as u64;
    }
    s.phase = LivePhase::Paused;
    s.scroll_problem_y = None;
    s.hint = "已撤销上一次拼接并暂停；请滚回上一位置后继续".into();
    set_border_color(&s.border_hwnd, COLOR_AMBER);
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Ok(st)
}

#[tauri::command]
pub fn live_toggle_pause(app: AppHandle) -> Option<LiveState> {
    let mut guard = LIVE.lock();
    let s = guard.as_mut()?;
    if !matches!(s.phase, LivePhase::Recording | LivePhase::Paused) {
        return Some(snapshot_locked(s));
    }
    let next = !s.paused.load(Ordering::Relaxed);
    s.paused.store(next, Ordering::Relaxed);
    if next {
        s.auto_scroll.store(false, Ordering::Relaxed);
        if let Some(seg) = s.segment_started_at.take() {
            s.recorded_ms += seg.elapsed().as_millis() as u64;
        }
        s.phase = LivePhase::Paused;
        set_border_color(&s.border_hwnd, COLOR_AMBER);
        s.hint = "已暂停".into();
    } else {
        s.error = None;
        s.segment_started_at = Some(Instant::now());
        s.phase = LivePhase::Recording;
        set_border_color(
            &s.border_hwnd,
            if s.kind == LiveKind::Gif {
                COLOR_RED
            } else {
                COLOR_GREEN
            },
        );
        s.hint = if s.kind == LiveKind::Gif {
            "录制中…".into()
        } else {
            "继续滚动拼接…".into()
        };
    }
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Some(st)
}

#[tauri::command]
pub fn live_set_fps(app: AppHandle, fps: u32) -> Option<LiveState> {
    let mut guard = LIVE.lock();
    let s = guard.as_mut()?;
    s.fps.store(fps.clamp(5, 20), Ordering::Relaxed);
    let st = snapshot_locked(s);
    drop(guard);
    emit_state(&app, &st);
    Some(st)
}

#[tauri::command]
pub fn live_cancel(app: AppHandle) {
    stop_existing(&app);
}

// WebView2 window creation must dispatch off the UI thread. The hotkey calls
// this function directly from a background worker.
#[tauri::command(async)]
pub fn live_gif_stop_to_preview(app: AppHandle) -> Result<(), String> {
    let taken = {
        let mut guard = LIVE.lock();
        let Some(s) = guard.as_mut().filter(|s| s.kind == LiveKind::Gif) else {
            return Err("当前没有进行中的 GIF 录制".into());
        };
        if let LivePayload::Gif(d) = &s.payload {
            if d.frames.is_empty() {
                s.error = Some("尚未录到任何画面".into());
                let st = snapshot_locked(s);
                drop(guard);
                emit_state(&app, &st);
                return Err("尚未录到任何画面".into());
            }
        }
        s.stop.store(true, Ordering::SeqCst);
        guard.take()
    };
    let Some(session) = taken else {
        return Ok(());
    };
    close_border_overlay(&session.border_hwnd);
    close_bar(&app);
    let rect = session.rect;
    let fps = session.fps.load(Ordering::Relaxed);
    let capture_cursor = session.capture_cursor.load(Ordering::Relaxed);
    let countdown_enabled = session.countdown_enabled;
    if let LivePayload::Gif(d) = session.payload {
        let (pw, ph) = fit_dims(d.width, d.height, PREVIEW_MAX_DIM);
        let mut slot = PREVIEW_GIF.lock();
        cancel_active_encode(None);
        *slot = Some(RecordedGif {
            id: session.id,
            rect,
            width: d.width,
            height: d.height,
            preview_width: pw,
            preview_height: ph,
            fps,
            capture_cursor,
            countdown_enabled,
            frames: Arc::new(d.frames),
        });
        drop(slot);
        if let Err(err) = open_preview_window(&app, rect) {
            close_preview(&app, Some(session.id));
            capture_toast::show(
                &app,
                "warn",
                "无法打开 GIF 预览窗口",
                err.clone(),
                4200,
                vec![],
                crate::capture_toast::ToastContext::default(),
            );
            return Err(err);
        }
    }
    Ok(())
}

/// Finds tight changed bounding box `(min_x, min_y, max_x, max_y)` between two same-size RGBA buffers.
fn dirty_bbox(prev: &[u8], cur: &[u8], w: usize, h: usize, thresh: u8) -> Option<(usize, usize, usize, usize)> {
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let stride = w * 4;
    for y in 0..h {
        let row = y * stride;
        for x in 0..w {
            let i = row + x * 4;
            if prev[i].abs_diff(cur[i]) > thresh
                || prev[i + 1].abs_diff(cur[i + 1]) > thresh
                || prev[i + 2].abs_diff(cur[i + 2]) > thresh
            {
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }
    (min_x <= max_x && min_y <= max_y).then_some((min_x, min_y, max_x, max_y))
}

/// Extracts sub-rectangle `[x0..=x1, y0..=y1]` from `src` and copies it into `dst` (same dimensions).
fn extract_and_patch_rect(
    src: &[u8],
    dst: &mut [u8],
    w: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
) -> (Vec<u8>, u16, u16) {
    let bw = x1 - x0 + 1;
    let bh = y1 - y0 + 1;
    let stride = w * 4;
    let row_bytes = bw * 4;
    let mut sub = Vec::with_capacity(row_bytes * bh);
    for y in y0..=y1 {
        let off = y * stride + x0 * 4;
        let slice = &src[off..off + row_bytes];
        dst[off..off + row_bytes].copy_from_slice(slice);
        sub.extend_from_slice(slice);
    }
    (sub, bw as u16, bh as u16)
}

struct GifEncodeOptions {
    max_dim: u32,
    speed_mul: f64,
    speed_quality: i32,
    loop_count: u16,
}

type PendingGifFrame = (Vec<u8>, u16, u16, u16, u16, u32);

fn encode_gif_range(
    width: u32,
    height: u32,
    frames: &[(Vec<u8>, u16)],
    options: GifEncodeOptions,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(usize, usize),
) -> Result<Vec<u8>, String> {
    let GifEncodeOptions { max_dim, speed_mul, speed_quality, loop_count } = options;
    if frames.is_empty() {
        return Err("没有可导出的画面帧".into());
    }
    let (ew, eh) = fit_dims(width, height, max_dim);
    let w = u16::try_from(ew).map_err(|_| "GIF 宽度超出限制")?;
    let h = u16::try_from(eh).map_err(|_| "GIF 高度超出限制")?;
    let ew_u = ew as usize;
    let eh_u = eh as usize;
    let total = frames.len();
    let mul = speed_mul.clamp(0.25, 4.0);
    let diff_thresh: u8 = if speed_quality >= 20 { 3 } else { 0 };
    let mut out = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut out, w, h, &[]).map_err(|e| e.to_string())?;
        encoder
            .set_repeat(if loop_count == 0 { gif::Repeat::Infinite } else { gif::Repeat::Finite(loop_count) })
            .map_err(|e| e.to_string())?;

        let mut canvas: Option<Vec<u8>> = None;
        // Pending `(rgba, left, top, fw, fh, delay_cs)` lets identical consecutive downscaled frames coalesce.
        let mut pending: Option<PendingGifFrame> = None;

        let flush = |enc: &mut gif::Encoder<&mut Vec<u8>>,
                     pend: &mut Option<PendingGifFrame>|
         -> Result<(), String> {
            if let Some((mut buf, left, top, fw, fh, mut delay_cs)) = pend.take() {
                let mut frame = gif::Frame::from_rgba_speed(fw, fh, &mut buf, speed_quality);
                frame.left = left;
                frame.top = top;
                frame.dispose = gif::DisposalMethod::Keep;
                while delay_cs > 0 {
                    frame.delay = delay_cs.min(u16::MAX as u32) as u16;
                    enc.write_frame(&frame).map_err(|e| e.to_string())?;
                    delay_cs -= frame.delay as u32;
                }
            }
            Ok(())
        };

        for (idx, (rgba, delay)) in frames.iter().enumerate() {
            check_encode_cancel(cancel)?;
            let cur = if ew != width || eh != height {
                Cow::Owned(downscale_rgba_bilinear(rgba, width, height, max_dim).0)
            } else {
                Cow::Borrowed(rgba.as_slice())
            };
            let delay_cs = ((*delay as f64 / mul).round() as u32).max(2);

            if let Some(prev_canvas) = canvas.as_mut() {
                if let Some((mut x0, mut y0, mut x1, mut y1)) =
                    dirty_bbox(prev_canvas, &cur, ew_u, eh_u, diff_thresh)
                {
                    flush(&mut encoder, &mut pending)?;
                    // Pad tiny dirty rects slightly so local NeuQuant palettes have clean context.
                    let min_w = ew_u.min(8);
                    let min_h = eh_u.min(8);
                    if x1 - x0 + 1 < min_w {
                        let need = min_w - (x1 - x0 + 1);
                        x0 = x0.saturating_sub(need / 2);
                        x1 = (x0 + min_w - 1).min(ew_u - 1);
                        x0 = x1 + 1 - min_w;
                    }
                    if y1 - y0 + 1 < min_h {
                        let need = min_h - (y1 - y0 + 1);
                        y0 = y0.saturating_sub(need / 2);
                        y1 = (y0 + min_h - 1).min(eh_u - 1);
                        y0 = y1 + 1 - min_h;
                    }
                    let (sub, bw, bh) =
                        extract_and_patch_rect(&cur, prev_canvas, ew_u, x0, y0, x1, y1);
                    pending = Some((sub, x0 as u16, y0 as u16, bw, bh, delay_cs));
                } else if let Some(ref mut p) = pending {
                    p.5 = p.5.saturating_add(delay_cs);
                }
            } else {
                canvas = Some(cur.to_vec());
                pending = Some((cur.into_owned(), 0, 0, w, h, delay_cs));
            }
            on_progress(idx + 1, total);
        }
        check_encode_cancel(cancel)?;
        flush(&mut encoder, &mut pending)?;
    }
    check_encode_cancel(cancel)?;
    Ok(out)
}

// A failed metadata transfer must still allow the preview to close by ID.
#[tauri::command]
pub fn preview_session_id(window: WebviewWindow) -> Option<u64> {
    match window.label() {
        PREVIEW_LABEL => PREVIEW_GIF.lock().as_ref().map(|g| g.id),
        SCROLL_PREVIEW_LABEL => PREVIEW_SCROLL.lock().as_ref().map(|s| s.id),
        _ => None,
    }
}

#[tauri::command]
pub fn gif_preview_get_meta() -> Option<GifPreviewMeta> {
    let guard = PREVIEW_GIF.lock();
    let g = guard.as_ref()?;
    let delays_cs: Vec<u16> = g.frames.iter().map(|(_, d)| *d).collect();
    let total_ms = delays_cs.iter().map(|&d| d as u64 * 10).sum();
    Some(GifPreviewMeta {
        id: g.id,
        width: g.width,
        height: g.height,
        preview_width: g.preview_width,
        preview_height: g.preview_height,
        frame_count: g.frames.len(),
        delays_cs,
        total_ms,
        fps: g.fps,
    })
}

#[tauri::command]
pub async fn gif_preview_get_frame(id: u64, index: usize) -> Result<tauri::ipc::Response, String> {
    let work = {
        let guard = PREVIEW_GIF.lock();
        let g = guard.as_ref().filter(|g| g.id == id).ok_or("预览已失效")?;
        if index >= g.frames.len() {
            return Err("帧索引越界".into());
        }
        if g.preview_width == g.width && g.preview_height == g.height {
            return Ok(tauri::ipc::Response::new(g.frames[index].0.clone()));
        }
        (g.width, g.height, Arc::clone(&g.frames))
    };
    let (w, h, frames) = work;
    let scaled = tauri::async_runtime::spawn_blocking(move || {
        downscale_rgba_bilinear(&frames[index].0, w, h, PREVIEW_MAX_DIM).0
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(scaled))
}

#[tauri::command]
pub fn gif_preview_cancel_encode(id: u64) {
    cancel_active_encode(Some(id));
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GifExportRequest {
    start_frame: usize,
    end_frame: usize,
    max_dim: u32,
    speed_mul: f64,
    quality: String,
    loop_count: Option<u16>,
    action: String,
}

#[tauri::command]
pub async fn gif_preview_export(
    app: AppHandle,
    id: u64,
    options: GifExportRequest,
) -> Result<Option<GifExportResult>, String> {
    let GifExportRequest {
        start_frame, end_frame, max_dim, speed_mul, quality, loop_count, action,
    } = options;
    let cancel = Arc::new(AtomicBool::new(false));
    let (width, height, frames, start, end) = {
        let guard = PREVIEW_GIF.lock();
        let g = guard.as_ref().filter(|g| g.id == id).ok_or("没有可导出的 GIF 数据")?;
        if g.frames.is_empty() {
            return Err("没有可导出的帧".into());
        }
        let mut active = ACTIVE_ENCODE.lock();
        if active.as_ref().is_some_and(|(job_id, flag)| *job_id == id || !flag.load(Ordering::SeqCst)) {
            return Err("正在导出 GIF".into());
        }
        *active = Some((id, cancel.clone()));
        let s = start_frame.min(g.frames.len() - 1);
        let e = end_frame.min(g.frames.len() - 1).max(s);
        (g.width, g.height, Arc::clone(&g.frames), s, e)
    };
    let job = EncodeJob(cancel.clone());
    let speed_q = match quality.as_str() {
        "high" => 5,
        "small" => 22,
        _ => 12,
    };
    let app_prog = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || -> Result<Option<GifExportResult>, String> {
        let _job = job;
        let mut last_emit = Instant::now() - Duration::from_millis(200);
        let bytes = encode_gif_range(
            width,
            height,
            &frames[start..=end],
            GifEncodeOptions { max_dim, speed_mul, speed_quality: speed_q, loop_count: loop_count.unwrap_or(0) },
            &cancel,
            |done, total| {
                if done == total || last_emit.elapsed() >= Duration::from_millis(60) {
                    last_emit = Instant::now();
                    if let Some(w) = app_prog.get_webview_window(PREVIEW_LABEL) {
                        let _ = w.emit("gif-encode-progress", GifEncodeProgress { id, done, total });
                    }
                }
            },
        )?;
        drop(frames);
        check_encode_cancel(&cancel)?;
        let size_bytes = bytes.len() as u64;
        let path = match action.as_str() {
            "save_as" => {
                let _topmost = TopmostPauseGuard::pause(app_prog.get_webview_window(PREVIEW_LABEL));
                let Some(p) = screenshot::save_gif_as(&bytes, &cancel)? else {
                    return Ok(None);
                };
                p
            }
            "save" | "reveal" => {
                let dir = screenshot::configured_save_dir()?;
                check_encode_cancel(&cancel)?;
                screenshot::save_new(&dir, &bytes, "gif")?
                    .to_string_lossy()
                    .into_owned()
            }
            _ => return Err("不支持的导出操作".into()),
        };
        check_encode_cancel(&cancel)?;
        let clipboard_error = clipboard::copy_files(&[&path]).err().map(|e| e.to_string());
        if action == "reveal" {
            let _ = std::process::Command::new("explorer.exe")
                .arg(format!("/select,{path}"))
                .spawn();
        }
        Ok(Some(GifExportResult { path, size_bytes, clipboard_error }))
    })
    .await
    .map_err(|e| e.to_string())?;
    res
}

#[tauri::command]
pub async fn gif_preview_rerecord(app: AppHandle, id: u64) -> Result<(), String> {
    let (rect, fps, capture_cursor, countdown_enabled) = {
        let guard = PREVIEW_GIF.lock();
        let g = guard.as_ref().filter(|g| g.id == id).ok_or("预览已失效")?;
        (g.rect, g.fps, g.capture_cursor, g.countdown_enabled)
    };
    if !close_preview(&app, Some(id)) { return Err("预览已失效".into()); }
    start_gif_ready(&app, rect, Some(fps), Some(capture_cursor), Some(countdown_enabled), false)
}

#[tauri::command]
pub fn gif_preview_close(app: AppHandle, id: Option<u64>) {
    close_preview(&app, id);
}

fn open_scroll_preview_window(app: &AppHandle, rect: RectPx) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SCROLL_PREVIEW_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("scroll-preview-ready", ());
        return Ok(());
    }
    let w_log = 740.0;
    let h_log = 640.0;
    let win = WebviewWindowBuilder::new(
        app,
        SCROLL_PREVIEW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title("Ctrl Ctrl 长截图预览与裁剪")
    .inner_size(w_log, h_log)
    .min_inner_size(560.0, 440.0)
    .resizable(true)
    .maximizable(true)
    .minimizable(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(false)
    .shadow(true)
    .visible(false)
    .center()
    .build()
    .map_err(|e| e.to_string())?;
    window::style_window(&win, window::is_dark());
    if let Some(mon) = monitor_for_rect(app, &win, rect) {
        let work = mon.work_area();
        let scale = mon.scale_factor();
        let wp = (w_log * scale).round() as i32;
        let hp = (h_log * scale).round() as i32;
        let margin = (16.0 * scale).round() as i32;
        let min_x = work.position.x + margin;
        let min_y = work.position.y + margin;
        let max_x = (work.position.x + work.size.width as i32 - wp - margin).max(min_x);
        let max_y = (work.position.y + work.size.height as i32 - hp - margin).max(min_y);
        let cx = (rect.x + rect.width as i32 / 2 - wp / 2).clamp(min_x, max_x);
        let cy = (rect.y + rect.height as i32 / 2 - hp / 2).clamp(min_y, max_y);
        let _ = win.set_position(PhysicalPosition::new(cx, cy));
    }
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

fn crop_rgba_region(
    rgba: &[u8],
    width: u32,
    height: u32,
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
) -> Result<(Cow<'_, [u8]>, u32, u32), String> {
    if width == 0 || height == 0 || rgba.len() != (width as usize) * (height as usize) * 4 {
        return Err("长截图数据无效".into());
    }
    let l = left.min(width.saturating_sub(1));
    let t = top.min(height.saturating_sub(1));
    let r = right.clamp(l + 1, width);
    let b = bottom.clamp(t + 1, height);
    let cw = r - l;
    let ch = b - t;
    let stride = width as usize * 4;
    if cw == width {
        return Ok((Cow::Borrowed(&rgba[t as usize * stride..b as usize * stride]), cw, ch));
    }
    let row_bytes = cw as usize * 4;
    let mut out = Vec::with_capacity(row_bytes * ch as usize);
    for y in t as usize..b as usize {
        let start = y * stride + l as usize * 4;
        out.extend_from_slice(&rgba[start..start + row_bytes]);
    }
    Ok((Cow::Owned(out), cw, ch))
}

fn retain_failed_scroll(slot: &mut Option<RecordedScroll>, recovery: RecordedScroll) -> bool {
    if slot.as_ref().is_some_and(|current| current.id > recovery.id) {
        return false;
    }
    *slot = Some(recovery);
    true
}

fn stitch_final_scroll_frame(d: &mut ScrollData, frame: Vec<u8>, direction: i8) {
    if let Some(matched) = find_vertical_scroll(&d.prev_frame, &frame, d.width, d.frame_h, direction) {
        apply_scroll_frame(d, frame, matched);
    }
}

fn take_session_with_bar<T, W>(
    slot: &mut Option<T>, id: u64, session_id: impl FnOnce(&T) -> u64,
    get_bar: impl FnOnce() -> Option<W>,
) -> Option<(T, Option<W>)> {
    if slot.as_ref().map(session_id) != Some(id) { return None; }
    let bar = get_bar();
    Some((slot.take().unwrap(), bar))
}

fn take_finished_scroll(app: &AppHandle) -> Result<LiveSession, String> {
    let (id, gate) = {
        let mut guard = LIVE.lock();
        let s = guard.as_mut().filter(|s| s.kind == LiveKind::Scroll && !s.encoding)
            .ok_or("当前没有进行中的长截图")?;
        s.encoding = true;
        s.stop.store(true, Ordering::SeqCst);
        s.auto_scroll.store(false, Ordering::SeqCst);
        (s.id, s.scroll_gate.clone())
    };
    let _gate = gate.lock();
    let (mut session, bar) = {
        let mut guard = LIVE.lock();
        take_session_with_bar(&mut guard, id, |s| s.id, || app.get_webview_window(BAR_LABEL))
            .ok_or("长截图已取消")?
    };
    // Retain the old window handle before relinquishing the session. Looking it
    // up again after the final capture or export could target a new bar.
    if let Some(bar) = bar { let _ = bar.destroy(); }
    if session.paused.load(Ordering::SeqCst) { return Ok(session); }
    if let LivePayload::Scroll(d) = &mut session.payload {
        let rect = session.rect;
        if let Ok(frame) = unsafe { screenshot::capture_pixels(rect.x, rect.y, rect.width, rect.height) } {
            stitch_final_scroll_frame(d, frame, session.scroll_dir.load(Ordering::Relaxed));
        }
    }
    Ok(session)
}

#[tauri::command]
pub async fn live_scroll_stop_to_preview(app: AppHandle) -> Result<(), String> {
    let finish_app = app.clone();
    let session = tauri::async_runtime::spawn_blocking(move || take_finished_scroll(&finish_app))
        .await.map_err(|e| e.to_string())??;
    close_border_overlay(&session.border_hwnd);
    let rect = session.rect;
    if let LivePayload::Scroll(d) = session.payload {
        *PREVIEW_SCROLL.lock() = Some(RecordedScroll {
            id: session.id,
            rect,
            width: d.width,
            height: d.height,
            stitched_frames: d.stitched_frames,
            rgba: Arc::new(d.stitched),
        });
        if let Err(err) = open_scroll_preview_window(&app, rect) {
            capture_toast::show(
                &app,
                "warn",
                "无法打开长截图预览窗口",
                err.clone(),
                4200,
                vec![],
                crate::capture_toast::ToastContext::default(),
            );
            return Err(err);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn scroll_preview_get_meta() -> Option<ScrollPreviewMeta> {
    let guard = PREVIEW_SCROLL.lock();
    let s = guard.as_ref()?;
    Some(ScrollPreviewMeta {
        id: s.id,
        width: s.width,
        height: s.height,
        stitched_frames: s.stitched_frames,
    })
}

// Keep each OCR request bounded even when the full stitched image is very large.
fn scroll_ocr_ranges(width: u32, height: u32) -> Result<Vec<(u32, u32)>, String> {
    if width == 0 || width > 16_384 || height == 0 {
        return Err("长截图尺寸不支持本地 OCR".into());
    }
    let rows = (32 * 1024 * 1024 / (width as usize * 4)).clamp(1, 2048) as u32;
    let overlap = (rows / 8).min(128);
    let mut ranges = Vec::new();
    let mut start = 0u32;
    loop {
        let end = start.saturating_add(rows).min(height);
        ranges.push((start, end));
        if end == height { break; }
        start = end - overlap;
    }
    Ok(ranges)
}

#[tauri::command]
pub async fn scroll_preview_ocr(id: u64) -> Result<String, String> {
    let (width, height, rgba) = {
        let guard = PREVIEW_SCROLL.lock();
        let s = guard.as_ref().filter(|s| s.id == id).ok_or("长截图预览已失效")?;
        (s.width, s.height, Arc::clone(&s.rgba))
    };
    let ranges = scroll_ocr_ranges(width, height)?;
    let stride = width as usize * 4;
    if rgba.len() != stride.checked_mul(height as usize).ok_or("长截图尺寸无效")? {
        return Err("长截图像素数据无效".into());
    }
    let cfg = config::get();
    let lang = cfg.ocr_lang.clone();
    let mut lines: Vec<crate::ocr::OcrLine> = Vec::new();
    for (start, end) in ranges {
        let pixels = Arc::new(rgba[start as usize * stride..end as usize * stride].to_vec());
        let result = crate::ocr::recognize(cfg.clone(), pixels, width, end - start,
            "windows".into(), lang.clone(), None).await?;
        for mut line in result.lines {
            line.y += start as f64;
            let duplicate = lines.iter().any(|other| {
                let x = (line.x + line.w).min(other.x + other.w) - line.x.max(other.x);
                let y = (line.y + line.h).min(other.y + other.h) - line.y.max(other.y);
                x > 0.0 && y > 0.0 && x * y >= (line.w * line.h).min(other.w * other.h) * 0.6
                    && line.text.split_whitespace().eq(other.text.split_whitespace())
            });
            if !duplicate { lines.push(line); }
        }
    }
    lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    Ok(lines.into_iter().map(|line| line.text).collect::<Vec<_>>().join("\n"))
}

#[tauri::command]
pub async fn scroll_preview_get_png(id: u64) -> Result<tauri::ipc::Response, String> {
    let (w, h, rgba) = {
        let guard = PREVIEW_SCROLL.lock();
        let s = guard.as_ref().filter(|s| s.id == id).ok_or("长截图预览已失效")?;
        (s.width, s.height, Arc::clone(&s.rgba))
    };
    let png = tauri::async_runtime::spawn_blocking(move || {
        icons::encode_png_fast(w, h, &rgba).ok_or_else(|| "长截图 PNG 编码失败".to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(png))
}

#[tauri::command]
pub async fn scroll_preview_export(
    app: AppHandle,
    id: u64,
    top_px: u32,
    bottom_px: u32,
    left_px: Option<u32>,
    right_px: Option<u32>,
    action: String,
) -> Result<Option<ScrollExportResult>, String> {
    let (rect, rgba, width, height, left, right) = {
        let guard = PREVIEW_SCROLL.lock();
        let s = guard.as_ref().filter(|s| s.id == id).ok_or("长截图预览已失效")?;
        let l = left_px.unwrap_or(0);
        let r = right_px.unwrap_or(s.width);
        if matches!(action.as_str(), "ocr" | "translate") && s.width > 0 && s.height > 0 {
            let left = l.min(s.width - 1);
            let top = top_px.min(s.height - 1);
            let cw = r.clamp(left + 1, s.width) - left;
            let ch = bottom_px.clamp(top + 1, s.height) - top;
            let bytes_len = (cw as usize).saturating_mul(ch as usize).saturating_mul(4);
            if cw > 8192 || ch > 8192 || bytes_len > 64 * 1024 * 1024 {
                return Err(format!(
                    "当前裁剪尺寸 ({cw}×{ch} px) 超过贴图/OCR 上限（单边 8192 px 且 64 MB 以内），请先拖动图上裁切线缩小范围，或直接复制/保存整张长图"
                ));
            }
        }
        (s.rect, Arc::clone(&s.rgba), s.width, s.height, l, r)
    };
    let app_clone = app.clone();
    let act = action.clone();
    let res = tauri::async_runtime::spawn_blocking(move || -> Result<Option<ScrollExportResult>, String> {
        let (cropped, cw, ch) = crop_rgba_region(&rgba, width, height, left, top_px, right, bottom_px)?;
        match act.as_str() {
            "copy" => {
                arboard::Clipboard::new()
                    .and_then(|mut c| {
                        c.set_image(arboard::ImageData {
                            width: cw as usize,
                            height: ch as usize,
                            bytes: Cow::Borrowed(&cropped),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                Ok(Some(ScrollExportResult {
                    path: None,
                    size_bytes: None,
                    clipboard_error: None,
                    width: cw,
                    height: ch,
                }))
            }
            "save" => {
                let path = screenshot::quick_save(&cropped, cw, ch)?;
                let clipboard_error = clipboard::copy_files(&[&path]).err().map(|e| e.to_string());
                let size_bytes = std::fs::metadata(&path).ok().map(|m| m.len());
                Ok(Some(ScrollExportResult {
                    path: Some(path),
                    size_bytes,
                    clipboard_error,
                    width: cw,
                    height: ch,
                }))
            }
            "save_as" => {
                let _topmost = TopmostPauseGuard::pause(
                    app_clone.get_webview_window(SCROLL_PREVIEW_LABEL),
                );
                let Some(path) = screenshot::save_as(&cropped, cw, ch)? else {
                    return Ok(None);
                };
                let clipboard_error = clipboard::copy_files(&[&path]).err().map(|e| e.to_string());
                let size_bytes = std::fs::metadata(&path).ok().map(|m| m.len());
                Ok(Some(ScrollExportResult {
                    path: Some(path),
                    size_bytes,
                    clipboard_error,
                    width: cw,
                    height: ch,
                }))
            }
            "pin" | "ocr" | "translate" => {
                let mode = match act.as_str() {
                    "ocr" => pin::PinMode::Ocr,
                    "translate" => pin::PinMode::Translate,
                    _ => pin::PinMode::Pin,
                };
                let _ = pin::create_image_pin(&app_clone, cropped.into_owned(), cw, ch, rect.x, rect.y, mode)?;
                Ok(Some(ScrollExportResult {
                    path: None,
                    size_bytes: None,
                    clipboard_error: None,
                    width: cw,
                    height: ch,
                }))
            }
            _ => Err("不支持的长截图导出操作".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    if res.is_some() && matches!(action.as_str(), "pin" | "ocr" | "translate") {
        close_scroll_preview(&app, Some(id));
    }
    Ok(res)
}

#[tauri::command]
pub fn scroll_preview_close(app: AppHandle, id: Option<u64>) {
    if let Some(id) = id {
        close_scroll_preview(&app, Some(id));
    } else {
        let slot = PREVIEW_SCROLL.lock();
        if slot.is_none() {
            if let Some(win) = app.get_webview_window(SCROLL_PREVIEW_LABEL) {
                let _ = win.destroy();
            }
        }
    }
}

#[tauri::command]
pub async fn live_finish(app: AppHandle, action: String) -> Result<Option<String>, String> {
    // For GIF, redirect finish to the preview window if called via shortcut/legacy path.
    let is_gif = LIVE
        .lock()
        .as_ref()
        .is_some_and(|s| s.kind == LiveKind::Gif);
    if is_gif {
        live_gif_stop_to_preview(app)?;
        return Ok(None);
    }

    let finish_app = app.clone();
    let session = tauri::async_runtime::spawn_blocking(move || take_finished_scroll(&finish_app))
        .await.map_err(|e| e.to_string())??;
    let recovery = match session.payload {
        LivePayload::Scroll(d) => RecordedScroll {
            id: session.id, rect: session.rect, width: d.width, height: d.height,
            stitched_frames: d.stitched_frames, rgba: Arc::new(d.stitched),
        },
        LivePayload::Gif(_) => return Err("请使用 GIF 预览导出".into()),
    };
    close_border_overlay(&session.border_hwnd);
    let app_clone = app.clone();
    let (width, height) = (recovery.width, recovery.height);
    let pixels = recovery.rgba.clone();
    let res = tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        match action.as_str() {
            "copy" => {
                arboard::Clipboard::new()
                    .and_then(|mut c| {
                        c.set_image(arboard::ImageData {
                            width: width as usize,
                            height: height as usize,
                            bytes: Cow::Borrowed(pixels.as_slice()),
                        })
                    })
                    .map_err(|e| e.to_string())?;
                capture_toast::show(
                    &app_clone,
                    "success",
                    "长截图已复制到剪贴板",
                    format!("尺寸 {}×{} px", width, height),
                    2800,
                    vec![],
                    crate::capture_toast::ToastContext::default(),
                );
                Ok(None)
            }
            "save" => {
                let path = screenshot::quick_save(pixels.as_slice(), width, height)?;
                let clipboard_error = clipboard::copy_files(&[&path]).err().map(|e| e.to_string());
                let name = Path::new(&path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&path)
                    .to_string();
                capture_toast::show(
                    &app_clone,
                    if clipboard_error.is_some() { "warn" } else { "success" },
                    if clipboard_error.is_some() { "长截图已保存，复制文件失败" } else { "长截图已保存并复制文件" },
                    match clipboard_error { Some(e) => format!("{name} · {e}"), None => format!("{name} ({}×{})", width, height) },
                    3800,
                    vec![ToastAction {
                        id: "reveal".into(),
                        label: "打开目录".into(),
                        primary: false,
                    }],
                    crate::capture_toast::ToastContext { reveal_path: Some(path.clone()), ocr_ctx: None, ..Default::default() },
                );
                Ok(Some(path))
            }
            "pin" => {
                let pin_id = pin::create_image_pin(
                    &app_clone,
                    pixels.as_ref().clone(),
                    width,
                    height,
                    session.rect.x,
                    session.rect.y,
                    pin::PinMode::Pin,
                )?;
                Ok(Some(pin_id))
            }
            _ => Err("不支持的长截图完成操作".into()),
        }
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));

    if let Err(ref err) = res {
        let rect = recovery.rect;
        if retain_failed_scroll(&mut PREVIEW_SCROLL.lock(), recovery) {
            let _ = open_scroll_preview_window(&app, rect);
        }
        capture_toast::show(
            &app,
            "warn",
            "长截图处理失败",
            err.clone(),
            4500,
            vec![],
            crate::capture_toast::ToastContext::default(),
        );
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gif_export_reads_preview_options() {
        let request: GifExportRequest = serde_json::from_value(serde_json::json!({
            "startFrame": 0, "endFrame": 99, "maxDim": 320, "speedMul": 1,
            "quality": "medium", "loopCount": 3, "action": "save"
        })).unwrap();
        assert_eq!((request.start_frame, request.end_frame, request.max_dim), (0, 99, 320));
        assert_eq!(request.speed_mul, 1.0);
        assert_eq!(request.loop_count, Some(3));
        assert_eq!(request.quality, "medium");
        assert_eq!(request.action, "save");
    }

    #[test]
    fn slow_finish_keeps_the_old_bar_handle_when_a_new_session_starts() {
        let old_bar = Arc::new(AtomicBool::new(false));
        let new_bar = Arc::new(AtomicBool::new(false));
        let mut session = Some(1u64);
        let (_, captured_bar) = take_session_with_bar(&mut session, 1, |s| *s, || Some(old_bar.clone())).unwrap();
        session = Some(2);
        captured_bar.unwrap().store(true, Ordering::SeqCst);
        assert!(old_bar.load(Ordering::SeqCst));
        assert!(!new_bar.load(Ordering::SeqCst));
        assert!(take_session_with_bar(&mut session, 1, |s| *s, || Some(new_bar.clone())).is_none());
        assert_eq!(session, Some(2));
    }

    #[test]
    fn stale_gif_close_cannot_remove_a_new_preview() {
        let mut slot = Some(RecordedGif {
            id: 2, rect: RectPx { x: 0, y: 0, width: 1, height: 1 },
            width: 1, height: 1, preview_width: 1, preview_height: 1,
            fps: 10, capture_cursor: false, countdown_enabled: false,
            frames: Arc::new(vec![(vec![0; 4], 10)]),
        });
        assert!(!take_gif_preview_if(&mut slot, Some(1)));
        assert_eq!(slot.as_ref().unwrap().id, 2);
        assert!(take_gif_preview_if(&mut slot, Some(2)));
        assert!(slot.is_none());
    }

    #[test]
    fn stale_scroll_close_cannot_remove_a_new_preview() {
        let mut slot = Some(RecordedScroll {
            id: 2, rect: RectPx { x: 0, y: 0, width: 1, height: 1 },
            width: 1, height: 1, stitched_frames: 1, rgba: Arc::new(vec![0; 4]),
        });
        assert!(!take_scroll_preview_if(&mut slot, Some(1)));
        assert_eq!(slot.as_ref().unwrap().id, 2);
        assert!(take_scroll_preview_if(&mut slot, Some(2)));
        assert!(slot.is_none());
    }

    #[test]
    fn gif_full_budget_extends_static_frame_until_allocation_is_needed() {
        let mut data = GifData { width: 1, height: 1, frames: Vec::new(), raw_bytes: 0, last_provisional: false };
        let a = vec![1; 4];
        assert!(push_gif_frame_with_limits(&mut data, a.clone(), 10, 10, false, 1, 4));
        for _ in 0..50 {
            assert!(push_gif_frame_with_limits(&mut data, a.clone(), 10, 10, false, 1, 4));
        }
        assert_eq!(data.frames.len(), 1);
        assert_eq!(data.frames[0].1, 500);
        assert!(!push_gif_frame_with_limits(&mut data, vec![2; 4], 10, 10, false, 1, 4));
        assert_eq!(data.frames[0].1, 510);
    }

    #[test]
    fn gif_encoding_preserves_long_static_delays_and_slow_speed() {
        let frames = vec![(vec![255; 8 * 8 * 4], 30_000)];
        let encoded = encode_gif_range(8, 8, &frames, GifEncodeOptions { max_dim: 0, speed_mul: 0.25, speed_quality: 15, loop_count: 0 }, &AtomicBool::new(false), |_, _| {}).unwrap();
        let mut reader = gif::DecodeOptions::new().read_info(std::io::Cursor::new(encoded)).unwrap();
        let mut duration = 0u32;
        while let Some(frame) = reader.read_next_frame().unwrap() { duration += frame.delay as u32; }
        assert_eq!(duration, 120_000);
    }

    #[test]
    fn scroll_ocr_segments_cover_long_images_with_bounded_overlaps() {
        for width in [1920, 8192, 16384] {
            let ranges = scroll_ocr_ranges(width, 20_000).unwrap();
            assert_eq!(ranges.first().unwrap().0, 0);
            assert_eq!(ranges.last().unwrap().1, 20_000);
            for &(start, end) in &ranges {
                assert!(end > start);
                assert!((end - start) as usize * width as usize * 4 <= 32 * 1024 * 1024);
            }
            assert!(ranges.windows(2).all(|pair| pair[1].0 < pair[0].1 && pair[1].0 > pair[0].0));
        }
        assert!(scroll_ocr_ranges(0, 100).is_err());
        assert!(scroll_ocr_ranges(16_385, 100).is_err());
    }

    #[test]
    fn failed_scroll_recovery_keeps_pixels_and_preserves_newer_preview() {
        let make = |id, pixel| RecordedScroll {
            id, rect: RectPx { x: 0, y: 0, width: 1, height: 1 },
            width: 1, height: 1, stitched_frames: 1,
            rgba: Arc::new(vec![pixel; 4]),
        };
        let mut slot = None;
        assert!(retain_failed_scroll(&mut slot, make(2, 42)));
        assert_eq!(&*slot.as_ref().unwrap().rgba, &[42; 4]);
        assert!(!retain_failed_scroll(&mut slot, make(1, 9)));
        assert_eq!(&*slot.unwrap().rgba, &[42; 4]);
    }

    #[test]
    fn undo_restores_pixels_after_sticky_edges_and_reverse_movement() {
        for delta in [-2, 2] {
            let pixels: Vec<u8> = (0..24).collect();
            let mut data = ScrollData { width: 1, height: 6, stitched: pixels.clone(), viewport_y: 0,
                prev_frame: pixels.clone(), frame_h: 6, stitched_frames: 1, stagnant_auto: 0, last_dir: 0 };
            let m = ScrollMatch { delta, sticky_top: 1, sticky_bot: 1 };
            let undo = ScrollUndo::before(&data, &m);
            assert_eq!(undo.edge.len(), 4);
            assert_eq!(apply_scroll_frame(&mut data, vec![250; 24], m), ScrollApply::Extended);
            let back = ScrollMatch { delta: -delta, sticky_top: 0, sticky_bot: 0 };
            assert_eq!(apply_scroll_frame(&mut data, vec![100; 24], back), ScrollApply::Moved);
            undo.restore(&mut data);
            assert_eq!(data.stitched, pixels);
            assert_eq!(data.prev_frame, pixels);
            assert_eq!((data.height, data.viewport_y, data.stitched_frames), (6, 0, 1));
        }
    }

    #[test]
    fn final_scroll_capture_stitches_pending_wheel_movement() {
        let (w, h) = (64u32, 100u32);
        let stride = w as usize * 4;
        let mut document = vec![0; stride * 150];
        for y in 0..150usize {
            for x in 0..w as usize {
                let i = y * stride + x * 4;
                document[i] = ((y * 7 + x * 3) % 251) as u8;
                document[i + 1] = ((y * 13 + x * 5) % 241) as u8;
                document[i + 2] = ((y * 19 + x * 11) % 239) as u8;
                document[i + 3] = 255;
            }
        }
        let first = document[..100 * stride].to_vec();
        let mut data = ScrollData { width: w, height: h, stitched: first.clone(), viewport_y: 0,
            prev_frame: first, frame_h: h, stitched_frames: 1, stagnant_auto: 0, last_dir: 0 };
        stitch_final_scroll_frame(&mut data, document[30 * stride..130 * stride].to_vec(), 1);
        assert_eq!(data.height, 130);
        assert_eq!(data.stitched, document[..130 * stride]);
    }

    #[test]
    fn gif_resume_preserves_static_duration_and_unsampled_pixel_changes() {
        let (w, h) = (400, 200);
        let a = vec![0; w * h * 4];
        let mut b = a.clone();
        b[(w + 1) * 4] = 16;
        let mut data = GifData { width: w as u32, height: h as u32, frames: Vec::new(),
            raw_bytes: 0, last_provisional: false };
        push_gif_frame(&mut data, a.clone(), 10, 10, false);
        push_gif_frame(&mut data, a.clone(), 10, 10, false);
        push_gif_frame(&mut data, a.clone(), 10, 10, false);
        push_gif_frame(&mut data, a.clone(), 100, 10, true);
        push_gif_frame(&mut data, a, 10, 10, false);
        assert_eq!(data.frames.iter().map(|f| f.1 as u32).sum::<u32>(), 30);
        push_gif_frame(&mut data, b.clone(), 10, 10, false);
        assert_eq!(data.frames.last().unwrap().0, b);
    }

    #[test]
    fn vertical_overlap_detects_exact_scroll_delta() {
        let w = 64u32;
        let h = 100u32;
        let mut full = vec![0u8; (w * 180 * 4) as usize];
        for y in 0..180u32 {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                full[i] = ((y * 7 + x * 3) % 251) as u8;
                full[i + 1] = ((y * 13 + x * 5) % 241) as u8;
                full[i + 2] = ((y * 19 + x * 11) % 239) as u8;
                full[i + 3] = 255;
            }
        }
        let stride = (w * 4) as usize;
        let top = full[0..h as usize * stride].to_vec();
        let dy = 30usize;
        let lower = full[dy * stride..(dy + h as usize) * stride].to_vec();
        assert_eq!(find_vertical_scroll(&top, &lower, w, h, 0).map(|m| m.delta), Some(30));
        assert_eq!(find_vertical_scroll(&lower, &top, w, h, 0).map(|m| m.delta), Some(-30));
        assert_eq!(find_vertical_scroll(&top, &top, w, h, 0), None);
        // Large jump (~70% of viewport height) still matches accurately.
        let big = full[70 * stride..(70 + h as usize) * stride].to_vec();
        assert_eq!(find_vertical_scroll(&top, &big, w, h, 0).map(|m| m.delta), Some(70));
        assert_eq!(find_vertical_scroll(&big, &top, w, h, 0).map(|m| m.delta), Some(-70));
    }

    #[test]
    fn vertical_scroll_handles_sparse_pages_and_rejects_static_flicker() {
        let w = 200u32;
        let h = 120u32;
        let stride = (w * 4) as usize;
        // Mostly dark background with sparse short text bars (~2% pixel coverage).
        let mut full = vec![30u8; (w * 200 * 4) as usize];
        for y in 0..200u32 {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                full[i + 3] = 255;
                if (y % 29 == 5 || y % 29 == 6) && (24..72).contains(&x) {
                    full[i] = (180 + (y % 50)) as u8;
                    full[i + 1] = (140 + (x % 60)) as u8;
                    full[i + 2] = 210;
                }
            }
        }
        let top = full[0..h as usize * stride].to_vec();
        let lower = full[24 * stride..(24 + h as usize) * stride].to_vec();
        assert_eq!(find_vertical_scroll(&top, &lower, w, h, 0).map(|m| m.delta), Some(24));
        assert_eq!(find_vertical_scroll(&lower, &top, w, h, 0).map(|m| m.delta), Some(-24));

        // Local hover/flicker patch anywhere (top, middle, bottom) on an un-scrolled page must NOT falsely stitch.
        for (y0, y1) in [(6usize, 22usize), (40, 56), (98, 114)] {
            let mut hovered = top.clone();
            for y in y0..y1 {
                for x in 30..80usize {
                    let i = y * stride + x * 4;
                    hovered[i] = 240;
                    hovered[i + 1] = 200;
                    hovered[i + 2] = 80;
                }
            }
            assert_eq!(
                find_vertical_scroll(&top, &hovered, w, h, 0),
                None,
                "static hover patch {y0}..{y1} must not trigger scroll match"
            );
        }
    }

    #[test]
    fn apply_scroll_frame_handles_upward_prepend_and_rollback() {
        let w = 16u32;
        let h = 40u32;
        let stride = (w * 4) as usize;
        let mut full = vec![0u8; (w * 90 * 4) as usize];
        for y in 0..90u32 {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                full[i] = y as u8;
                full[i + 1] = x as u8;
                full[i + 2] = 170;
                full[i + 3] = 255;
            }
        }
        let slice = |y: usize| full[y * stride..(y + h as usize) * stride].to_vec();
        let mv = |delta: i32| ScrollMatch { delta, sticky_top: 0, sticky_bot: 0 };
        // Start near the bottom (rows 50..90) and scroll upward to rows 0..40.
        let mut d = ScrollData {
            width: w,
            height: h,
            stitched: slice(50),
            viewport_y: 0,
            prev_frame: slice(50),
            frame_h: h,
            stitched_frames: 1,
            stagnant_auto: 0,
            last_dir: 0,
        };
        assert_eq!(apply_scroll_frame(&mut d, slice(30), mv(-20)), ScrollApply::Extended);
        assert_eq!(d.height, 60);
        assert_eq!(d.viewport_y, 0);
        // Roll back downward over already-captured content: no duplicate pixels appended.
        assert_eq!(apply_scroll_frame(&mut d, slice(40), mv(10)), ScrollApply::Moved);
        assert_eq!(d.height, 60);
        assert_eq!(d.viewport_y, 10);
        // Scroll upward past the previous top (from row 40 -> row 10, delta = -30; 20px new above row 30).
        assert_eq!(apply_scroll_frame(&mut d, slice(10), mv(-30)), ScrollApply::Extended);
        assert_eq!(d.height, 80);
        assert_eq!(d.viewport_y, 0);
        // Verify pixel-exact match with rows 10..90 of the full document.
        assert_eq!(d.stitched, full[10 * stride..90 * stride]);
    }

    #[test]
    fn long_scroll_alternates_directions_and_keeps_a_single_copy_of_every_row() {
        let (w, h, top, bottom) = (320usize, 360usize, 40usize, 32usize);
        let stride = w * 4;
        let body = h - top - bottom;
        // Repeating table grid with row-specific content, a fixed header and a fixed footer.
        let mut document = vec![255u8; stride * (body + 2880)];
        for (y, row) in document.chunks_exact_mut(stride).enumerate() {
            for (x, pixel) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let c = if x % 80 == 0 || y % 24 == 0 { 205 }
                    else if x < 38 || (4..18).contains(&(y % 24)) && x % 80 < 45 {
                        ((y * 19 + x * 17 + y / 24 * 53) % 170) as u8
                    } else { 246 };
                pixel.copy_from_slice(&[c, c, c, 255]);
            }
        }
        let frame = |offset: usize| {
            let mut image = vec![21; h * stride];
            image[top * stride..(h - bottom) * stride]
                .copy_from_slice(&document[offset * stride..(offset + body) * stride]);
            image[(h - bottom) * stride..].fill(55);
            image
        };
        let mut position = 1440;
        let mut capture = ScrollData { width: w as u32, height: h as u32,
            stitched: frame(position), viewport_y: 0, prev_frame: frame(position),
            frame_h: h as u32, stitched_frames: 1, stagnant_auto: 0, last_dir: 0 };
        for next in (0..1440).step_by(120).rev().chain((120..=2880).step_by(120)) {
            let image = frame(next);
            let delta = next as i32 - position as i32;
            let movement = find_vertical_scroll(&capture.prev_frame, &image, w as u32, h as u32, delta.signum() as i8).unwrap();
            assert_eq!(movement.delta, delta, "viewport {position} -> {next}");
            apply_scroll_frame(&mut capture, image, movement);
            position = next;
        }
        assert_eq!(capture.height as usize, h + 2880);
        assert!(capture.stitched[..top * stride].iter().all(|&b| b == 21));
        assert!(capture.stitched[top * stride..(top + body + 2880) * stride] == document);
        assert!(capture.stitched[(top + body + 2880) * stride..].iter().all(|&b| b == 55));
    }

    #[test]
    fn sticky_header_and_footer_are_not_duplicated_when_stitching() {
        let w = 80u32;
        let h = 120u32;
        let stride = (w * 4) as usize;
        let hdr_h = 20usize;
        let ftr_h = 18usize;
        let body_h = h as usize - hdr_h - ftr_h;

        let mut doc = vec![0u8; (w as usize) * 200 * 4];
        for y in 0..200usize {
            for x in 0..w as usize {
                let i = y * stride + x * 4;
                doc[i] = ((y * 11 + x * 3) % 240) as u8;
                doc[i + 1] = ((y * 17 + x * 7) % 230) as u8;
                doc[i + 2] = ((y * 5 + x * 13) % 220) as u8;
                doc[i + 3] = 255;
            }
        }
        let make_frame = |doc_top: usize| {
            let mut f = vec![0u8; h as usize * stride];
            // Sticky header (distinct solid accent band)
            for y in 0..hdr_h {
                for x in 0..w as usize {
                    let i = y * stride + x * 4;
                    f[i] = 40;
                    f[i + 1] = 90;
                    f[i + 2] = 200;
                    f[i + 3] = 255;
                }
            }
            // Scrollable body
            f[hdr_h * stride..(hdr_h + body_h) * stride]
                .copy_from_slice(&doc[doc_top * stride..(doc_top + body_h) * stride]);
            // Sticky footer (distinct band)
            for y in (h as usize - ftr_h)..h as usize {
                for x in 0..w as usize {
                    let i = y * stride + x * 4;
                    f[i] = 210;
                    f[i + 1] = 80;
                    f[i + 2] = 50;
                    f[i + 3] = 255;
                }
            }
            f
        };

        // 1. Upward scroll with sticky header: header must appear only ONCE at top.
        let f_bot = make_frame(40);
        let f_top = make_frame(10);
        let m_up = find_vertical_scroll(&f_bot, &f_top, w, h, 0).expect("upward match");
        assert_eq!(m_up.delta, -30);
        assert_eq!(m_up.sticky_top, hdr_h);
        let mut up_data = ScrollData {
            width: w,
            height: h,
            stitched: f_bot.clone(),
            viewport_y: 0,
            prev_frame: f_bot,
            frame_h: h,
            stitched_frames: 1,
            stagnant_auto: 0,
            last_dir: 0,
        };
        assert_eq!(apply_scroll_frame(&mut up_data, f_top, m_up), ScrollApply::Extended);
        assert_eq!(up_data.height, h + 30);
        // Rows hdr_h .. hdr_h + 30 + body_h must exactly equal doc[10 .. 40 + body_h] with no repeated header!
        let stitched_body = &up_data.stitched[hdr_h * stride..(hdr_h + 30 + body_h) * stride];
        assert_eq!(stitched_body, &doc[10 * stride..(40 + body_h) * stride]);

        // 2. Downward scroll with sticky footer: footer must appear only ONCE at bottom.
        let f1 = make_frame(10);
        let f2 = make_frame(40);
        let m_dn = find_vertical_scroll(&f1, &f2, w, h, 0).expect("downward match");
        assert_eq!(m_dn.delta, 30);
        assert_eq!(m_dn.sticky_bot, ftr_h);
        let mut dn_data = ScrollData {
            width: w,
            height: h,
            stitched: f1.clone(),
            viewport_y: 0,
            prev_frame: f1,
            frame_h: h,
            stitched_frames: 1,
            stagnant_auto: 0,
            last_dir: 0,
        };
        assert_eq!(apply_scroll_frame(&mut dn_data, f2, m_dn), ScrollApply::Extended);
        assert_eq!(dn_data.height, h + 30);
        let dn_body = &dn_data.stitched[hdr_h * stride..(hdr_h + 30 + body_h) * stride];
        assert_eq!(dn_body, &doc[10 * stride..(40 + body_h) * stride]);

        // 3. Round-trip: scroll down first, then reverse upward past the starting point with BOTH sticky bars.
        let f_start = make_frame(40);
        let f_down = make_frame(70);
        let f_up = make_frame(10);
        let mut rt = ScrollData {
            width: w,
            height: h,
            stitched: f_start.clone(),
            viewport_y: 0,
            prev_frame: f_start.clone(),
            frame_h: h,
            stitched_frames: 1,
            stagnant_auto: 0,
            last_dir: 0,
        };
        let m1 = find_vertical_scroll(&f_start, &f_down, w, h, 0).expect("rt down");
        assert_eq!(m1.delta, 30);
        assert_eq!(apply_scroll_frame(&mut rt, f_down.clone(), m1), ScrollApply::Extended);
        let m2 = find_vertical_scroll(&f_down, &f_up, w, h, 0).expect("rt up");
        assert_eq!(m2.delta, -60);
        assert_eq!(apply_scroll_frame(&mut rt, f_up, m2), ScrollApply::Extended);
        assert_eq!(rt.height, h + 60);
        let rt_body = &rt.stitched[hdr_h * stride..(hdr_h + 60 + body_h) * stride];
        assert_eq!(rt_body, &doc[10 * stride..(70 + body_h) * stride]);
    }

    #[test]
    fn gif_encoder_produces_valid_gif89a_and_supports_cancel() {
        let cancel = AtomicBool::new(false);
        let f1 = vec![255u8; 8 * 8 * 4];
        let f2 = vec![0u8; 8 * 8 * 4];
        let mut progress = 0;
        let bytes = encode_gif_range(8, 8, &[(f1.clone(), 10), (f2.clone(), 10)], GifEncodeOptions { max_dim: 0, speed_mul: 1.0, speed_quality: 15, loop_count: 0 }, &cancel, |d, _| {
            progress = d;
        })
        .unwrap();
        assert!(bytes.starts_with(b"GIF89a"));
        assert_eq!(progress, 2);

        assert!(encode_gif_range(8, 8, &[(f1.clone(), 10), (f2, 10)], GifEncodeOptions { max_dim: 0, speed_mul: 1.0, speed_quality: 15, loop_count: 0 }, &cancel, |done, total| {
            if done == total { cancel.store(true, Ordering::SeqCst); }
        }).is_err());
        assert!(encode_gif_range(8, 8, &[(f1, 10)], GifEncodeOptions { max_dim: 0, speed_mul: 1.0, speed_quality: 15, loop_count: 0 }, &cancel, |_, _| {}).is_err());
    }

    #[test]
    fn gif_delta_encoder_uses_subrects_coalesces_duplicates_and_decodes_cleanly() {
        let cancel = AtomicBool::new(false);
        let (w, h) = (120u32, 80u32);
        let base = vec![40u8; (w * h * 4) as usize];
        let mut moved = base.clone();
        for y in 20..30usize {
            for x in 50..62usize {
                let i = (y * w as usize + x) * 4;
                moved[i] = 230;
                moved[i + 1] = 80;
                moved[i + 2] = 60;
                moved[i + 3] = 255;
            }
        }
        // Include a 1x1 pixel change too to verify tiny dirty-rect padding doesn't break NeuQuant.
        let mut tiny = moved.clone();
        let ti = (10 * w as usize + 10) * 4;
        tiny[ti] = 250;
        tiny[ti + 1] = 250;
        tiny[ti + 2] = 250;
        tiny[ti + 3] = 255;

        let frames = vec![
            (base.clone(), 10u16),
            (base.clone(), 10u16), // identical duplicate -> should coalesce into frame 0 (delay 20)
            (moved, 8u16),
            (tiny, 8u16),
        ];
        for speed_q in [5, 12, 22] {
            let bytes = encode_gif_range(w, h, &frames, GifEncodeOptions { max_dim: 0, speed_mul: 1.0, speed_quality: speed_q, loop_count: 0 }, &cancel, |_, _| {}).unwrap();
            let mut dec = gif::DecodeOptions::new();
            dec.set_color_output(gif::ColorOutput::RGBA);
            let mut reader = dec.read_info(std::io::Cursor::new(&bytes)).unwrap();
            assert_eq!((reader.width(), reader.height()), (w as u16, h as u16));
            let mut decoded = Vec::new();
            while let Some(fr) = reader.read_next_frame().unwrap() {
                decoded.push((fr.left, fr.top, fr.width, fr.height, fr.delay, fr.dispose));
            }
            // Duplicate frame 1 coalesced -> 3 encoded frames total, exact total delay = 36cs.
            assert_eq!(decoded.len(), 3);
            assert_eq!(decoded[0].4, 20);
            assert_eq!(decoded.iter().map(|f| f.4).sum::<u16>(), 36);
            // Frame 1 (moved 12x10 patch) must be a localized sub-rect, much smaller than 120x80.
            assert!(decoded[1].2 <= 16 && decoded[1].3 <= 16);
            assert_eq!(decoded[1].5, gif::DisposalMethod::Keep);
            // Frame 2 (1x1 change) must fit inside canvas bounds.
            assert!(decoded[2].0 + decoded[2].2 <= w as u16);
            assert!(decoded[2].1 + decoded[2].3 <= h as u16);
        }
    }

    #[test]
    fn gif_frame_timing_preserves_exact_duration_without_double_counting() {
        let (w, h) = (32u32, 32u32);
        let a = vec![20u8; (w * h * 4) as usize];
        let b = vec![220u8; (w * h * 4) as usize];
        let mut c = vec![20u8; (w * h * 4) as usize];
        // A small cursor movement in a corner is a distinct frame.
        for y in 2..4usize {
            for x in 2..4usize {
                let i = (y * w as usize + x) * 4;
                c[i] = 250;
                c[i + 1] = 250;
                c[i + 2] = 250;
                c[i + 3] = 255;
            }
        }

        let mut d = GifData {
            width: w,
            height: h,
            frames: Vec::new(),
            raw_bytes: 0,
            last_provisional: false,
        };
        // t=0: A, t=10: A, t=20: A, t=30: B, t=40: C -> A=30cs, B=10cs, C=10cs (total 50cs).
        push_gif_frame(&mut d, a.clone(), 10, 10, false);
        push_gif_frame(&mut d, a.clone(), 10, 10, false);
        push_gif_frame(&mut d, a.clone(), 10, 10, false);
        push_gif_frame(&mut d, b.clone(), 10, 10, false);
        push_gif_frame(&mut d, c.clone(), 10, 10, false);
        let delays: Vec<u16> = d.frames.iter().map(|(_, cs)| *cs).collect();
        assert_eq!(delays, vec![30, 10, 10]);

        // After pause/resume, pre-pause frame C must NOT absorb pause duration.
        push_gif_frame(&mut d, a.clone(), 100, 10, true);
        let delays_after: Vec<u16> = d.frames.iter().map(|(_, cs)| *cs).collect();
        assert_eq!(delays_after, vec![30, 10, 10, 10]);
    }

    #[test]
    fn bilinear_downscale_preserves_bounds() {
        let src = vec![128u8; 100 * 50 * 4];
        let (out, dw, dh) = downscale_rgba_bilinear(&src, 100, 50, 50);
        assert_eq!((dw, dh), (50, 25));
        assert_eq!(out.len(), 50 * 25 * 4);
        assert_eq!(out[0], 128);
        assert_eq!(out[3], 255);
        let (pin, _, _) = resize_pixels(&src, 100, 50, 50, true);
        assert_eq!(pin[3], 128);
    }

    #[test]
    fn scroll_crop_extracts_exact_vertical_slice() {
        let w = 4u32;
        let h = 6u32;
        let mut src = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                src[i] = y as u8;
                src[i + 1] = x as u8;
                src[i + 2] = 99;
                src[i + 3] = 255;
            }
        }
        let (rows, _, _) = crop_rgba_region(&src, w, h, 0, 2, w, 5).unwrap();
        assert!(matches!(rows, Cow::Borrowed(_)));
        assert_eq!(&*rows, &src[2 * w as usize * 4..5 * w as usize * 4]);
        let (cropped, cw, ch) = crop_rgba_region(&src, w, h, 1, 2, 3, 5).unwrap();
        assert_eq!((cw, ch), (2, 3));
        assert_eq!(&cropped[0..4], &[2, 1, 99, 255]);
        assert_eq!(&cropped[4..8], &[2, 2, 99, 255]);
        let last = cropped.len() - 4;
        assert_eq!(&cropped[last..], &[4, 2, 99, 255]);
    }
}
