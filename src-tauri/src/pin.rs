//! Bounded, in-memory pin windows and recovery.
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    io::BufReader,
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock,
    },
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongW, SetLayeredWindowAttributes, SetWindowLongW, GWL_EXSTYLE, LWA_ALPHA,
    WS_EX_LAYERED,
};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_SIDE: u32 = 8192;
const HISTORY_BYTES: usize = 128 * 1024 * 1024;
const HISTORY_COUNT: usize = 10;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static PINS: LazyLock<Mutex<HashMap<String, PinItem>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static HISTORY: LazyLock<Mutex<VecDeque<PinItem>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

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
        rgba: Vec<u8>,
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
    {
        let mut pins = PINS.lock();
        if pins.len() >= 20
            || pins
                .values()
                .map(PinItem::bytes)
                .sum::<usize>()
                .saturating_add(item.bytes())
                > 256 * 1024 * 1024
        {
            return Err("贴图数量或内存已达上限".into());
        }
        pins.insert(id.clone(), item.clone());
    }
    let result = WebviewWindowBuilder::new(app, &id, WebviewUrl::App("index.html".into()))
        .title("Ctrl Ctrl Pin")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .inner_size(item.width as f64, item.height as f64)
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
        tauri::WindowEvent::Destroyed => archive(&event_id),
        _ => {}
    });
    let _ = window.set_position(PhysicalPosition::new(item.x, item.y));
    let _ = window.set_size(PhysicalSize::new(item.width, item.height));
    Ok(id)
}
fn create_image_pin_sized(
    app: &AppHandle,
    rgba: Vec<u8>,
    image_w: u32,
    image_h: u32,
    x: i32,
    y: i32,
    win_w: u32,
    win_h: u32,
    mode: PinMode,
) -> Result<String, String> {
    if !valid_image(image_w, image_h, rgba.len()) {
        return Err("图片尺寸超出限制或像素数据无效".into());
    }
    create(
        app,
        PinItem {
            content: Content::Image {
                rgba,
                width: image_w,
                height: image_h,
            },
            mode,
            x,
            y,
            width: win_w.max(1),
            height: win_h.max(1),
            opacity: 1.0,
            click_through: false,
            locked: false,
            dock: false,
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
    create_image_pin_sized(app, rgba, width, height, x, y, width, height, mode)
}
pub fn image_rgba(id: &str) -> Result<(Vec<u8>, u32, u32), String> {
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
    create(
        app,
        PinItem {
            content: Content::Text(text),
            mode: PinMode::Pin,
            x,
            y,
            width,
            height,
            opacity: 1.0,
            click_through: false,
            locked: false,
            dock: false,
            view: PinView::default(),
            dock_generation: 0,
        },
    )
}
// WebView2 window creation must run off the UI thread to avoid deadlocking the event loop.
#[tauri::command(async)]
pub fn pin_from_clipboard(app: AppHandle) -> Result<String, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    if let Ok(image) = cb.get_image() {
        let w = u32::try_from(image.width).map_err(|_| "图片过大")?;
        let h = u32::try_from(image.height).map_err(|_| "图片过大")?;
        let (x, y, win_w, win_h) = fit_initial_pin_rect(&app, w, h);
        return create_image_pin_sized(
            &app,
            image.bytes.into_owned(),
            w,
            h,
            x,
            y,
            win_w,
            win_h,
            PinMode::Pin,
        );
    }
    make_text(
        &app,
        crate::clipboard::read_text_bounded(2 * 1024 * 1024).ok_or("剪贴板没有可用的图片或文本")?,
    )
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
    if !valid_image(w, h, len) || reader.output_buffer_size() > MAX_BYTES {
        return Err("图片尺寸超出限制".into());
    }
    let mut buf = vec![0; reader.output_buffer_size()];
    let frame = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    let src = &buf[..frame.buffer_size()];
    let mut rgba = Vec::with_capacity(len);
    match frame.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(src),
        png::ColorType::Rgb => {
            for p in src.chunks_exact(3) {
                rgba.extend_from_slice(&[p[0], p[1], p[2], 255]);
            }
        }
        png::ColorType::Grayscale => {
            for &v in src {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for p in src.chunks_exact(2) {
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
        create_image_pin_sized(&app, rgba, w, h, x, y, win_w, win_h, mode)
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
    Ok(tauri::ipc::Response::new(image_rgba(&id)?.0))
}
#[tauri::command]
pub fn pin_ready(window: WebviewWindow) -> Result<(), String> {
    own(&window)?;
    window.show().map_err(|e| e.to_string())?;
    let app = window.app_handle().clone();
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
        rgba: rgba.clone(),
        width,
        height,
    };
    Ok(())
}
#[tauri::command]
pub fn pin_set_geometry(
    window: WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let id = own(&window)?;
    if width == 0 || height == 0 || width > MAX_SIDE * 4 || height > MAX_SIDE * 4 {
        return Err("无效窗口尺寸".into());
    }
    {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.dock_generation = p.dock_generation.wrapping_add(1);
    }
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|e| e.to_string())?;
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.x = x;
    p.y = y;
    p.width = width;
    p.height = height;
    Ok(())
}
#[tauri::command]
pub fn pin_fit_geometry(
    window: WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<PinGeometry, String> {
    let id = own(&window)?;
    if width == 0 || height == 0 || width > MAX_SIDE * 4 || height > MAX_SIDE * 4 {
        return Err("无效窗口尺寸".into());
    }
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
    let nx = x.clamp(min_x, max_x);
    let ny = y.clamp(min_y, max_y);
    {
        let mut pins = PINS.lock();
        let p = pins.get_mut(&id).ok_or("贴图不存在")?;
        p.dock_generation = p.dock_generation.wrapping_add(1);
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
    let hwnd = windows::Win32::Foundation::HWND(window.hwnd().map_err(|e| e.to_string())?.0);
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
    let mut pins = PINS.lock();
    let p = pins.get_mut(&id).ok_or("贴图不存在")?;
    p.locked = locked;
    p.dock = dock;
    Ok(())
}
#[tauri::command]
pub fn pin_snap(window: WebviewWindow) -> Result<(i32, i32), String> {
    own(&window)?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let mon = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("找不到显示器")?;
    let work = mon.work_area();
    let mut x = pos.x;
    let mut y = pos.y;
    let left = work.position.x;
    let top = work.position.y;
    let right = left.saturating_add(work.size.width as i32);
    if (x - left).abs() <= 12 {
        x = left
    } else if (x.saturating_add(size.width as i32) - right).abs() <= 12 {
        x = right.saturating_sub(size.width as i32)
    }
    if (y - top).abs() <= 12 {
        y = top
    }
    pin_set_geometry(window, x, y, size.width, size.height)?;
    Ok((x, y))
}
#[tauri::command(async)]
pub fn pin_copy(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
    let pins = PINS.lock();
    let p = pins.get(&id).ok_or("贴图不存在")?;
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    match &p.content {
        Content::Image {
            rgba,
            width,
            height,
        } => cb
            .set_image(arboard::ImageData {
                width: *width as usize,
                height: *height as usize,
                bytes: std::borrow::Cow::Borrowed(rgba),
            })
            .map_err(|e| e.to_string()),
        Content::Text(s) => cb.set_text(s.clone()).map_err(|e| e.to_string()),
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
#[tauri::command]
pub fn pin_start_drag(window: WebviewWindow) -> Result<(), String> {
    own(&window)?;
    window.start_dragging().map_err(|e| e.to_string())
}
#[tauri::command]
pub fn pin_set_docked(window: WebviewWindow, hidden: bool) -> Result<(), String> {
    let id = own(&window)?;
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
        p.dock_generation
    };
    std::thread::spawn(move || {
        for step in 1..=8 {
            if !PINS
                .lock()
                .get(&id)
                .is_some_and(|p| p.dock_generation == generation)
            {
                break;
            }
            let remaining = 8 - step;
            let ratio = 1.0 - (remaining * remaining) as f64 / 64.0;
            let px = (start.x as f64 + (target as f64 - start.x as f64) * ratio).round() as i32;
            if window.set_position(PhysicalPosition::new(px, y)).is_err() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    });
    Ok(())
}
fn archive(id: &str) {
    if let Some(mut item) = PINS.lock().remove(id) {
        item.click_through = false;
        let mut history = HISTORY.lock();
        history.push_back(item);
        while history.len() > HISTORY_COUNT
            || history.iter().map(PinItem::bytes).sum::<usize>() > HISTORY_BYTES
        {
            history.pop_front();
        }
    }
}
#[tauri::command]
pub fn pin_close(window: WebviewWindow) -> Result<(), String> {
    let id = own(&window)?;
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
    PINS.lock().remove(&id);
    let _ = window.destroy();
    if !reason.trim().is_empty() {
        std::thread::spawn(move || {
            crate::tray::show_capture_error(&format!("打开贴图失败: {reason}"))
        });
    }
    Ok(())
}
#[tauri::command(async)]
pub fn pin_restore_last(app: AppHandle) -> Result<String, String> {
    let item = HISTORY.lock().pop_back().ok_or("没有可恢复的贴图")?;
    match create(&app, item.clone()) {
        Ok(id) => Ok(id),
        Err(e) => {
            HISTORY.lock().push_back(item);
            Err(e)
        }
    }
}
