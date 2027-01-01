//! Bounded, in-memory pin windows and recovery.
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    io::BufReader,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock,
    },
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use windows::Win32::{
    Foundation::{HWND, POINT},
    UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{
            GetCursorPos, GetGUIThreadInfo, GetSystemMetrics, GetWindowLongW,
            GetWindowThreadProcessId, SetLayeredWindowAttributes, SetWindowDisplayAffinity,
            SetWindowLongW, GUITHREADINFO, GUI_INMOVESIZE, GWL_EXSTYLE, LWA_ALPHA, SM_SWAPBUTTON,
            WDA_EXCLUDEFROMCAPTURE, WS_EX_LAYERED,
        },
    },
};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_SIDE: u32 = 8192;
const ACTIVE_COUNT: usize = 20;
const ACTIVE_BYTES: usize = 256 * 1024 * 1024;
const HISTORY_BYTES: usize = 128 * 1024 * 1024;
const HISTORY_COUNT: usize = 10;
const PIN_BAR_LABEL: &str = "pin-bar";
const PIN_BAR_IMG_W: f64 = 268.0;
const PIN_BAR_TXT_W: f64 = 178.0;
const PIN_BAR_TXT_NOTR_W: f64 = 136.0;
const PIN_BAR_H: f64 = 34.0;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static PINS: LazyLock<Mutex<HashMap<String, PinItem>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static HISTORY: LazyLock<Mutex<VecDeque<PinItem>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));
static PIN_BAR: LazyLock<Mutex<PinBarState>> =
    LazyLock::new(|| Mutex::new(PinBarState::default()));
static PIN_BAR_CREATE: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct PinBarPayload {
    pub pin_id: String,
    pub kind: &'static str,
    pub has_text: bool,
    pub locked: bool,
}

#[derive(Default)]
struct PinBarState {
    target_id: Option<String>,
    payload: Option<PinBarPayload>,
    bar_hovered: bool,
    measured_key: Option<(&'static str, bool, bool)>,
    measured_w: f64,
    measured_h: f64,
    bar_rect: Option<(i32, i32, u32, u32)>,
    generation: u64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PinMode {
    Pin,
    Ocr,
    Translate,
}
impl PinMode {
    fn parse(s: &str) -> Result<Self, String> {
        match s {
            "pin" => Ok(Self::Pin),
            "ocr" => Ok(Self::Ocr),
            "translate" => Ok(Self::Translate),
            _ => Err("无效的贴图模式".into()),
        }
    }
}
#[derive(Clone)]
enum Content {
    Image {
        rgba: Arc<Vec<u8>>,
        width: u32,
        height: u32,
    },
    Text(String),
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct PinGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct PinView {
    rotation: i32,
    flip_x: bool,
    flip_y: bool,
    gray: bool,
    invert: bool,
    previous: Option<PinGeometry>,
}
#[derive(Clone, Copy, Serialize)]
struct PinPosition {
    x: i32,
    y: i32,
}
#[derive(Clone)]
struct PinItem {
    content: Content,
    mode: PinMode,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    opacity: f64,
    click_through: bool,
    locked: bool,
    dock: bool,
    docked_hidden: bool,
    dock_animating: bool,
    view: PinView,
    dock_generation: u64,
}
impl PinItem {
    fn bytes(&self) -> usize {
        match &self.content {
            Content::Image { rgba, .. } => rgba.len(),
            Content::Text(s) => s.len(),
        }
    }
}
#[derive(Serialize)]
pub struct PinInit {
    kind: &'static str,
    mode: PinMode,
    text: Option<String>,
    image_width: u32,
    image_height: u32,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    scale_factor: f64,
    opacity: f64,
    locked: bool,
    dock: bool,
    view: PinView,
}
fn valid_image(w: u32, h: u32, len: usize) -> bool {
    w > 0
        && h > 0
        && w <= MAX_SIDE
        && h <= MAX_SIDE
        && (w as usize)
            .checked_mul(h as usize)
            .and_then(|n| n.checked_mul(4))
            == Some(len)
        && len <= MAX_BYTES
}
fn cursor(app: &AppHandle) -> (i32, i32) {
    app.cursor_position()
        .map(|p| (p.x as i32, p.y as i32))
        .unwrap_or((100, 100))
}
/// Computes an on-screen initial geometry near the cursor for clipboard/history/text pins,
/// scaling oversized windows down to 85% of the monitor work area without modifying stored pixels.
fn fit_initial_pin_rect(app: &AppHandle, raw_w: u32, raw_h: u32) -> (i32, i32, u32, u32) {
    let (cx, cy) = cursor(app);
    let mon = app
        .monitor_from_point(cx as f64, cy as f64)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = mon else {
        return (cx, cy, raw_w, raw_h);
    };
    let work = m.work_area();
    let scale = m.scale_factor();
    let margin = (16.0 * scale).round() as i32;
    let max_w = ((work.size.width as f64) * 0.85).round().max(240.0);
    let max_h = ((work.size.height as f64) * 0.85).round().max(180.0);
    let shrink = (max_w / raw_w.max(1) as f64)
        .min(max_h / raw_h.max(1) as f64)
        .min(1.0);
    let w = ((raw_w as f64 * shrink).round() as u32).max(1);
    let h = ((raw_h as f64 * shrink).round() as u32).max(1);
    let min_x = work.position.x + margin;
    let min_y = work.position.y + margin;
    let max_x = (work.position.x + work.size.width as i32 - w as i32 - margin).max(min_x);
    let max_y = (work.position.y + work.size.height as i32 - h as i32 - margin).max(min_y);
    (cx.clamp(min_x, max_x), cy.clamp(min_y, max_y), w, h)
}
fn create(app: &AppHandle, item: PinItem) -> Result<String, String> {
    let id = format!("pin-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
    let (x, y, width, height) = (item.x, item.y, item.width, item.height);
    {
        let mut pins = PINS.lock();
        if pins.len() >= ACTIVE_COUNT
            || pins
                .values()
                .map(PinItem::bytes)
                .sum::<usize>()
                .saturating_add(item.bytes())
                > ACTIVE_BYTES
        {
            return Err("贴图数量或内存已达上限".into());
        }
        pins.insert(id.clone(), item);
    }
    let result = WebviewWindowBuilder::new(app, &id, WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl Pin")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .inner_size(width as f64, height as f64)
        .build();
    let window = match result {
        Ok(w) => w,
        Err(e) => {
            PINS.lock().remove(&id);
            return Err(e.to_string());
        }
    };
    crate::window::style_window(&window, crate::window::is_dark());
    let event_app = app.clone();
    let event_id = id.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Moved(pos) => {
            let moved = {
                let mut pins = PINS.lock();
                pins.get_mut(&event_id)
                    .and_then(|p| apply_window_moved(p, pos.x, pos.y))
            };
            if let Some(position) = moved {
                if let Some(w) = event_app.get_webview_window(&event_id) {
                    let _ = w.emit("pin-moved", position);
                }
                sync_pin_bar(&event_app, &event_id);
            }
        }
        tauri::WindowEvent::Resized(size) => {
            if size.width > 0 && size.height > 0 {
                let mut pins = PINS.lock();
                if let Some(p) = pins.get_mut(&event_id) {
                    if !p.docked_hidden {
                        p.width = size.width;
                        p.height = size.height;
                    }
                }
                drop(pins);
                sync_pin_bar(&event_app, &event_id);
            }
        }
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let locked = PINS
                .lock()
                .get(&event_id)
                .map(|p| p.locked)
                .unwrap_or(false);
            if !locked {
                if let Some(w) = event_app.get_webview_window(&event_id) {
                    let _ = pin_close(w);
                }
            } else if let Some(w) = event_app.get_webview_window(&event_id) {
                let _ = w.emit("pin-close-blocked", ());
            }
        }
        tauri::WindowEvent::Destroyed => {
            hide_pin_bar_for(&event_app, &event_id);
            archive(&event_id);
        }
        _ => {}
    });
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.set_size(PhysicalSize::new(width, height));
    Ok(id)
}
fn apply_window_moved(p: &mut PinItem, x: i32, y: i32) -> Option<PinPosition> {
    if (x <= -30000 && y <= -30000) || p.docked_hidden || p.dock_animating {
        return None;
    }
    if p.x == x && p.y == y {
        return None;
    }
    p.x = x;
    p.y = y;
    Some(PinPosition { x, y })
}
fn pin_max_dimension(w: u32, h: u32) -> u32 {
    // fit_dims rounds the short side, so reserve one row/column of rounding slack.
    let ratio = w.min(h) as f64 / w.max(h) as f64;
    let pixels = (MAX_BYTES / 4) as f64;
    let mut side = ((pixels / ratio).sqrt() as u32).min(MAX_SIDE);
    while side as f64 * (side as f64 * ratio).round() > pixels { side -= 1; }
    side
}

fn create_image_pin_sized(
    app: &AppHandle,
    rgba: Vec<u8>,
    image_w: u32,
    image_h: u32,
    geometry: PinGeometry,
    mode: PinMode,
) -> Result<String, String> {
    let PinGeometry { x, y, width: win_w, height: win_h } = geometry;
    if !valid_image(image_w, image_h, rgba.len()) {
        if image_w == 0 || image_h == 0 || (image_w as usize).checked_mul(image_h as usize)
            .and_then(|n| n.checked_mul(4)) != Some(rgba.len()) || !matches!(mode, PinMode::Pin) {
            return Err("图片尺寸超出限制或像素数据无效".into());
        }
        use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_YESNO, MB_DEFBUTTON2, MB_ICONQUESTION, MB_TOPMOST}};
        let limit = pin_max_dimension(image_w, image_h);
        let message = HSTRING::from(format!("图片为 {image_w}×{image_h}，超过贴图上限。是否将副本的最长边缩小至 {limit} 像素后贴图？原图不会改变。"));
        let answer = unsafe { MessageBoxW(None, &message, w!("Ctrl Ctrl 缩小贴图"), MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION | MB_TOPMOST) };
        if answer != IDYES { return Err("已取消缩小贴图".into()); }
        let (scaled, w, h) = crate::capture_live::resize_pixels(&rgba, image_w, image_h, limit, true);
        if !valid_image(w, h, scaled.len()) { return Err("缩放后的图片仍超出限制".into()); }
        let (x, y, win_w, win_h) = fit_initial_pin_rect(app, w, h);
        return create_image_pin_sized(app, scaled, w, h, PinGeometry { x, y, width: win_w, height: win_h }, mode);
    }
    let defaults = crate::config::get();
    create(
        app,
        PinItem {
            content: Content::Image {
                rgba: Arc::new(rgba),
                width: image_w,
                height: image_h,
            },
            mode,
            x,
            y,
            width: win_w.max(1),
            height: win_h.max(1),
            opacity: (defaults.pin_default_opacity as f64 / 100.0).clamp(0.2, 1.0),
            click_through: false,
            locked: defaults.pin_default_locked,
            dock: defaults.pin_default_dock,
            docked_hidden: false,
            dock_animating: false,
            view: PinView::default(),
            dock_generation: 0,
        },
    )
}
pub fn create_image_pin(
    app: &AppHandle,
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    mode: PinMode,
) -> Result<String, String> {
    create_image_pin_sized(app, rgba, width, height, PinGeometry { x, y, width, height }, mode)
}
pub fn image_rgba(id: &str) -> Result<(Arc<Vec<u8>>, u32, u32), String> {
    let pins = PINS.lock();
    match &pins.get(id).ok_or("贴图不存在")?.content {
        Content::Image {
            rgba,
            width,
            height,
        } => Ok((rgba.clone(), *width, *height)),
        _ => Err("贴图不是图片".into()),
    }
}
fn make_text(app: &AppHandle, text: String) -> Result<String, String> {
    if text.trim().is_empty() || text.len() > 2 * 1024 * 1024 {
        return Err("剪贴板文本为空或过大".into());
    }
    let (x, y, width, height) = fit_initial_pin_rect(app, 320, 220);
    let defaults = crate::config::get();
    create(
        app,
        PinItem {
            content: Content::Text(text),
            mode: PinMode::Pin,
            x,
            y,
            width,
            height,
            opacity: (defaults.pin_default_opacity as f64 / 100.0).clamp(0.2, 1.0),
            click_through: false,
            locked: defaults.pin_default_locked,
            dock: defaults.pin_default_dock,
            docked_hidden: false,
            dock_animating: false,
            view: PinView::default(),
            dock_generation: 0,
        },
    )
}
// WebView2 window creation must run off the UI thread to avoid deadlocking the event loop.
#[tauri::command(async)]
pub fn pin_from_clipboard(app: AppHandle) -> Result<String, String> {
    match crate::clipboard::read_pin_payload(2 * 1024 * 1024)? {
        crate::clipboard::PinClipboardPayload::Image(image) => {
            let w = u32::try_from(image.width).map_err(|_| "图片过大")?;
            let h = u32::try_from(image.height).map_err(|_| "图片过大")?;
            let (x, y, win_w, win_h) = fit_initial_pin_rect(&app, w, h);
            create_image_pin_sized(
                &app,
                image.rgba,
                w,
                h,
                PinGeometry { x, y, width: win_w, height: win_h },
                PinMode::Pin,
            )
        }
        crate::clipboard::PinClipboardPayload::Text(text) => make_text(&app, text),
    }
}
fn decode_png(path: &str) -> Result<(Vec<u8>, u32, u32), String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_BYTES as u64 {
        return Err("图片文件过大".into());
    }
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let info = reader.info();
    let (w, h) = (info.width, info.height);
    let len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("图片过大")?;
    let size = reader.output_buffer_size().ok_or("图片过大")?;
    if !valid_image(w, h, len) || size > MAX_BYTES {
        return Err("图片尺寸超出限制".into());
    }
    let mut buf = vec![0; size];
    let frame = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    let frame_len = frame.buffer_size();
    if frame.color_type == png::ColorType::Rgba {
        buf.truncate(frame_len);
        if !valid_image(w, h, buf.len()) {
            return Err("无效图片".into());
        }
        return Ok((buf, w, h));
    }
    let src = &buf[..frame_len];
    let mut rgba = Vec::with_capacity(len);
    match frame.color_type {
        png::ColorType::Rgb => {
            for p in src.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[p[0], p[1], p[2], 255]);
            }
        }
        png::ColorType::Grayscale => {
            for &v in src {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for p in src.as_chunks::<2>().0 {
                rgba.extend_from_slice(&[p[0], p[0], p[0], p[1]]);
            }
        }
        _ => return Err("不支持的图片格式".into()),
    }
    if !valid_image(w, h, rgba.len()) {
        return Err("无效图片".into());
    }
    Ok((rgba, w, h))
}
#[tauri::command(async)]
pub fn pin_from_clip(app: AppHandle, clip_id: i64, mode: String) -> Result<String, String> {
    let mode = PinMode::parse(&mode)?;
    let clip = crate::clipboard::get(clip_id)?;
    if clip.kind == "image" {
        let (rgba, w, h) = decode_png(&clip.content)?;
        let (x, y, win_w, win_h) = fit_initial_pin_rect(&app, w, h);
        create_image_pin_sized(&app, rgba, w, h, PinGeometry { x, y, width: win_w, height: win_h }, mode)
    } else if clip.kind == "text" && matches!(mode, PinMode::Pin) {
        make_text(&app, clip.content)
    } else {
        Err("此条目不能贴图".into())
    }
}
fn own(window: &WebviewWindow) -> Result<String, String> {
    let id = window.label();
    if !id.starts_with("pin-") || !PINS.lock().contains_key(id) {
        return Err("无效的贴图窗口".into());
    }
    Ok(id.to_string())
}
#[tauri::command]
pub fn pin_get_init(window: WebviewWindow) -> Result<PinInit, String> {
    let id = own(&window)?;
    let (work_x, work_y, work_w, work_h, scale_factor) = monitor_work_area(&window);
    let pins = PINS.lock();
    let p = pins.get(&id).ok_or("贴图不存在")?;
    let (kind, text, iw, ih) = match &p.content {
        Content::Image { width, height, .. } => ("image", None, *width, *height),
        Content::Text(s) => ("text", Some(s.clone()), 0, 0),
    };
    Ok(PinInit {
        kind,
        mode: p.mode,
        text,
        image_width: iw,
        image_height: ih,
        x: p.x,
        y: p.y,
        width: p.width,
        height: p.height,
        work_x,
        work_y,
        work_w,
        work_h,
        scale_factor,
        opacity: p.opacity,
        locked: p.locked,
        dock: p.dock,
        view: p.view.clone(),
    })
}

fn monitor_work_area(window: &WebviewWindow) -> (i32, i32, u32, u32, f64) {
    let mon = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.app_handle().primary_monitor().ok().flatten());
    if let Some(m) = mon {
        let work = m.work_area();
        return (
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
            m.scale_factor(),
        );
    }
    (0, 0, 1920, 1040, window.scale_factor().unwrap_or(1.0))
}
#[tauri::command(async)]
pub fn pin_get_image(window: WebviewWindow) -> Result<tauri::ipc::Response, String> {
    let id = own(&window)?;
    Ok(tauri::ipc::Response::new((*image_rgba(&id)?.0).clone()))
}
#[tauri::command]
pub fn pin_ready(window: WebviewWindow) -> Result<(), String> {
    own(&window)?;
    window.show().map_err(|e| e.to_string())?;
    let app = window.app_handle().clone();
    ensure_pin_bar_warmed(app.clone());
    let focus_win = window.clone();
    let raw_hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let id = window.label().to_string();
    app.run_on_main_thread(move || {
        if !PINS.lock().contains_key(&id) {
            return;
        }
        crate::input::force_foreground(raw_hwnd);
        let _ = focus_win.set_focus();
    })
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn pin_update_image(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let id = own(&window)?;
    let tauri::ipc::InvokeBody::Raw(rgba) = request.body() else {
        return Err("需要二进制像素数据".into());
    };
    let mut pins = PINS.lock();
    let (width, height) = match &pins.get(&id).ok_or("贴图不存在")?.content {
        Content::Image { width, height, .. } => (*width, *height),
        _ => return Err("贴图不是图片".into()),
    };
    if !valid_image(width, height, rgba.len()) {
        return Err("无效图片".into());
    }
    pins.get_mut(&id).ok_or("贴图不存在")?.content = Content::Image {
        rgba: Arc::new(rgba.clone()),
        width,
        height,
    };
    Ok(())
}
#[tauri::command]
pub fn pin_set_geometry(
    window: WebviewWindow,
    x: Option<i32>,
    y: Option<i32>,
    width: u32,
    height: u32,
) -> Result<PinGeometry, String> {
    let id = own(&window)?;
    if width == 0 || height == 0 || width > MAX_SIDE * 4 || height > MAX_SIDE * 4 {
        return Err("无效窗口尺寸".into());
    }
    let (was_docked, saved_x, saved_y) = {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        let was_docked = p.docked_hidden || p.dock_animating;
        p.dock_generation = p.dock_generation.wrapping_add(1);
        p.docked_hidden = false;
        p.dock_animating = false;
        (was_docked, p.x, p.y)
    };
    let (fx, fy) = match (x, y) {
        (Some(nx), Some(ny)) => {
            window
                .set_position(PhysicalPosition::new(nx, ny))
                .map_err(|e| e.to_string())?;
            window
                .set_size(PhysicalSize::new(width, height))
                .map_err(|e| e.to_string())?;
            (nx, ny)
        }
        _ => {
            if was_docked {
                window
                    .set_position(PhysicalPosition::new(saved_x, saved_y))
                    .map_err(|e| e.to_string())?;
            }
            window
                .set_size(PhysicalSize::new(width, height))
                .map_err(|e| e.to_string())?;
            if was_docked {
                (saved_x, saved_y)
            } else {
                window
                    .outer_position()
                    .map(|pos| (pos.x, pos.y))
                    .unwrap_or((saved_x, saved_y))
            }
        }
    };
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.x = fx;
    p.y = fy;
    p.width = width;
    p.height = height;
    drop(pins);
    sync_pin_bar(window.app_handle(), &id);
    Ok(PinGeometry {
        x: fx,
        y: fy,
        width,
        height,
    })
}
#[tauri::command]
pub fn pin_fit_geometry(
    window: WebviewWindow,
    x: Option<i32>,
    y: Option<i32>,
    width: u32,
    height: u32,
) -> Result<PinGeometry, String> {
    let id = own(&window)?;
    if width == 0 || height == 0 || width > MAX_SIDE * 4 || height > MAX_SIDE * 4 {
        return Err("无效窗口尺寸".into());
    }
    let (base_x, base_y) = match (x, y) {
        (Some(nx), Some(ny)) => (nx, ny),
        _ => {
            let (was_docked, saved_x, saved_y) = {
                let pins = PINS.lock();
                let p = pins.get(&id).ok_or("贴图不存在")?;
                (p.docked_hidden || p.dock_animating, p.x, p.y)
            };
            if was_docked {
                (saved_x, saved_y)
            } else {
                window
                    .outer_position()
                    .map(|pos| (pos.x, pos.y))
                    .unwrap_or((saved_x, saved_y))
            }
        }
    };
    let (wx, wy, ww, wh, scale) = monitor_work_area(&window);
    let margin = (12.0 * scale).round() as i32;
    let avail_w = (ww as i32 - margin * 2).max(320) as u32;
    let avail_h = (wh as i32 - margin * 2).max(200) as u32;
    let w = width.min(avail_w);
    let h = height.min(avail_h);
    let min_x = wx + margin;
    let min_y = wy + margin;
    let max_x = (wx + ww as i32 - w as i32 - margin).max(min_x);
    let max_y = (wy + wh as i32 - h as i32 - margin).max(min_y);
    let nx = base_x.clamp(min_x, max_x);
    let ny = base_y.clamp(min_y, max_y);
    {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.dock_generation = p.dock_generation.wrapping_add(1);
        p.docked_hidden = false;
        p.dock_animating = false;
    }
    window
        .set_position(PhysicalPosition::new(nx, ny))
        .map_err(|e| e.to_string())?;
    window
        .set_size(PhysicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.x = nx;
    p.y = ny;
    p.width = w;
    p.height = h;
    drop(pins);
    sync_pin_bar(window.app_handle(), &id);
    Ok(PinGeometry {
        x: nx,
        y: ny,
        width: w,
        height: h,
    })
}
#[tauri::command]
pub fn pin_set_resizable(window: WebviewWindow, resizable: bool) -> Result<(), String> {
    own(&window)?;
    window.set_resizable(resizable).map_err(|e| e.to_string())
}
#[tauri::command]
pub fn pin_sync_geometry(window: WebviewWindow) -> Result<PinGeometry, String> {
    let id = own(&window)?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.x = pos.x;
    p.y = pos.y;
    p.width = size.width;
    p.height = size.height;
    Ok(PinGeometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}
#[tauri::command]
pub fn pin_set_opacity(window: WebviewWindow, opacity: f64) -> Result<(), String> {
    let id = own(&window)?;
    if !opacity.is_finite() {
        return Err("无效透明度".into());
    }
    let opacity = opacity.clamp(0.2, 1.0);
    let hwnd = HWND(window.hwnd().map_err(|e| e.to_string())?.0);
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        SetWindowLongW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as i32);
        SetLayeredWindowAttributes(
            hwnd,
            windows::Win32::Foundation::COLORREF(0),
            (opacity * 255.0).round() as u8,
            LWA_ALPHA,
        )
        .map_err(|e| e.to_string())?;
    }
    PINS.lock().get_mut(&id).ok_or("贴图不存在")?.opacity = opacity;
    Ok(())
}
#[tauri::command]
pub fn pin_set_click_through(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    let id = own(&window)?;
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|e| e.to_string())?;
    PINS.lock().get_mut(&id).ok_or("贴图不存在")?.click_through = enabled;
    if enabled {
        hide_pin_bar_for(window.app_handle(), &id);
    }
    let _ = window.emit("pin-click-through-changed", enabled);
    Ok(())
}
pub fn disable_all_click_through(app: &AppHandle) -> Result<(), String> {
    let ids: Vec<String> = PINS.lock().keys().cloned().collect();
    let mut error = None;
    for id in ids {
        if let Some(w) = app.get_webview_window(&id) {
            if let Err(e) = pin_set_click_through(w, false) {
                error = Some(e)
            }
        }
    }
    error.map_or(Ok(()), Err)
}
#[tauri::command]
pub fn pin_set_view(window: WebviewWindow, mut view: PinView) -> Result<(), String> {
    let id = own(&window)?;
    if view.rotation % 90 != 0 {
        return Err("无效旋转角度".into());
    }
    view.rotation = view.rotation.rem_euclid(360);
    if let Some(g) = view.previous {
        if g.width == 0 || g.height == 0 || g.width > MAX_SIDE * 4 || g.height > MAX_SIDE * 4 {
            return Err("无效窗口尺寸".into());
        }
    }
    PINS.lock().get_mut(&id).ok_or("贴图不存在")?.view = view;
    Ok(())
}
#[tauri::command]
pub fn pin_set_options(window: WebviewWindow, locked: bool, dock: bool) -> Result<(), String> {
    let id = own(&window)?;
    {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.locked = locked;
        p.dock = dock;
        if !dock {
            p.docked_hidden = false;
        }
    }
    sync_pin_bar(window.app_handle(), &id);
    Ok(())
}
fn compute_snapped_pos(
    x: i32,
    y: i32,
    width: u32,
    work_left: i32,
    work_top: i32,
    work_width: u32,
) -> (i32, i32) {
    let mut nx = x;
    let mut ny = y;
    let right = work_left.saturating_add(work_width as i32);
    if (nx - work_left).abs() <= 12 {
        nx = work_left;
    } else if (nx.saturating_add(width as i32) - right).abs() <= 12 {
        nx = right.saturating_sub(width as i32);
    }
    if (ny - work_top).abs() <= 12 {
        ny = work_top;
    }
    (nx, ny)
}
#[tauri::command]
pub fn pin_snap(window: WebviewWindow) -> Result<(i32, i32), String> {
    let id = own(&window)?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let mon = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("找不到显示器")?;
    let work = mon.work_area();
    let (x, y) = compute_snapped_pos(
        pos.x,
        pos.y,
        size.width,
        work.position.x,
        work.position.y,
        work.size.width,
    );
    if x != pos.x || y != pos.y {
        {
            let mut pins = PINS.lock();
            let p = pins.get_mut(&id).ok_or("贴图不存在")?;
            p.dock_generation = p.dock_generation.wrapping_add(1);
            p.docked_hidden = false;
            p.dock_animating = false;
        }
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
    }
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.x = x;
    p.y = y;
    drop(pins);
    sync_pin_bar(window.app_handle(), &id);
    Ok((x, y))
}
#[tauri::command(async)]
pub fn pin_copy(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
    let content = PINS.lock().get(&id).ok_or("贴图不存在")?.content.clone();
    match content {
        Content::Image {
            rgba,
            width,
            height,
        } => crate::clipboard::set_image(width as usize, height as usize, &rgba),
        Content::Text(s) => crate::clipboard::set_text(&s),
    }
}
struct PinTopmostGuard(WebviewWindow);
impl Drop for PinTopmostGuard {
    fn drop(&mut self) {
        let _ = self.0.set_always_on_top(true);
        let _ = self.0.set_focus();
    }
}

#[tauri::command]
pub async fn pin_save(window: WebviewWindow, save_as: bool) -> Result<Option<String>, String> {
    let id = own(&window)?;
    let (rgba, width, height) = image_rgba(&id)?;
    let win_for_dialog = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if save_as {
            let _ = win_for_dialog.set_always_on_top(false);
            let _guard = PinTopmostGuard(win_for_dialog);
            crate::screenshot::save_as(&rgba, width, height)
        } else {
            crate::screenshot::quick_save(&rgba, width, height).map(Some)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
fn is_primary_mouse_down() -> bool {
    let vk = if unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0 {
        VK_RBUTTON
    } else {
        VK_LBUTTON
    };
    (unsafe { GetAsyncKeyState(vk.0 as i32) } as u16 & 0x8000) != 0
}
fn is_window_in_movesize(thread_id: u32) -> bool {
    if thread_id == 0 {
        return false;
    }
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(thread_id, &mut info) }.is_ok()
        && (info.flags.0 & GUI_INMOVESIZE.0) != 0
}
#[tauri::command(async)]
pub fn pin_start_drag(window: WebviewWindow) -> Result<bool, String> {
    let id = own(&window)?;
    hide_pin_bar_for(window.app_handle(), &id);
    {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.dock_generation = p.dock_generation.wrapping_add(1);
        p.docked_hidden = false;
        p.dock_animating = false;
    }
    let start_pos = window.outer_position().ok();
    let hwnd = HWND(window.hwnd().map_err(|e| e.to_string())?.0);
    let thread_id = unsafe { GetWindowThreadProcessId(hwnd, None) };
    window.start_dragging().map_err(|e| e.to_string())?;
    let started = std::time::Instant::now();
    let mut saw_movesize = false;
    loop {
        if !PINS.lock().contains_key(&id) {
            return Ok(false);
        }
        let in_movesize = is_window_in_movesize(thread_id);
        if in_movesize {
            saw_movesize = true;
        }
        let button_down = is_primary_mouse_down();
        if !in_movesize
            && !button_down
            && (saw_movesize || started.elapsed() >= std::time::Duration::from_millis(40))
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(16));
    }
    let end_pos = window.outer_position().ok();
    if let Some(pos) = end_pos {
        let emit_pos = {
            let mut pins = PINS.lock();
            pins.get_mut(&id)
                .and_then(|p| apply_window_moved(p, pos.x, pos.y))
        };
        if let Some(position) = emit_pos {
            let _ = window.emit("pin-moved", position);
        }
    }
    Ok(start_pos != end_pos)
}
#[tauri::command]
pub fn pin_set_docked(window: WebviewWindow, hidden: bool) -> Result<(), String> {
    let id = own(&window)?;
    if hidden {
        hide_pin_bar_for(window.app_handle(), &id);
    }
    let (x, y, width) = {
        let pins = PINS.lock();
        let p = pins.get(&id).ok_or("贴图不存在")?;
        (p.x, p.y, p.width)
    };
    let target = if hidden {
        let mon = window
            .current_monitor()
            .map_err(|e| e.to_string())?
            .ok_or("找不到显示器")?;
        let work = mon.work_area();
        let left = work.position.x;
        let right = left.saturating_add(work.size.width as i32);
        if (i64::from(x) - i64::from(left)).abs() <= 12 {
            left.saturating_sub(width as i32).saturating_add(6)
        } else if (i64::from(x) + i64::from(width) - i64::from(right)).abs() <= 12 {
            right.saturating_sub(6)
        } else {
            return Ok(());
        }
    } else {
        x
    };
    let start = window.outer_position().map_err(|e| e.to_string())?;
    let generation = {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.dock_generation = p.dock_generation.wrapping_add(1);
        p.docked_hidden = hidden;
        p.dock_animating = true;
        p.dock_generation
    };
    let app = window.app_handle().clone();
    std::thread::spawn(move || {
        for step in 1..=8 {
            if !PINS
                .lock()
                .get(&id)
                .is_some_and(|p| p.dock_generation == generation)
            {
                return;
            }
            let remaining = 8 - step;
            let ratio = 1.0 - (remaining * remaining) as f64 / 64.0;
            let px = (start.x as f64 + (target as f64 - start.x as f64) * ratio).round() as i32;
            if window.set_position(PhysicalPosition::new(px, y)).is_err() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        let done_id = id.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(p) = PINS.lock().get_mut(&done_id) {
                if p.dock_generation == generation {
                    p.dock_animating = false;
                }
            }
        });
    });
    Ok(())
}
fn trim_history(history: &mut VecDeque<PinItem>) {
    while history.len() > HISTORY_COUNT
        || history.iter().map(PinItem::bytes).sum::<usize>() > HISTORY_BYTES
    {
        history.pop_front();
    }
}

fn archive(id: &str) {
    if let Some(mut item) = PINS.lock().remove(id) {
        item.click_through = false;
        item.docked_hidden = false;
        item.dock_animating = false;
        let mut history = HISTORY.lock();
        history.push_back(item);
        trim_history(&mut history);
    }
}

#[derive(Serialize)]
pub struct PinCapacity {
    active_count: usize,
    active_bytes: usize,
    active_count_limit: usize,
    active_bytes_limit: usize,
    history_count: usize,
    history_bytes: usize,
    history_count_limit: usize,
    history_bytes_limit: usize,
}

#[tauri::command]
pub fn pin_capacity() -> PinCapacity {
    let pins = PINS.lock();
    let history = HISTORY.lock();
    PinCapacity {
        active_count: pins.len(),
        active_bytes: pins.values().map(PinItem::bytes).sum(),
        active_count_limit: ACTIVE_COUNT,
        active_bytes_limit: ACTIVE_BYTES,
        history_count: history.len(),
        history_bytes: history.iter().map(PinItem::bytes).sum(),
        history_count_limit: HISTORY_COUNT,
        history_bytes_limit: HISTORY_BYTES,
    }
}

#[derive(Serialize)]
pub struct PinBulkCloseResult {
    closed: usize,
    locked: usize,
    failed: usize,
}

#[tauri::command]
pub fn pin_set_all_hidden(app: AppHandle, hidden: bool) -> Result<(), String> {
    if hidden {
        hide_pin_bar(&app);
    }
    let ids: Vec<String> = PINS.lock().keys().cloned().collect();
    let mut errors = Vec::new();
    for id in ids {
        if let Some(window) = app.get_webview_window(&id) {
            let result = if hidden { window.hide() } else { window.show() };
            if let Err(error) = result {
                errors.push(format!("{id}: {error}"));
            }
        }
    }
    if !hidden {
        if let Err(error) = disable_all_click_through(&app) {
            errors.push(error);
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

#[tauri::command]
pub fn pin_close_all(app: AppHandle) -> PinBulkCloseResult {
    hide_pin_bar(&app);
    let ids: Vec<String> = PINS.lock().keys().cloned().collect();
    let mut result = PinBulkCloseResult {
        closed: 0,
        locked: 0,
        failed: 0,
    };
    for id in ids {
        let Some(window) = app.get_webview_window(&id) else {
            result.failed += 1;
            continue;
        };
        let locked = PINS.lock().get(&id).map(|item| item.locked);
        match locked {
            Some(true) => result.locked += 1,
            Some(false) => match pin_close(window) {
                Ok(()) => result.closed += 1,
                Err(_) => result.failed += 1,
            },
            None => {}
        }
    }
    result
}
#[tauri::command]
pub fn pin_close(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
    hide_pin_bar_for(window.app_handle(), &id);
    window.destroy().map_err(|e| e.to_string())?;
    archive(&id);
    Ok(())
}
#[tauri::command]
pub fn pin_abort_init(window: WebviewWindow, reason: String) -> Result<(), String> {
    let id = window.label().to_string();
    if !id.starts_with("pin-") {
        return Err("无效的贴图窗口".into());
    }
    hide_pin_bar_for(window.app_handle(), &id);
    PINS.lock().remove(&id);
    let _ = window.destroy();
    if !reason.trim().is_empty() {
        std::thread::spawn(move || {
            crate::tray::show_capture_error(&format!("打开贴图失败: {reason}"))
        });
    }
    Ok(())
}
fn reinsert_history(history: &mut VecDeque<PinItem>, index: usize, item: PinItem) {
    history.insert(index.min(history.len()), item);
    trim_history(history);
}

#[tauri::command(async)]
pub fn pin_restore_last(app: AppHandle) -> Result<String, String> {
    let (item, index) = {
        let mut history = HISTORY.lock();
        let item = history.pop_back().ok_or("没有可恢复的贴图")?;
        (item, history.len())
    };
    match create(&app, item.clone()) {
        Ok(id) => Ok(id),
        Err(e) => {
            reinsert_history(&mut HISTORY.lock(), index, item);
            Err(e)
        }
    }
}

fn pin_bar_payload_for(id: &str, item: &PinItem) -> PinBarPayload {
    let (kind, has_text) = match &item.content {
        Content::Image { .. } => ("image", false),
        Content::Text(s) => ("text", !s.trim().is_empty()),
    };
    PinBarPayload {
        pin_id: id.to_string(),
        kind,
        has_text,
        locked: item.locked,
    }
}

fn default_pin_bar_logical_size(payload: &PinBarPayload) -> (f64, f64) {
    let w = if payload.kind == "image" {
        PIN_BAR_IMG_W
    } else if payload.has_text {
        PIN_BAR_TXT_W
    } else {
        PIN_BAR_TXT_NOTR_W
    };
    (w, PIN_BAR_H)
}

fn compute_pin_bar_pos(
    pin_rect: (i32, i32, u32, u32),
    bar_size: (u32, u32),
    work_rect: (i32, i32, u32, u32),
    gap: i32,
    margin: i32,
) -> (i32, i32) {
    let (px, py, pw, ph) = pin_rect;
    let (bw, bh) = bar_size;
    let (wx, wy, ww, wh) = work_rect;
    let min_x = wx.saturating_add(margin);
    let max_x = wx
        .saturating_add(ww as i32)
        .saturating_sub(bw as i32)
        .saturating_sub(margin)
        .max(min_x);
    let min_y = wy.saturating_add(margin);
    let max_y = wy
        .saturating_add(wh as i32)
        .saturating_sub(bh as i32)
        .saturating_sub(margin)
        .max(min_y);
    let aligned_x = px
        .saturating_add(pw as i32)
        .saturating_sub(bw as i32)
        .clamp(min_x, max_x);
    let aligned_y = py.clamp(min_y, max_y);

    let above = py.saturating_sub(bh as i32).saturating_sub(gap);
    if above >= min_y {
        return (aligned_x, above.min(max_y));
    }
    let below = py.saturating_add(ph as i32).saturating_add(gap);
    if below.saturating_add(bh as i32) <= wy.saturating_add(wh as i32).saturating_sub(margin) {
        return (aligned_x, below.max(min_y));
    }
    let right = px.saturating_add(pw as i32).saturating_add(gap);
    if right.saturating_add(bw as i32) <= wx.saturating_add(ww as i32).saturating_sub(margin) {
        return (right.max(min_x), aligned_y);
    }
    let left = px.saturating_sub(bw as i32).saturating_sub(gap);
    if left >= min_x {
        return (left.min(max_x), aligned_y);
    }
    (aligned_x, min_y)
}

fn cursor_in_pin_bar_zone(
    cx: i32,
    cy: i32,
    pin_rect: (i32, i32, u32, u32),
    bar_rect: (i32, i32, u32, u32),
    pad: i32,
) -> bool {
    let (px, py, pw, ph) = pin_rect;
    let (bx, by, bw, bh) = bar_rect;
    let pr = px.saturating_add(pw as i32);
    let pb = py.saturating_add(ph as i32);
    let br = bx.saturating_add(bw as i32);
    let bb = by.saturating_add(bh as i32);

    if cx >= px - pad && cx <= pr + pad && cy >= py - pad && cy <= pb + pad {
        return true;
    }
    if cx >= bx - pad && cx <= br + pad && cy >= by - pad && cy <= bb + pad {
        return true;
    }
    // Bridge the narrow gap directly between the pin edge and the floating bar.
    let v_top = bb.min(pb).saturating_sub(pad);
    let v_bot = by.max(py).saturating_add(pad);
    if cx >= bx - pad && cx <= br + pad && cy >= v_top.min(v_bot) && cy <= v_top.max(v_bot) {
        return true;
    }
    let h_left = br.min(pr).saturating_sub(pad);
    let h_right = bx.max(px).saturating_add(pad);
    cy >= by - pad && cy <= bb + pad && cx >= h_left.min(h_right) && cx <= h_left.max(h_right)
}

fn build_pin_bar_window(app: &AppHandle) -> Option<WebviewWindow> {
    let _guard = PIN_BAR_CREATE.lock();
    if let Some(existing) = app.get_webview_window(PIN_BAR_LABEL) {
        return Some(existing);
    }
    let win = WebviewWindowBuilder::new(app, PIN_BAR_LABEL, WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl Pin Toolbar")
        .inner_size(PIN_BAR_IMG_W, PIN_BAR_H)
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
        .ok()?;
    if let Ok(raw) = win.hwnd() {
        unsafe {
            let _ = SetWindowDisplayAffinity(HWND(raw.0), WDA_EXCLUDEFROMCAPTURE);
        }
    }
    crate::window::style_window(&win, crate::window::is_dark());
    Some(win)
}

fn ensure_pin_bar_warmed(app: AppHandle) {
    if app.get_webview_window(PIN_BAR_LABEL).is_some() {
        return;
    }
    std::thread::spawn(move || {
        let _ = build_pin_bar_window(&app);
    });
}

pub fn hide_pin_bar(app: &AppHandle) {
    {
        let mut st = PIN_BAR.lock();
        st.target_id = None;
        st.payload = None;
        st.bar_hovered = false;
        st.bar_rect = None;
        st.generation = st.generation.wrapping_add(1);
    }
    if let Some(win) = app.get_webview_window(PIN_BAR_LABEL) {
        crate::input::hide_window_raw(&win);
    }
}

fn hide_pin_bar_for(app: &AppHandle, pin_id: &str) {
    let should_hide = {
        let mut st = PIN_BAR.lock();
        if st.target_id.as_deref() == Some(pin_id) {
            st.target_id = None;
            st.payload = None;
            st.bar_hovered = false;
            st.bar_rect = None;
            st.generation = st.generation.wrapping_add(1);
            true
        } else {
            false
        }
    };
    if should_hide {
        if let Some(win) = app.get_webview_window(PIN_BAR_LABEL) {
            crate::input::hide_window_raw(&win);
        }
    }
}

fn hide_pin_bar_gen(app: &AppHandle, generation: u64) {
    let should_hide = {
        let mut st = PIN_BAR.lock();
        if st.generation == generation {
            st.target_id = None;
            st.payload = None;
            st.bar_hovered = false;
            st.bar_rect = None;
            st.generation = st.generation.wrapping_add(1);
            true
        } else {
            false
        }
    };
    if should_hide {
        if let Some(win) = app.get_webview_window(PIN_BAR_LABEL) {
            crate::input::hide_window_raw(&win);
        }
    }
}

fn place_and_update_pin_bar(app: &AppHandle, show: bool) {
    let Some(target_id) = PIN_BAR.lock().target_id.clone() else {
        return;
    };
    let Some(pin_win) = app.get_webview_window(&target_id) else {
        hide_pin_bar_for(app, &target_id);
        return;
    };
    if !pin_win.is_visible().unwrap_or(false) {
        hide_pin_bar_for(app, &target_id);
        return;
    }
    let (payload, fallback_rect) = {
        let pins = PINS.lock();
        let Some(p) = pins.get(&target_id) else {
            drop(pins);
            hide_pin_bar_for(app, &target_id);
            return;
        };
        if p.click_through || p.docked_hidden || p.dock_animating {
            drop(pins);
            hide_pin_bar_for(app, &target_id);
            return;
        }
        (pin_bar_payload_for(&target_id, p), (p.x, p.y, p.width, p.height))
    };

    let pos = pin_win
        .outer_position()
        .map(|pt| (pt.x, pt.y))
        .unwrap_or((fallback_rect.0, fallback_rect.1));
    let size = pin_win
        .outer_size()
        .map(|sz| (sz.width, sz.height))
        .unwrap_or((fallback_rect.2, fallback_rect.3));
    let (wx, wy, ww, wh, scale) = monitor_work_area(&pin_win);

    let key = (payload.kind, payload.has_text, payload.locked);
    let (log_w, log_h) = {
        let mut st = PIN_BAR.lock();
        if st.target_id.as_deref() != Some(target_id.as_str()) {
            return;
        }
        st.payload = Some(payload.clone());
        if st.measured_key == Some(key) && st.measured_w >= 80.0 && st.measured_h >= 24.0 {
            (st.measured_w, st.measured_h)
        } else {
            default_pin_bar_logical_size(&payload)
        }
    };

    let bw = (log_w * scale).round().max(1.0) as u32;
    let bh = (log_h * scale).round().max(1.0) as u32;
    let gap = (6.0 * scale).round() as i32;
    let margin = (4.0 * scale).round() as i32;
    let (bx, by) = compute_pin_bar_pos(
        (pos.0, pos.1, size.0, size.1),
        (bw, bh),
        (wx, wy, ww, wh),
        gap,
        margin,
    );

    if let Some(bar_win) = app.get_webview_window(PIN_BAR_LABEL) {
        {
            let mut st = PIN_BAR.lock();
            if st.target_id.as_deref() != Some(target_id.as_str()) {
                return;
            }
            st.bar_rect = Some((bx, by, bw, bh));
        }
        let _ = bar_win.set_position(PhysicalPosition::new(bx, by));
        let _ = bar_win.set_size(PhysicalSize::new(bw, bh));
        let _ = bar_win.emit("pin-bar-update", &payload);
        if show {
            crate::input::show_window_no_activate(&bar_win);
        }
    } else if show {
        let app_clone = app.clone();
        let expected_id = target_id;
        std::thread::spawn(move || {
            if build_pin_bar_window(&app_clone).is_some()
                && PIN_BAR.lock().target_id.as_deref() == Some(expected_id.as_str())
            {
                place_and_update_pin_bar(&app_clone, true);
            }
        });
    }
}

fn sync_pin_bar(app: &AppHandle, pin_id: &str) {
    if PIN_BAR.lock().target_id.as_deref() == Some(pin_id) {
        place_and_update_pin_bar(app, false);
    }
}

#[tauri::command]
pub fn pin_bar_get_state() -> Option<PinBarPayload> {
    PIN_BAR.lock().payload.clone()
}

#[tauri::command]
pub fn pin_bar_show(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
    let app = window.app_handle().clone();
    let payload = {
        let pins = PINS.lock();
        let p = pins.get(&id).ok_or("贴图不存在")?;
        if p.click_through || p.docked_hidden || p.dock_animating {
            drop(pins);
            hide_pin_bar_for(&app, &id);
            return Ok(());
        }
        pin_bar_payload_for(&id, p)
    };
    let generation = {
        let mut st = PIN_BAR.lock();
        st.target_id = Some(id.clone());
        st.payload = Some(payload);
        st.generation = st.generation.wrapping_add(1);
        st.generation
    };
    place_and_update_pin_bar(&app, true);

    std::thread::spawn(move || {
        let mut outside_ticks = 0u8;
        let mut pending_build_ticks = 0u8;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(90));
            let (target_id, bar_rect, bar_hovered) = {
                let st = PIN_BAR.lock();
                if st.generation != generation {
                    return;
                }
                let Some(ref tid) = st.target_id else {
                    return;
                };
                (tid.clone(), st.bar_rect, st.bar_hovered)
            };
            let Some(pin_win) = app.get_webview_window(&target_id) else {
                hide_pin_bar_gen(&app, generation);
                return;
            };
            if !pin_win.is_visible().unwrap_or(false) {
                hide_pin_bar_gen(&app, generation);
                return;
            }
            let fallback = {
                let pins = PINS.lock();
                let Some(p) = pins.get(&target_id) else {
                    drop(pins);
                    hide_pin_bar_gen(&app, generation);
                    return;
                };
                if p.click_through || p.docked_hidden || p.dock_animating {
                    drop(pins);
                    hide_pin_bar_gen(&app, generation);
                    return;
                }
                (p.x, p.y, p.width, p.height)
            };
            let Some(brect) = bar_rect else {
                pending_build_ticks = pending_build_ticks.saturating_add(1);
                if pending_build_ticks > 30 {
                    hide_pin_bar_gen(&app, generation);
                    return;
                }
                continue;
            };
            let ppos = pin_win
                .outer_position()
                .map(|pt| (pt.x, pt.y))
                .unwrap_or((fallback.0, fallback.1));
            let psize = pin_win
                .outer_size()
                .map(|sz| (sz.width, sz.height))
                .unwrap_or((fallback.2, fallback.3));
            let mut pt = POINT::default();
            let has_cursor = unsafe { GetCursorPos(&mut pt) }.is_ok();
            let in_zone = bar_hovered
                || (has_cursor
                    && cursor_in_pin_bar_zone(
                        pt.x,
                        pt.y,
                        (ppos.0, ppos.1, psize.0, psize.1),
                        brect,
                        10,
                    ));
            if in_zone {
                outside_ticks = 0;
            } else {
                outside_ticks = outside_ticks.saturating_add(1);
                if outside_ticks >= 2 {
                    hide_pin_bar_gen(&app, generation);
                    return;
                }
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn pin_bar_leave(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
    hide_pin_bar_for(window.app_handle(), &id);
    Ok(())
}

#[tauri::command]
pub fn pin_bar_hover(hovered: bool) {
    PIN_BAR.lock().bar_hovered = hovered;
}

#[tauri::command]
pub fn pin_bar_resize(app: AppHandle, width: f64, height: f64) {
    if !width.is_finite() || !height.is_finite() || width < 80.0 || height < 24.0 {
        return;
    }
    let changed = {
        let mut st = PIN_BAR.lock();
        let Some(ref payload) = st.payload else {
            return;
        };
        let key = (payload.kind, payload.has_text, payload.locked);
        let diff = st.measured_key != Some(key)
            || (st.measured_w - width).abs() >= 1.0
            || (st.measured_h - height).abs() >= 1.0;
        if diff {
            st.measured_key = Some(key);
            st.measured_w = width;
            st.measured_h = height;
        }
        diff && st.target_id.is_some()
    };
    if changed {
        place_and_update_pin_bar(&app, false);
    }
}

#[tauri::command]
pub fn pin_bar_action(app: AppHandle, pin_id: String, action: String) -> Result<(), String> {
    let should_hide = match action.as_str() {
        "ocr" | "translate" | "edit" => true,
        "close" => !PINS.lock().get(&pin_id).is_some_and(|p| p.locked),
        _ => false,
    };
    if should_hide {
        hide_pin_bar_for(&app, &pin_id);
    }
    if let Some(target) = app.get_webview_window(&pin_id) {
        if action != "close" {
            let _ = target.set_focus();
        }
        let _ = target.emit("pin-bar-command", action);
    } else {
        hide_pin_bar(&app);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_pin_fits_side_and_memory_limits() {
        for (w, h) in [(20000, 100), (1053, 20000), (9000, 9000), (5800, 4017), (1, 20000)] {
            let side = pin_max_dimension(w, h);
            let ratio = side as f64 / w.max(h) as f64;
            let width = (w as f64 * ratio).round().max(1.0) as u32;
            let height = (h as f64 * ratio).round().max(1.0) as u32;
            assert!(valid_image(width, height, width as usize * height as usize * 4));
        }
    }

    fn text_item(text: &str) -> PinItem {
        PinItem {
            content: Content::Text(text.into()),
            mode: PinMode::Pin,
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            opacity: 1.0,
            click_through: false,
            locked: false,
            dock: false,
            docked_hidden: false,
            dock_animating: false,
            view: PinView::default(),
            dock_generation: 0,
        }
    }

    #[test]
    fn failed_restore_preserves_newer_history_and_capacity() {
        let mut history: VecDeque<_> = (0..HISTORY_COUNT)
            .map(|n| text_item(&n.to_string()))
            .collect();
        let restored = history.pop_back().unwrap();
        let index = history.len();
        history.push_back(text_item("new"));
        reinsert_history(&mut history, index, restored);
        assert_eq!(history.len(), HISTORY_COUNT);
        let texts: Vec<_> = history.iter().map(|item| match &item.content {
            Content::Text(text) => text.as_str(),
            _ => unreachable!(),
        }).collect();
        assert_eq!(texts.first(), Some(&"1"));
        assert_eq!(&texts[texts.len() - 2..], &["9", "new"]);
    }

    #[test]
    fn window_moved_tracks_drag_and_ignores_dock_animation() {
        let mut item = text_item("pin");
        item.x = 120;
        item.y = 80;

        let moved = apply_window_moved(&mut item, 540, 320);
        assert!(moved.is_some());
        assert_eq!((item.x, item.y), (540, 320));
        assert!(apply_window_moved(&mut item, 540, 320).is_none());

        item.dock_animating = true;
        assert!(apply_window_moved(&mut item, -180, 320).is_none());
        assert_eq!((item.x, item.y), (540, 320));

        item.dock_animating = false;
        item.docked_hidden = true;
        assert!(apply_window_moved(&mut item, -194, 320).is_none());
        assert_eq!((item.x, item.y), (540, 320));

        item.docked_hidden = false;
        assert!(apply_window_moved(&mut item, -32000, -32000).is_none());
        assert_eq!((item.x, item.y), (540, 320));
    }

    #[test]
    fn snap_position_clamps_near_work_area_edges_only() {
        assert_eq!(compute_snapped_pos(8, 200, 300, 0, 0, 1920), (0, 200));
        assert_eq!(compute_snapped_pos(1612, 10, 300, 0, 0, 1920), (1620, 0));
        assert_eq!(compute_snapped_pos(500, 300, 300, 0, 0, 1920), (500, 300));
    }

    #[test]
    fn pin_bar_pos_places_outside_and_falls_back_cleanly() {
        // Normal pin with room above: placed above, right-aligned with pin.
        let (bx, by) = compute_pin_bar_pos((400, 200, 300, 180), (268, 34), (0, 0, 1920, 1040), 6, 4);
        assert_eq!((bx, by), (432, 160));
        assert!(by + 34 <= 200);

        // Pin near top edge of work area: flips below pin, never inside.
        let (bx2, by2) = compute_pin_bar_pos((400, 12, 300, 180), (268, 34), (0, 0, 1920, 1040), 6, 4);
        assert_eq!((bx2, by2), (432, 198));
        assert!(by2 >= 12 + 180);

        // Full-height pin with room on the right: placed to the right of pin.
        let (bx3, by3) = compute_pin_bar_pos((100, 4, 400, 1030), (268, 34), (0, 0, 1920, 1040), 6, 4);
        assert_eq!((bx3, by3), (506, 4));
        assert!(bx3 >= 100 + 400);

        // Small pin near left screen edge: bar X clamps to work area margin while staying above.
        let (bx4, by4) = compute_pin_bar_pos((10, 120, 60, 40), (268, 34), (0, 0, 1920, 1040), 6, 4);
        assert_eq!((bx4, by4), (4, 80));
    }

    #[test]
    fn cursor_zone_bridges_gap_between_pin_and_bar() {
        let pin_rect = (400, 200, 300, 180);
        let bar_rect = (432, 160, 268, 34); // 6px gap at y=194..200
        assert!(cursor_in_pin_bar_zone(500, 250, pin_rect, bar_rect, 8)); // inside pin
        assert!(cursor_in_pin_bar_zone(500, 175, pin_rect, bar_rect, 8)); // inside bar
        assert!(cursor_in_pin_bar_zone(500, 197, pin_rect, bar_rect, 8)); // inside 6px bridge gap
        assert!(!cursor_in_pin_bar_zone(200, 100, pin_rect, bar_rect, 8)); // far outside
    }
}
