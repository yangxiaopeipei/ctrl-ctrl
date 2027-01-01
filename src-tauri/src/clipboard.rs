//! Clipboard history: watcher, storage (SQLite), thumbnails and write-back.
use crate::{config, db, icons, input, paths};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, MutexGuard, mpsc},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
use windows::core::w;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, WPARAM};
use windows::Win32::System::DataExchange::{
    AddClipboardFormatListener, CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardOwner,
    GetClipboardSequenceNumber, GetOpenClipboardWindow, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW, RemoveClipboardFormatListener, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW, TranslateMessage,
    HWND_MESSAGE, MSG, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CLIPBOARDUPDATE,
};

const CF_BITMAP: u32 = 2;
const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;
const CF_DIBV5: u32 = 17;
const WM_CLIPBOARD_WRITE: u32 = WM_APP + 1;
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_DIM: usize = 8192;
const MAX_IMAGE_RGBA_BYTES: usize = 64 * 1024 * 1024;
const MAX_CLIPBOARD_PNG_BYTES: usize = MAX_IMAGE_RGBA_BYTES + 1024 * 1024;
const MAX_CLIPBOARD_DIB_BYTES: usize = MAX_IMAGE_RGBA_BYTES + 2 * 1024 * 1024;
// Cover ~312x96 CSS px list/grid thumbnails cleanly up to ~2.3x HiDPI without upscaling.
const THUMB_TARGET_W: usize = 720;
const THUMB_TARGET_H: usize = 240;
const THUMB_MAX_LONG_SIDE: usize = 2400;
const PREVIEW_CHARS: usize = 2048;

// Keep image files and their database references in sync across capture and deletion.
static IMAGE_STORAGE: Mutex<()> = Mutex::new(());
// File-list writes use a temporary HWND. Remember their exact clipboard sequence
// while that HWND is still alive so an unknown owner is never guessed.
static OWN_FILE_SEQUENCE: Mutex<u32> = Mutex::new(0);
// Coordinates with input::copy_selection so transient Ctrl+C and clipboard restore
// neither contend for OpenClipboard nor pollute clipboard history.
static SELECTION_SUPPRESS_DEPTH: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
// Coordinates foreground clipboard operations (screenshot copy, pin read/write, OCR copy, etc.)
// so the background history watcher yields immediately without skipping history recording later.
static CLIPBOARD_PRIORITY_DEPTH: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static WATCHER_CAPTURE_LOCK: Mutex<()> = Mutex::new(());
static IGNORED_SEQUENCES: LazyLock<Mutex<std::collections::VecDeque<u32>>> =
    LazyLock::new(|| Mutex::new(std::collections::VecDeque::new()));

struct ClipboardPriorityGuard;
impl Drop for ClipboardPriorityGuard {
    fn drop(&mut self) {
        CLIPBOARD_PRIORITY_DEPTH.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

fn begin_clipboard_priority() -> ClipboardPriorityGuard {
    CLIPBOARD_PRIORITY_DEPTH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    ClipboardPriorityGuard
}

fn watcher_should_yield() -> bool {
    SELECTION_SUPPRESS_DEPTH.load(std::sync::atomic::Ordering::Acquire) > 0
        || CLIPBOARD_PRIORITY_DEPTH.load(std::sync::atomic::Ordering::Acquire) > 0
}

pub struct SelectionSuppressGuard {
    _private: (),
}

impl SelectionSuppressGuard {
    pub fn ignore_sequence(&self, seq: u32) {
        if seq == 0 {
            return;
        }
        let mut list = IGNORED_SEQUENCES.lock().unwrap_or_else(|e| e.into_inner());
        if !list.contains(&seq) {
            if list.len() >= 16 {
                list.pop_front();
            }
            list.push_back(seq);
        }
    }
}

impl Drop for SelectionSuppressGuard {
    fn drop(&mut self) {
        SELECTION_SUPPRESS_DEPTH.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

pub fn begin_selection_suppress() -> SelectionSuppressGuard {
    SELECTION_SUPPRESS_DEPTH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    // Wait for any in-flight watcher capture to finish releasing OpenClipboard.
    drop(WATCHER_CAPTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner()));
    SelectionSuppressGuard { _private: () }
}

fn take_ignored_sequence(seq: u32) -> bool {
    if seq == 0 {
        return false;
    }
    let mut list = IGNORED_SEQUENCES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pos) = list.iter().position(|&s| s == seq) {
        list.remove(pos);
        true
    } else {
        false
    }
}

pub const DEFAULT_EXCLUDED_APPS: &[&str] = &[
    "1Password.exe",
    "Bitwarden.exe",
    "KeePass.exe",
    "KeePassXC.exe",
    "Enpass.exe",
    "Dashlane.exe",
    "LastPass.exe",
    "NordPass.exe",
    "Proton Pass.exe",
    "RoboForm.exe",
];

fn default_excluded_apps() -> Vec<String> {
    DEFAULT_EXCLUDED_APPS.iter().map(|s| (*s).to_string()).collect()
}

fn normalize_app_name(s: &str) -> String {
    s.rsplit(['\\', '/'])
        .next()
        .unwrap_or(s)
        .trim()
        .to_lowercase()
        .trim_end_matches(".exe")
        .to_owned()
}

pub fn is_source_excluded(source: Option<&str>) -> bool {
    let Some(source) = source else {
        return false;
    };
    let settings = controls();
    let normalized = normalize_app_name(source);
    settings
        .excluded_apps
        .iter()
        .any(|app| normalize_app_name(app) == normalized)
}

fn lock_image_storage() -> MutexGuard<'static, ()> {
    IMAGE_STORAGE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Serialize, Clone, Debug)]
pub struct Clip {
    pub id: i64,
    /// "text" | "image" | "files"
    pub kind: String,
    /// text, PNG path for images, newline separated paths for files
    pub content: String,
    pub text_chars: Option<usize>,
    pub source: Option<String>,
    pub created_at: i64,
    pub pinned: bool,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ClipStats {
    pub total: u64,
    pub pinned: u64,
    pub image_count: u64,
    pub disk_bytes: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ClipboardControls {
    pub paused_until: i64,
    pub excluded_apps: Vec<String>,
}

impl Default for ClipboardControls {
    fn default() -> Self {
        Self {
            paused_until: 0,
            excluded_apps: default_excluded_apps(),
        }
    }
}

fn valid_controls(settings: &ClipboardControls) -> bool {
    settings.paused_until >= -1 && settings.excluded_apps.len() <= 200
        && settings.excluded_apps.iter().all(|s| s.len() <= 260)
}

fn parse_controls(data: &[u8]) -> ClipboardControls {
    match serde_json::from_slice::<ClipboardControls>(data) {
        Ok(settings) if valid_controls(&settings) => settings,
        _ => ClipboardControls { paused_until: -1, excluded_apps: default_excluded_apps() },
    }
}

fn load_controls(path: &Path) -> ClipboardControls {
    match std::fs::read(path) {
        Ok(data) => parse_controls(&data),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ClipboardControls::default(),
        Err(_) => ClipboardControls { paused_until: -1, excluded_apps: default_excluded_apps() },
    }
}

static CONTROLS: LazyLock<Mutex<ClipboardControls>> = LazyLock::new(|| {
    Mutex::new(load_controls(&paths::data_dir().join("clipboard-controls.json")))
});

fn controls() -> ClipboardControls {
    CONTROLS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn capture_allowed(settings: &ClipboardControls, source: Option<&str>, now: i64) -> bool {
    if settings.paused_until == -1 || settings.paused_until > now { return false; }
    !source
        .map(|s| {
            let normalized = normalize_app_name(s);
            settings
                .excluded_apps
                .iter()
                .any(|app| normalize_app_name(app) == normalized)
        })
        .unwrap_or(false)
}

fn merge_controls(current: &ClipboardControls, paused_until: Option<i64>, excluded_apps: Option<Vec<String>>) -> Result<ClipboardControls, String> {
    let next = ClipboardControls {
        paused_until: paused_until.unwrap_or(current.paused_until),
        excluded_apps: excluded_apps.map(|apps| apps.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_else(|| current.excluded_apps.clone()),
    };
    if !valid_controls(&next) { return Err("剪贴板设置无效".into()); }
    Ok(next)
}

#[tauri::command]
pub fn clipboard_controls_get() -> ClipboardControls { controls() }

#[tauri::command]
pub fn clipboard_controls_set(app: AppHandle, paused_until: Option<i64>, excluded_apps: Option<Vec<String>>) -> Result<(), String> {
    let mut current = CONTROLS.lock().unwrap_or_else(|e| e.into_inner());
    let next = merge_controls(&current, paused_until, excluded_apps)?;
    let data = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
    config::atomic_write(&paths::data_dir().join("clipboard-controls.json"), &data)?;
    *current = next;
    let _ = app.emit("clipboard-controls-changed", ());
    Ok(())
}

fn clipboard_notifications() -> mpsc::Receiver<()> {
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || unsafe {
        let Ok(hwnd) = CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), w!(""), WINDOW_STYLE(0),
            0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None) else { return };
        if AddClipboardFormatListener(hwnd).is_ok() {
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                if msg.message == WM_CLIPBOARDUPDATE { let _ = tx.try_send(()); }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = RemoveClipboardFormatListener(hwnd);
        }
        let _ = DestroyWindow(hwnd);
    });
    rx
}

pub fn start_watcher(app: AppHandle) {
    // Periodic cleanup thread: runs once on startup and every hour afterwards.
    let app_clean = app.clone();
    thread::spawn(move || loop {
        if let Ok(removed) = cleanup_now() {
            if removed > 0 {
                let _ = app_clean.emit("clipboard-changed", ());
            }
        }
        thread::sleep(Duration::from_secs(3600));
    });

    thread::spawn(move || {
        let notifications = clipboard_notifications();
        let mut last = unsafe { GetClipboardSequenceNumber() };
        let privacy_formats = PrivacyFormats::register();
        loop {
            if matches!(notifications.recv_timeout(Duration::from_millis(350)), Err(mpsc::RecvTimeoutError::Disconnected)) {
                thread::sleep(Duration::from_millis(350));
            }
            if watcher_should_yield() {
                thread::sleep(Duration::from_millis(40));
                continue;
            }
            let seq = unsafe { GetClipboardSequenceNumber() };
            if seq == 0 || seq == last {
                continue;
            }
            if take_ignored_sequence(seq) {
                last = seq;
                continue;
            }
            let Some(formats) = privacy_formats else {
                last = seq;
                continue;
            };
            if !config::get().clipboard_enabled {
                last = seq;
                continue;
            }
            thread::sleep(Duration::from_millis(60));
            if watcher_should_yield() {
                continue;
            }
            if unsafe { GetClipboardSequenceNumber() } != seq {
                continue;
            }
            if take_ignored_sequence(seq) {
                last = seq;
                continue;
            }
            // A locked clipboard is retried on the next poll, including its privacy check.
            let _capture_guard = WATCHER_CAPTURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            if watcher_should_yield() {
                continue;
            }
            if unsafe { GetClipboardSequenceNumber() } != seq {
                continue;
            }
            if take_ignored_sequence(seq) {
                last = seq;
                continue;
            }
            match capture_checked(seq, || history_permission(formats), || unsafe { GetClipboardSequenceNumber() }, capture) {
                Ok(Some(true)) => {
                    last = seq;
                    let _ = app.emit("clipboard-changed", ());
                }
                Ok(Some(false)) => last = seq,
                Ok(None) => {},
                Err(e) => { last = seq; eprintln!("clipboard capture failed: {e}"); }
            }
        }
    });
}

fn capture_checked(
    seq: u32,
    permission: impl FnOnce() -> Option<bool>,
    current_sequence: impl FnOnce() -> u32,
    capture_clipboard: impl FnOnce(u32) -> Result<Option<bool>, String>,
) -> Result<Option<bool>, String> {
    match permission() {
        None => Ok(None),
        Some(false) => Ok(Some(false)),
        Some(true) if current_sequence() == seq => capture_clipboard(seq),
        Some(true) => Ok(Some(false)),
    }
}

#[derive(Clone, Copy)]
pub(crate) struct PrivacyFormats {
    exclude: u32,
    viewer_ignore: u32,
    history: u32,
    cloud: u32,
}

impl PrivacyFormats {
    pub(crate) fn register() -> Option<Self> {
        unsafe {
            let exclude =
                RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing"));
            let viewer_ignore = RegisterClipboardFormatW(w!("Clipboard Viewer Ignore"));
            let history = RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory"));
            let cloud = RegisterClipboardFormatW(w!("CanUploadToCloudClipboard"));
            if exclude == 0 || viewer_ignore == 0 || history == 0 || cloud == 0 {
                return None;
            }
            Some(Self { exclude, viewer_ignore, history, cloud })
        }
    }
}

/// Evaluates Windows clipboard privacy semantics:
/// - `ExcludeClipboardContentFromMonitorProcessing` and `Clipboard Viewer Ignore`:
///   presence alone restricts access.
/// - `CanIncludeInClipboardHistory` / `CanUploadToCloudClipboard`: a DWORD value of 0
///   (or an unreadable/malformed value) restricts access, while non-zero (e.g. 1) allows it.
pub(crate) fn privacy_restricted(
    formats_valid: bool,
    exclude_present: bool,
    viewer_ignore_present: bool,
    history_flag: Option<Option<u32>>,
    cloud_flag: Option<Option<u32>>,
) -> bool {
    if !formats_valid || exclude_present || viewer_ignore_present {
        return true;
    }
    let denied = |flag: Option<Option<u32>>| matches!(flag, Some(None) | Some(Some(0)));
    denied(history_flag) || denied(cloud_flag)
}

unsafe fn clipboard_dword(format: u32) -> Option<Option<u32>> {
    if IsClipboardFormatAvailable(format).is_err() {
        return None;
    }
    let Ok(handle) = GetClipboardData(format) else {
        return Some(None);
    };
    let memory = HGLOBAL(handle.0);
    if GlobalSize(memory) < 4 {
        return Some(None);
    }
    let ptr = GlobalLock(memory) as *const u32;
    if ptr.is_null() {
        return Some(None);
    }
    let val = ptr.read_unaligned();
    let _ = GlobalUnlock(memory);
    Some(Some(val))
}

/// Checks privacy markers on an already-open clipboard. Fails closed if format registration failed.
pub(crate) unsafe fn open_clipboard_has_privacy_restriction(formats: Option<PrivacyFormats>) -> bool {
    let Some(formats) = formats else {
        return true;
    };
    let exclude_present = IsClipboardFormatAvailable(formats.exclude).is_ok();
    let viewer_ignore_present = IsClipboardFormatAvailable(formats.viewer_ignore).is_ok();
    let history_flag = clipboard_dword(formats.history);
    let cloud_flag = clipboard_dword(formats.cloud);
    privacy_restricted(true, exclude_present, viewer_ignore_present, history_flag, cloud_flag)
}

/// Evaluates whether an unreadable/locked clipboard is confirmed free of privacy markers and
/// excluded sources without calling `OpenClipboard`. Fails closed whenever any marker is present,
/// format registration failed, or the owner/holder is excluded.
pub(crate) fn unlocked_privacy_clear(
    formats_valid: bool,
    any_marker_present: bool,
    owner_excluded: bool,
    holder_excluded: bool,
) -> bool {
    formats_valid && !any_marker_present && !owner_excluded && !holder_excluded
}

/// Checks via unlocked `IsClipboardFormatAvailable` that none of the four Windows clipboard
/// privacy formats is present. Fails closed if format registration failed.
pub(crate) unsafe fn unlocked_privacy_markers_absent(formats: Option<PrivacyFormats>) -> bool {
    let Some(formats) = formats else {
        return false;
    };
    let any_present = IsClipboardFormatAvailable(formats.exclude).is_ok()
        || IsClipboardFormatAvailable(formats.viewer_ignore).is_ok()
        || IsClipboardFormatAvailable(formats.history).is_ok()
        || IsClipboardFormatAvailable(formats.cloud).is_ok();
    !any_present
}

fn history_permission(formats: PrivacyFormats) -> Option<bool> {
    unsafe {
        if !open_clipboard_watcher(None) {
            return None;
        }
        let restricted = open_clipboard_has_privacy_restriction(Some(formats));
        let _ = CloseClipboard();
        Some(!restricted)
    }
}

enum ReadTextResult {
    Text(String),
    TooLarge,
    Unavailable,
    Occupied,
}

fn decode_utf16le_clipboard(bytes: &[u8]) -> Option<String> {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .take_while(|&u| u != 0)
        .collect();
    String::from_utf16(&units).ok()
}

/// Reads CF_UNICODETEXT in a single `OpenClipboard` lock, enforcing `max_utf8_bytes` before
/// copying large buffers onto the Rust heap.
fn read_clipboard_text_inner(max_utf8_bytes: usize, yield_to_selection: bool) -> ReadTextResult {
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_err() {
            return ReadTextResult::Unavailable;
        }
        let opened = if yield_to_selection {
            open_clipboard_watcher(None)
        } else {
            open_clipboard(None)
        };
        if !opened {
            return ReadTextResult::Occupied;
        }
        let max_utf16_bytes = max_utf8_bytes.saturating_mul(2).saturating_add(2);
        let raw = match GetClipboardData(CF_UNICODETEXT) {
            Ok(handle) => {
                let memory = HGLOBAL(handle.0);
                let size = GlobalSize(memory);
                if size == 0 {
                    Ok(None)
                } else if size > max_utf16_bytes {
                    Err(())
                } else {
                    let ptr = GlobalLock(memory) as *const u8;
                    if ptr.is_null() {
                        Ok(None)
                    } else {
                        let bytes = std::slice::from_raw_parts(ptr, size).to_vec();
                        let _ = GlobalUnlock(memory);
                        Ok(Some(bytes))
                    }
                }
            }
            Err(_) => Ok(None),
        };
        let _ = CloseClipboard();
        match raw {
            Err(()) => ReadTextResult::TooLarge,
            Ok(None) => ReadTextResult::Unavailable,
            Ok(Some(bytes)) => match decode_utf16le_clipboard(&bytes) {
                Some(text) if text.len() > max_utf8_bytes => ReadTextResult::TooLarge,
                Some(text) => ReadTextResult::Text(text),
                None => ReadTextResult::Unavailable,
            },
        }
    }
}

/// Safely reads clipboard text only when its size is within `max_utf8_bytes`.
pub fn read_text_bounded(max_utf8_bytes: usize) -> Option<String> {
    let _priority = begin_clipboard_priority();
    match read_clipboard_text_inner(max_utf8_bytes, false) {
        ReadTextResult::Text(text) => Some(text),
        _ => None,
    }
}

fn thumb_path(img_path: &str) -> PathBuf {
    Path::new(img_path).with_extension("thumb2.png")
}

fn remove_image_files(img_path: &str) {
    let _ = std::fs::remove_file(img_path);
    let _ = std::fs::remove_file(thumb_path(img_path));
    // Clean legacy v1 (160px) thumbnails if deleted before startup orphan cleanup runs.
    let _ = std::fs::remove_file(Path::new(img_path).with_extension("thumb.png"));
}

/// Computes target thumbnail dimensions that cover the HiDPI preview box without upscaling.
/// Returns `None` when the original image should be used directly.
fn thumb_dimensions(w: usize, h: usize) -> Option<(usize, usize)> {
    if w == 0 || h == 0 {
        return None;
    }
    let scale_cover = (THUMB_TARGET_W as f64 / w as f64).max(THUMB_TARGET_H as f64 / h as f64);
    let scale_cap = THUMB_MAX_LONG_SIDE as f64 / w.max(h) as f64;
    let scale = scale_cover.min(1.0).min(scale_cap);
    if scale >= 0.9 {
        return None;
    }
    let tw = ((w as f64 * scale).round() as usize).clamp(1, w);
    let th = ((h as f64 * scale).round() as usize).clamp(1, h);
    if tw == w && th == h {
        return None;
    }
    Some((tw, th))
}

fn catmull_rom(x: f32) -> f32 {
    let x = x.abs();
    if x < 1.0 {
        (1.5 * x - 2.5) * x * x + 1.0
    } else if x < 2.0 {
        ((-0.5 * x + 2.5) * x - 4.0) * x + 2.0
    } else {
        0.0
    }
}

struct TapRow {
    start: usize,
    weights: Vec<f32>,
}

fn build_taps(src_len: usize, dst_len: usize) -> Vec<TapRow> {
    let ratio = src_len as f64 / dst_len as f64;
    let scale = ratio.max(1.0);
    let support = 2.0 * scale;
    let mut rows = Vec::with_capacity(dst_len);
    for dst in 0..dst_len {
        let center = (dst as f64 + 0.5) * ratio - 0.5;
        let left = (center - support).floor().max(0.0) as usize;
        let right = (center + support)
            .ceil()
            .min((src_len - 1) as f64)
            .max(left as f64) as usize;
        let mut weights = Vec::with_capacity(right - left + 1);
        let mut sum = 0.0f32;
        for s in left..=right {
            let w = catmull_rom(((s as f64 - center) / scale) as f32);
            weights.push(w);
            sum += w;
        }
        if sum.abs() > 1e-6 {
            for w in &mut weights {
                *w /= sum;
            }
        } else {
            let mid = weights.len() / 2;
            weights.fill(0.0);
            weights[mid] = 1.0;
        }
        rows.push(TapRow { start: left, weights });
    }
    rows
}

/// High-quality separable Catmull-Rom downscaler with premultiplied alpha.
fn downscale_rgba(w: usize, h: usize, rgba: &[u8], tw: usize, th: usize) -> Vec<u8> {
    if w == tw && h == th {
        return rgba.to_vec();
    }
    let x_taps = build_taps(w, tw);
    let y_taps = build_taps(h, th);
    let opaque = rgba.as_chunks::<4>().0.iter().all(|p| p[3] == 255);

    // Pass 1: horizontal (w x h -> tw x h) in premultiplied float space.
    let mut tmp = vec![[0.0f32; 4]; tw * h];
    for y in 0..h {
        let src_row = y * w * 4;
        let dst_row = y * tw;
        for (tx, tap) in x_taps.iter().enumerate() {
            let mut acc = [0.0f32; 4];
            for (i, &wt) in tap.weights.iter().enumerate() {
                if wt == 0.0 {
                    continue;
                }
                let o = src_row + (tap.start + i) * 4;
                if opaque {
                    acc[0] += rgba[o] as f32 * wt;
                    acc[1] += rgba[o + 1] as f32 * wt;
                    acc[2] += rgba[o + 2] as f32 * wt;
                } else {
                    let a = rgba[o + 3] as f32;
                    let af = a * (1.0 / 255.0);
                    acc[0] += rgba[o] as f32 * af * wt;
                    acc[1] += rgba[o + 1] as f32 * af * wt;
                    acc[2] += rgba[o + 2] as f32 * af * wt;
                    acc[3] += a * wt;
                }
            }
            if opaque {
                acc[3] = 255.0;
            }
            tmp[dst_row + tx] = acc;
        }
    }

    // Pass 2: vertical (tw x h -> tw x th).
    let mut out = vec![0u8; tw * th * 4];
    for (ty, tap) in y_taps.iter().enumerate() {
        let dst_row = ty * tw * 4;
        for tx in 0..tw {
            let mut acc = [0.0f32; 4];
            for (i, &wt) in tap.weights.iter().enumerate() {
                if wt == 0.0 {
                    continue;
                }
                let p = tmp[(tap.start + i) * tw + tx];
                acc[0] += p[0] * wt;
                acc[1] += p[1] * wt;
                acc[2] += p[2] * wt;
                if !opaque {
                    acc[3] += p[3] * wt;
                }
            }
            let dst = dst_row + tx * 4;
            if opaque {
                out[dst] = acc[0].clamp(0.0, 255.0).round() as u8;
                out[dst + 1] = acc[1].clamp(0.0, 255.0).round() as u8;
                out[dst + 2] = acc[2].clamp(0.0, 255.0).round() as u8;
                out[dst + 3] = 255;
            } else {
                let a = acc[3].clamp(0.0, 255.0);
                if a <= 0.5 {
                    out[dst..dst + 4].copy_from_slice(&[0, 0, 0, 0]);
                } else {
                    let inv = 255.0 / a;
                    out[dst] = (acc[0] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 1] = (acc[1] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 2] = (acc[2] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 3] = a.round() as u8;
                }
            }
        }
    }
    out
}

fn md5_hex(prefix: &str, s: &str) -> String {
    format!("{prefix}{:x}", md5::compute(s.as_bytes()))
}

fn md5_image_hex(w: usize, h: usize, rgba: &[u8]) -> String {
    let mut ctx = md5::Context::new();
    ctx.consume((w as u64).to_le_bytes());
    ctx.consume((h as u64).to_le_bytes());
    ctx.consume(rgba);
    format!("i{:x}", ctx.compute())
}

fn process_name_by_hwnd(hwnd: HWND) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    if hwnd.0.is_null() {
        return None;
    }
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(process);
        result.ok()?;
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&path).file_stem().map(|s| s.to_string_lossy().into_owned())
    }
}

fn clipboard_owner_process() -> Option<String> {
    let owner = unsafe { GetClipboardOwner().ok()? };
    process_name_by_hwnd(owner)
}

fn clipboard_lock_holder() -> Option<String> {
    let hwnd = unsafe { GetOpenClipboardWindow().ok()? };
    process_name_by_hwnd(hwnd)
}

fn format_clipboard_busy_error(holder: Option<String>) -> String {
    match holder {
        Some(name) if !name.trim().is_empty() => format!("剪贴板正被 {name} 占用，请稍后重试"),
        _ => "剪贴板正被其他程序占用，请稍后重试".into(),
    }
}

fn clipboard_busy_error() -> String {
    format_clipboard_busy_error(clipboard_lock_holder())
}

fn attributed_owner(expected_seq: u32, own_seq: u32, owner: Option<String>, own_process: impl FnOnce() -> Option<String>) -> Option<String> {
    if same_clipboard_sequence(own_seq, expected_seq) {
        own_process()
    } else {
        owner
    }
}

#[cfg(test)]
fn capture_source(settings: &ClipboardControls, owner: Option<String>, foreground: impl FnOnce() -> Option<String>) -> Option<Option<String>> {
    capture_source_for(settings, owner, false, foreground)
}

fn capture_source_for(
    settings: &ClipboardControls,
    owner: Option<String>,
    image_only: bool,
    foreground: impl FnOnce() -> Option<String>,
) -> Option<Option<String>> {
    // An unknown owner cannot safely be attributed to a foreground application for
    // text/file copies when exclusions are enabled. Pure image copies (such as
    // system PrtScn and Win+Shift+S) fall back to the foreground app so exclusions
    // still block captures taken while an excluded app is active.
    if owner.is_none() && !settings.excluded_apps.is_empty() && !image_only {
        None
    } else {
        Some(owner.or_else(foreground))
    }
}

fn clipboard_has_image_format() -> bool {
    let png_fmt = png_clipboard_format();
    unsafe {
        png_fmt.is_some_and(|fmt| IsClipboardFormatAvailable(fmt).is_ok())
            || IsClipboardFormatAvailable(CF_DIBV5).is_ok()
            || IsClipboardFormatAvailable(CF_DIB).is_ok()
            || IsClipboardFormatAvailable(CF_BITMAP).is_ok()
    }
}

/// True when the clipboard holds only image formats without file lists or text
/// (e.g. system PrtScn or Windows Snipping Tool after flushing its overlay).
fn clipboard_is_image_only() -> bool {
    unsafe {
        IsClipboardFormatAvailable(CF_HDROP).is_err()
            && IsClipboardFormatAvailable(CF_UNICODETEXT).is_err()
            && clipboard_has_image_format()
    }
}

fn capture(expected_seq: u32) -> Result<Option<bool>, String> {
    let settings = CONTROLS.lock().unwrap_or_else(|e| e.into_inner());
    let own_seq = *OWN_FILE_SEQUENCE.lock().unwrap_or_else(|e| e.into_inner());
    let owner = attributed_owner(expected_seq, own_seq, clipboard_owner_process(), || {
        std::env::current_exe().ok()?.file_stem().map(|s| s.to_string_lossy().into_owned())
    });
    let ownerless_image_only = owner.is_none()
        && !settings.excluded_apps.is_empty()
        && clipboard_is_image_only();
    let Some(source) = capture_source_for(&settings, owner, ownerless_image_only, input::foreground_process_name) else {
        return Ok(Some(false));
    };
    if !capture_allowed(&settings, source.as_deref(), paths::now_ms()) {
        return Ok(Some(false));
    }
    if !ownerless_image_only {
        let files = match read_file_list() { Ok(files) => files, Err(()) => return Ok(None) };
        if let Some(files) = files {
            if !files.is_empty() {
                if unsafe { GetClipboardSequenceNumber() } != expected_seq {
                    return Ok(Some(false));
                }
                let content = files.join("\n");
                let hash = md5_hex("f", &content);
                return store("files", &content, &hash, source, None, None).map(Some);
            }
        }
        match read_clipboard_text_inner(MAX_TEXT_BYTES, true) {
            ReadTextResult::Occupied => return Ok(None),
            ReadTextResult::TooLarge => return Ok(Some(false)),
            ReadTextResult::Text(text) => {
                if !text.trim().is_empty() {
                    if unsafe { GetClipboardSequenceNumber() } != expected_seq {
                        return Ok(Some(false));
                    }
                    let hash = md5_hex("t", &text);
                    return store("text", &text, &hash, source, None, None).map(Some);
                }
            }
            ReadTextResult::Unavailable => {}
        }
    }
    let image = match read_clipboard_image(true) {
        Ok(image) => Some(image),
        Err(ReadImageError::Occupied) => return Ok(None),
        Err(ReadImageError::Unavailable) => None,
    };
    if let Some(img) = image {
        let expected = img
            .width
            .checked_mul(img.height)
            .and_then(|n| n.checked_mul(4));
        let Some(rgba_len) = expected else {
            return Ok(Some(false));
        };
        if img.width == 0
            || img.height == 0
            || img.width > MAX_IMAGE_DIM
            || img.height > MAX_IMAGE_DIM
            || rgba_len > MAX_IMAGE_RGBA_BYTES
            || img.rgba.len() < rgba_len
        {
            return Ok(Some(false));
        }
        let rgba = &img.rgba[..rgba_len];
        let hash = md5_image_hex(img.width, img.height, rgba);
        let _storage = lock_image_storage();
        if unsafe { GetClipboardSequenceNumber() } != expected_seq {
            return Ok(Some(false));
        }
        let path = paths::sub("clips").join(format!("{hash}.png"));
        if !path.exists() {
            let png = icons::encode_png(img.width as u32, img.height as u32, rgba)
                .ok_or("图片编码失败")?;
            std::fs::write(&path, png).map_err(|e| e.to_string())?;
        }
        if let Some((tw, th)) = thumb_dimensions(img.width, img.height) {
            let tp = thumb_path(&path.to_string_lossy());
            if !tp.exists() {
                let t_rgba = downscale_rgba(img.width, img.height, rgba, tw, th);
                if let Some(tpng) = icons::encode_png(tw as u32, th as u32, &t_rgba) {
                    let _ = std::fs::write(&tp, tpng);
                }
            }
        }
        return store_locked(
            "image",
            &path.to_string_lossy(),
            &hash,
            source,
            Some(img.width as i64),
            Some(img.height as i64),
        ).map(Some);
    }
    Ok(Some(false))
}

fn store(
    kind: &str,
    content: &str,
    hash: &str,
    source: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
) -> Result<bool, String> {
    let _storage = lock_image_storage();
    store_locked(kind, content, hash, source, width, height)
}

// Caller holds IMAGE_STORAGE through both the database update and file deletion.
fn store_locked(
    kind: &str,
    content: &str,
    hash: &str,
    source: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
) -> Result<bool, String> {
    let now = paths::now_ms();
    let cfg = config::get();
    let max = cfg.clipboard_max.clamp(10, 10_000);
    let days = cfg.clipboard_retention_days;
    let deleted_files = db::with(|c| {
        c.execute(
            "INSERT INTO clips(kind, content, hash, source, created_at, width, height)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(hash) DO UPDATE SET created_at = excluded.created_at,
                source = COALESCE(excluded.source, clips.source)",
            params![kind, content, hash, source, now, width, height],
        )?;
        let (_, files) = trim(c, max, days)?;
        Ok(files)
    })?;
    for f in deleted_files {
        remove_image_files(&f);
    }
    Ok(true)
}

fn trim(c: &Connection, max: u32, retention_days: u32) -> rusqlite::Result<(usize, Vec<String>)> {
    let mut removed = 0usize;
    let mut deleted_images = Vec::new();
    let tx = c.unchecked_transaction()?;

    // 1. Delete unpinned items older than retention_days
    if retention_days > 0 {
        let cutoff = paths::now_ms().saturating_sub(retention_days as i64 * 86_400_000);
        let expired: Vec<String> = {
            let mut st = tx.prepare(
                "SELECT content FROM clips WHERE pinned = 0 AND kind = 'image' AND created_at < ?1",
            )?;
            let rows = st.query_map([cutoff], |r| r.get::<_, String>(0))?;
            rows.flatten().collect()
        };
        deleted_images.extend(expired);
        removed += tx.execute(
            "DELETE FROM clips WHERE pinned = 0 AND created_at < ?1",
            [cutoff],
        )?;
    }

    // 2. Delete unpinned items exceeding max count
    let doomed: Vec<(i64, String, String)> = {
        let mut st = tx.prepare(
            "SELECT id, kind, content FROM clips WHERE pinned = 0
             ORDER BY created_at DESC LIMIT -1 OFFSET ?1",
        )?;
        let rows = st.query_map([max], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.flatten().collect()
    };
    if !doomed.is_empty() {
        let mut del = tx.prepare("DELETE FROM clips WHERE id = ?1")?;
        for (id, kind, content) in doomed {
            if kind == "image" {
                deleted_images.push(content);
            }
            del.execute([id])?;
            removed += 1;
        }
    }

    tx.commit()?;
    Ok((removed, deleted_images))
}

/// Enforces both retention days and max count, and removes orphan PNG files in clips/.
pub fn cleanup_now() -> Result<usize, String> {
    let _storage = lock_image_storage();
    let cfg = config::get();
    let max = cfg.clipboard_max.clamp(10, 10_000);
    let days = cfg.clipboard_retention_days;
    let (removed, deleted_images, live_images): (
        usize,
        Vec<String>,
        std::collections::HashSet<String>,
    ) = db::with(|c| {
        let (r, del_imgs) = trim(c, max, days)?;
        let mut st = c.prepare("SELECT content FROM clips WHERE kind = 'image'")?;
        let rows = st.query_map([], |row| row.get::<_, String>(0))?;
        let mut set = std::collections::HashSet::new();
        for p in rows.flatten() {
            set.insert(p.to_lowercase());
            set.insert(thumb_path(&p).to_string_lossy().to_lowercase());
        }
        Ok((r, del_imgs, set))
    })?;

    for f in deleted_images {
        remove_image_files(&f);
    }
    if let Ok(rd) = std::fs::read_dir(paths::sub("clips")) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_file() && !live_images.contains(&p.to_string_lossy().to_lowercase()) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
    Ok(removed)
}

pub fn stats() -> Result<ClipStats, String> {
    let (total, pinned, image_count): (u64, u64, u64) = db::with(|c| {
        c.query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN pinned != 0 THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN kind = 'image' THEN 1 ELSE 0 END), 0)
             FROM clips",
            [],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)),
        )
    })?;
    let mut disk_bytes = std::fs::metadata(paths::data_dir().join("data.db"))
        .map(|m| m.len())
        .unwrap_or(0);
    if let Ok(rd) = std::fs::read_dir(paths::sub("clips")) {
        for e in rd.flatten() {
            disk_bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    Ok(ClipStats {
        total,
        pinned,
        image_count,
        disk_bytes,
    })
}

fn row_to_clip(r: &rusqlite::Row) -> rusqlite::Result<Clip> {
    Ok(Clip {
        id: r.get(0)?,
        kind: r.get(1)?,
        content: r.get(2)?,
        source: r.get(3)?,
        created_at: r.get(4)?,
        pinned: r.get::<_, i64>(5)? != 0,
        width: r.get(6)?,
        height: r.get(7)?,
        text_chars: r.get(8)?,
    })
}

const COLS: &str = "source, created_at, pinned, width, height, CASE WHEN kind = 'text' THEN length(content) END";

fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn list(query: &str, limit: Option<u32>) -> Result<Vec<Clip>, String> {
    db::with(|c| list_rows(c, query, limit))
}

fn list_rows(c: &Connection, query: &str, limit: Option<u32>) -> rusqlite::Result<Vec<Clip>> {
    let q = escape_like(query.trim());
    let mut st = c.prepare(&format!(
            "SELECT id, kind, CASE WHEN kind = 'text' THEN substr(content, 1, {PREVIEW_CHARS}) ELSE content END, {COLS} FROM clips
             WHERE (?1 = '' OR (kind != 'image' AND content LIKE '%' || ?1 || '%' ESCAPE '\\')
                    OR source LIKE '%' || ?1 || '%' ESCAPE '\\')
             ORDER BY created_at DESC, id DESC LIMIT ?2"
    ))?;
    let rows = st.query_map(params![q, limit.map(i64::from).unwrap_or(-1)], row_to_clip)?;
    rows.collect()
}

pub fn get(id: i64) -> Result<Clip, String> {
    db::with(|c| {
        c.query_row(
            &format!("SELECT id, kind, content, {COLS} FROM clips WHERE id = ?1"),
            [id],
            row_to_clip,
        )
    })
}

/// Returns a clipboard image as a PNG data URL so previews never depend on assetProtocol scope.
pub fn image_data_url(id: i64) -> Result<String, String> {
    let _storage = lock_image_storage();
    let clip = get(id)?;
    if clip.kind != "image" {
        return Err("不是图片条目".into());
    }
    let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
    Ok(icons::data_url(&bytes))
}

/// Returns a crisp HiDPI thumbnail PNG data URL for list/grid views; lazily generates and caches it.
/// Uses the original PNG directly when the image is already small enough not to need downscaling.
pub fn thumb_data_url(id: i64) -> Result<String, String> {
    let _storage = lock_image_storage();
    let clip = get(id)?;
    if clip.kind != "image" {
        return Err("不是图片条目".into());
    }
    if let (Some(w), Some(h)) = (clip.width, clip.height) {
        if w > 0 && h > 0 && thumb_dimensions(w as usize, h as usize).is_none() {
            let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
            return Ok(icons::data_url(&bytes));
        }
    }
    let tp = thumb_path(&clip.content);
    if let Ok(bytes) = std::fs::read(&tp) {
        return Ok(icons::data_url(&bytes));
    }
    let (w, h, rgba) = decode_png(&clip.content)?;
    let Some((tw, th)) = thumb_dimensions(w, h) else {
        let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
        return Ok(icons::data_url(&bytes));
    };
    let t_rgba = downscale_rgba(w, h, &rgba, tw, th);
    let png = icons::encode_png(tw as u32, th as u32, &t_rgba).ok_or("缩略图编码失败")?;
    let _ = std::fs::write(&tp, &png);
    Ok(icons::data_url(&png))
}

pub fn delete(id: i64) -> Result<(), String> {
    let _storage = lock_image_storage();
    let clip = get(id)?;
    db::with(|c| c.execute("DELETE FROM clips WHERE id = ?1", [id]).map(|_| ()))?;
    if clip.kind == "image" {
        remove_image_files(&clip.content);
    }
    Ok(())
}

pub fn set_pinned(id: i64, pinned: bool) -> Result<(), String> {
    db::with(|c| {
        c.execute(
            "UPDATE clips SET pinned = ?2 WHERE id = ?1",
            params![id, pinned as i64],
        )
        .map(|_| ())
    })
}

/// Removes all unpinned items.
pub fn clear() -> Result<(), String> {
    let _storage = lock_image_storage();
    let images: Vec<String> = db::with(|c| {
        let mut st = c.prepare("SELECT content FROM clips WHERE pinned = 0 AND kind = 'image'")?;
        let rows = st.query_map([], |r| r.get(0))?;
        let list = rows.flatten().collect();
        c.execute("DELETE FROM clips WHERE pinned = 0", [])?;
        Ok(list)
    })?;
    for p in images {
        remove_image_files(&p);
    }
    Ok(())
}

#[tauri::command]
pub fn clipboard_remove_items(app: AppHandle, ids: Vec<i64>, include_pinned: bool) -> Result<usize, String> {
    if ids.len() > 10_000 { return Err("选择的条目过多".into()); }
    let _storage = lock_image_storage();
    let (count, images) = db::with(|c| {
        let tx = c.unchecked_transaction()?;
        let mut count = 0;
        let mut images = Vec::new();
        for id in ids {
            let clip = tx.query_row("SELECT kind, content, pinned FROM clips WHERE id = ?1", [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)));
            match clip {
                Ok((kind, content, pinned)) if include_pinned || pinned == 0 => {
                    count += tx.execute("DELETE FROM clips WHERE id = ?1", [id])?;
                    if kind == "image" { images.push(content); }
                }
                Ok(_) | Err(rusqlite::Error::QueryReturnedNoRows) => {},
                Err(e) => return Err(e),
            }
        }
        tx.commit()?;
        Ok((count, images))
    })?;
    for path in images { remove_image_files(&path); }
    if count > 0 { let _ = app.emit("clipboard-changed", ()); }
    Ok(count)
}

#[tauri::command]
pub fn clipboard_clear_scope(app: AppHandle, include_pinned: bool) -> Result<usize, String> {
    let _storage = lock_image_storage();
    let (count, images) = db::with(|c| {
        let tx = c.unchecked_transaction()?;
        let images = {
            let mut st = tx.prepare("SELECT content FROM clips WHERE kind = 'image' AND (?1 OR pinned = 0)")?;
            let rows = st.query_map([include_pinned], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let count = tx.execute("DELETE FROM clips WHERE ?1 OR pinned = 0", [include_pinned])?;
        tx.commit()?;
        Ok((count, images))
    })?;
    for path in images { remove_image_files(&path); }
    if count > 0 { let _ = app.emit("clipboard-changed", ()); }
    Ok(count)
}

#[tauri::command]
pub fn clipboard_edit_text(app: AppHandle, id: i64, text: String) -> Result<(), String> {
    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES || text.contains('\0') {
        return Err("文本为空或过大".into());
    }
    let hash = md5_hex("t", &text);
    db::with(|c| {
        let n = c.execute("UPDATE clips SET content = ?1, hash = ?2, created_at = MAX(created_at + 1, ?3) WHERE id = ?4 AND kind = 'text'", params![text, hash, paths::now_ms(), id])?;
        if n == 0 { return Err(rusqlite::Error::QueryReturnedNoRows); }
        Ok(())
    })?;
    let _ = app.emit("clipboard-changed", ());
    Ok(())
}

/// Writes sensitive text together with Windows clipboard privacy markers in one transaction.
#[tauri::command]
pub async fn write_sensitive_text(
    text: String,
    paste: bool,
    app: AppHandle,
    win: tauri::WebviewWindow,
) -> Result<(), String> {
    let label = win.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let write = || {
            let sequence = set_sensitive_text(&text)?;
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(60));
                clear_if_sequence(sequence);
            });
            Ok(sequence)
        };
        if paste { crate::window::paste_from_window(&app, &label, write) }
        else { write().map(|_| ()) }
    }).await.map_err(|e| e.to_string())?
}

fn set_sensitive_text(text: &str) -> Result<u32, String> {
    if text.contains('\0') || text.len() > MAX_TEXT_BYTES {
        return Err("剪贴板文本无效或过大".into());
    }
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    let _priority = begin_clipboard_priority();
    unsafe {
        let Some(formats) = PrivacyFormats::register() else {
            return Err("无法注册剪贴板隐私格式".into());
        };
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0), w!("STATIC"), w!(""), WINDOW_STYLE(0),
            0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None,
        ).map_err(|e| e.to_string())?;
        if !open_clipboard(Some(hwnd)) {
            let _ = DestroyWindow(hwnd);
            return Err(clipboard_busy_error());
        }
        let result = (|| -> Result<(), String> {
            EmptyClipboard().map_err(|e| e.to_string())?;
            // Install the privacy markers before the text while the clipboard is locked.
            for (format, bytes) in [
                (formats.exclude, 0u32.to_ne_bytes().to_vec()),
                (formats.viewer_ignore, 0u32.to_ne_bytes().to_vec()),
                (formats.history, 0u32.to_ne_bytes().to_vec()),
                (formats.cloud, 0u32.to_ne_bytes().to_vec()),
                (CF_UNICODETEXT, wide.iter().flat_map(|v| v.to_ne_bytes()).collect()),
            ] {
                let mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len()).map_err(|e| e.to_string())?;
                let ptr = GlobalLock(mem) as *mut u8;
                if ptr.is_null() {
                    let _ = GlobalFree(Some(mem));
                    return Err("内存分配失败".into());
                }
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
                let _ = GlobalUnlock(mem);
                if let Err(e) = SetClipboardData(format, Some(HANDLE(mem.0))) {
                    let _ = GlobalFree(Some(mem));
                    return Err(e.to_string());
                }
            }
            Ok(())
        })();
        if result.is_err() { let _ = EmptyClipboard(); }
        let _ = CloseClipboard();
        // Read the sequence after CloseClipboard(): Windows synthesizes CF_TEXT/CF_OEMTEXT/CF_LOCALE
        // during CloseClipboard(), advancing the sequence number beyond what SetClipboardData saw.
        let sequence = if result.is_ok() { GetClipboardSequenceNumber() } else { 0 };
        let _ = DestroyWindow(hwnd);
        result.map(|()| sequence)
    }
}

fn same_clipboard_sequence(expected: u32, current: u32) -> bool {
    expected != 0 && current == expected
}

fn clear_if_sequence(sequence: u32) {
    if sequence == 0 { return; }
    unsafe {
        for _ in 0..25 {
            if !same_clipboard_sequence(sequence, GetClipboardSequenceNumber()) { return; }
            if open_clipboard(None) {
                if same_clipboard_sequence(sequence, GetClipboardSequenceNumber()) {
                    let _ = EmptyClipboard();
                }
                let _ = CloseClipboard();
                return;
            }
            thread::sleep(Duration::from_millis(200));
        }
    }
}

pub struct ClipboardImage {
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

enum ReadImageError {
    Occupied,
    Unavailable,
}

fn png_clipboard_format() -> Option<u32> {
    static FORMAT: LazyLock<u32> = LazyLock::new(|| unsafe { RegisterClipboardFormatW(w!("PNG")) });
    let fmt = *FORMAT;
    (fmt != 0).then_some(fmt)
}

unsafe fn read_open_clipboard_bytes(format: u32, max_bytes: usize) -> Option<Vec<u8>> {
    if IsClipboardFormatAvailable(format).is_err() {
        return None;
    }
    let handle = GetClipboardData(format).ok()?;
    let memory = HGLOBAL(handle.0);
    let size = GlobalSize(memory);
    if size == 0 || size > max_bytes {
        return None;
    }
    let ptr = GlobalLock(memory) as *const u8;
    if ptr.is_null() {
        return None;
    }
    let bytes = std::slice::from_raw_parts(ptr, size).to_vec();
    let _ = GlobalUnlock(memory);
    Some(bytes)
}

pub enum PinClipboardPayload {
    Image(ClipboardImage),
    Text(String),
}

enum PreferredImageBytes {
    Png(Vec<u8>),
    Dib(u32, Vec<u8>),
}

/// Reads the highest-priority available image format (`PNG` > `CF_DIBV5` > `CF_DIB`) in a single
/// `OpenClipboard` lock so common image reads never contend across multiple open/close cycles.
fn read_preferred_image_bytes(
    skip_formats: &[u32],
    yield_to_selection: bool,
) -> Result<Option<PreferredImageBytes>, ReadImageError> {
    let png_fmt = png_clipboard_format().filter(|fmt| !skip_formats.contains(fmt));
    let mut candidates: Vec<(u32, usize, bool)> = Vec::with_capacity(3);
    if let Some(fmt) = png_fmt {
        candidates.push((fmt, MAX_CLIPBOARD_PNG_BYTES, true));
    }
    for format in [CF_DIBV5, CF_DIB] {
        if !skip_formats.contains(&format) {
            candidates.push((format, MAX_CLIPBOARD_DIB_BYTES, false));
        }
    }
    unsafe {
        if !candidates.iter().any(|(fmt, _, _)| IsClipboardFormatAvailable(*fmt).is_ok()) {
            return Ok(None);
        }
        let opened = if yield_to_selection {
            open_clipboard_watcher(None)
        } else {
            open_clipboard(None)
        };
        if !opened {
            return Err(ReadImageError::Occupied);
        }
        let mut found = None;
        for (format, max_bytes, is_png) in candidates {
            if let Some(bytes) = read_open_clipboard_bytes(format, max_bytes) {
                found = Some(if is_png {
                    PreferredImageBytes::Png(bytes)
                } else {
                    PreferredImageBytes::Dib(format, bytes)
                });
                break;
            }
        }
        let _ = CloseClipboard();
        Ok(found)
    }
}

fn read_clipboard_image(yield_to_selection: bool) -> Result<ClipboardImage, ReadImageError> {
    if !clipboard_has_image_format() {
        return Err(ReadImageError::Unavailable);
    }

    let mut skip = Vec::with_capacity(3);
    for _ in 0..3 {
        match read_preferred_image_bytes(&skip, yield_to_selection)? {
            Some(PreferredImageBytes::Png(png_bytes)) => {
                if let Ok((width, height, rgba)) = decode_png_bytes(&png_bytes) {
                    return Ok(ClipboardImage { width, height, rgba });
                }
                if let Some(fmt) = png_clipboard_format() {
                    skip.push(fmt);
                }
            }
            Some(PreferredImageBytes::Dib(format, dib_bytes)) => {
                if let Some((width, height, rgba)) = decode_dib(&dib_bytes) {
                    return Ok(ClipboardImage { width, height, rgba });
                }
                skip.push(format);
            }
            None => break,
        }
    }

    if yield_to_selection && watcher_should_yield() {
        return Err(ReadImageError::Occupied);
    }

    // Fallback for uncommon DIB encodings (e.g. indexed/RLE/16-bit bitmaps).
    let mut cb = arboard::Clipboard::new().map_err(|_| ReadImageError::Unavailable)?;
    match cb.get_image() {
        Ok(img) => {
            let expected = img
                .width
                .checked_mul(img.height)
                .and_then(|n| n.checked_mul(4))
                .ok_or(ReadImageError::Unavailable)?;
            if img.width == 0
                || img.height == 0
                || img.width > MAX_IMAGE_DIM
                || img.height > MAX_IMAGE_DIM
                || expected > MAX_IMAGE_RGBA_BYTES
                || img.bytes.len() < expected
            {
                return Err(ReadImageError::Unavailable);
            }
            let mut rgba = img.bytes.into_owned();
            rgba.truncate(expected);
            Ok(ClipboardImage {
                width: img.width,
                height: img.height,
                rgba,
            })
        }
        Err(arboard::Error::ClipboardOccupied) => Err(ReadImageError::Occupied),
        Err(_) => Err(ReadImageError::Unavailable),
    }
}

/// Reads either an image or bounded text for `pin_from_clipboard`, giving priority over the
/// background watcher and surfacing an explicit clipboard-busy error instead of hiding occupation.
pub fn read_pin_payload(max_text_bytes: usize) -> Result<PinClipboardPayload, String> {
    let _priority = begin_clipboard_priority();
    if clipboard_has_image_format() {
        match read_clipboard_image(false) {
            Ok(img) => return Ok(PinClipboardPayload::Image(img)),
            Err(ReadImageError::Occupied) => return Err(clipboard_busy_error()),
            Err(ReadImageError::Unavailable) => {}
        }
    }
    match read_clipboard_text_inner(max_text_bytes, false) {
        ReadTextResult::Text(text) if !text.trim().is_empty() => Ok(PinClipboardPayload::Text(text)),
        ReadTextResult::Text(_) | ReadTextResult::TooLarge => Err("剪贴板文本为空或过大".into()),
        ReadTextResult::Occupied => Err(clipboard_busy_error()),
        ReadTextResult::Unavailable => Err("剪贴板没有可用的图片或文本".into()),
    }
}

type WriteJob = Box<dyn FnOnce(HWND) + Send + 'static>;

struct ClipboardWriter {
    hwnd: isize,
    tx: mpsc::Sender<WriteJob>,
}

// Persistent message-only clipboard owner so GetClipboardOwner() remains our process
// even if another listener triggers delayed format synthesis after CloseClipboard().
static CLIPBOARD_WRITER: LazyLock<Option<ClipboardWriter>> = LazyLock::new(|| {
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (job_tx, job_rx) = mpsc::channel::<WriteJob>();
    thread::spawn(move || unsafe {
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!(""),
            WINDOW_STYLE(0),
            0, 0, 0, 0,
            Some(HWND_MESSAGE),
            None, None, None,
        )
        .ok();
        let _ = ready_tx.send(hwnd.map(|h| h.0 as isize));
        let Some(hwnd) = hwnd else { return };
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if msg.message == WM_CLIPBOARD_WRITE {
                while let Ok(job) = job_rx.try_recv() {
                    job(hwnd);
                }
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = DestroyWindow(hwnd);
    });
    ready_rx
        .recv()
        .ok()
        .flatten()
        .map(|hwnd| ClipboardWriter { hwnd, tx: job_tx })
});

pub fn set_text(text: &str) -> Result<(), String> {
    set_text_sequence(text).map(|_| ())
}

pub fn set_image(width: usize, height: usize, bytes: &[u8]) -> Result<(), String> {
    set_image_sequence(width, height, bytes).map(|_| ())
}

fn set_image_sequence(width: usize, height: usize, bytes: &[u8]) -> Result<u32, String> {
    let expected = width
        .checked_mul(height)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "图片尺寸无效".to_string())?;
    if width == 0
        || height == 0
        || bytes.len() != expected
        || u32::try_from(width).is_err()
        || u32::try_from(height).is_err()
        || u32::try_from(bytes.len()).is_err()
    {
        return Err("图片尺寸无效".into());
    }
    let png = png_clipboard_format()
        .and_then(|_| icons::encode_png_fast(width as u32, height as u32, bytes));
    write_image_formats_sequence(width, height, bytes, png)
}

fn write_image_formats_sequence(
    width: usize,
    height: usize,
    rgba: &[u8],
    png: Option<Vec<u8>>,
) -> Result<u32, String> {
    let mut formats = Vec::with_capacity(2);
    if let (Some(png_fmt), Some(png_bytes)) = (png_clipboard_format(), png) {
        formats.push((png_fmt, png_bytes));
    }
    formats.push((CF_DIBV5, image_dib(width, height, rgba)));
    write_formats_sequence(formats)
}

pub fn set_text_sequence(text: &str) -> Result<u32, String> {
    if text.contains('\0') || text.len() > MAX_TEXT_BYTES { return Err("剪贴板文本无效或过大".into()); }
    let bytes: Vec<u8> = text.encode_utf16().chain(std::iter::once(0)).flat_map(u16::to_ne_bytes).collect();
    write_formats_sequence(vec![(CF_UNICODETEXT, bytes)])
}

unsafe fn write_formats_with_hwnd(hwnd: HWND, formats: &[(u32, Vec<u8>)]) -> Result<u32, String> {
    if formats.is_empty() {
        return Err("剪贴板内容为空".into());
    }
    let mut blocks: Vec<(u32, HGLOBAL)> = Vec::with_capacity(formats.len());
    for (format, bytes) in formats {
        let mem = match GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len()) {
            Ok(mem) => mem,
            Err(e) => {
                for (_, m) in blocks { let _ = GlobalFree(Some(m)); }
                return Err(e.to_string());
            }
        };
        let ptr = GlobalLock(mem) as *mut u8;
        if ptr.is_null() {
            let _ = GlobalFree(Some(mem));
            for (_, m) in blocks { let _ = GlobalFree(Some(m)); }
            return Err("内存分配失败".into());
        }
        if !bytes.is_empty() {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        }
        let _ = GlobalUnlock(mem);
        blocks.push((*format, mem));
    }

    let _priority = begin_clipboard_priority();
    let mut own_seq = OWN_FILE_SEQUENCE.lock().unwrap_or_else(|e| e.into_inner());
    if !open_clipboard(Some(hwnd)) {
        for (_, m) in blocks { let _ = GlobalFree(Some(m)); }
        return Err(clipboard_busy_error());
    }
    let result = (|| -> Result<(), String> {
        EmptyClipboard().map_err(|e| e.to_string())?;
        for (format, mem) in &mut blocks {
            SetClipboardData(*format, Some(HANDLE(mem.0))).map_err(|e| e.to_string())?;
            // Ownership transfers to Windows only when SetClipboardData succeeds.
            *mem = HGLOBAL(std::ptr::null_mut());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = EmptyClipboard();
    }
    let _ = CloseClipboard();
    // CloseClipboard() synthesizes legacy formats (CF_TEXT/CF_OEMTEXT/CF_LOCALE, CF_DIB/CF_BITMAP)
    // and bumps the sequence number; capture the settled sequence after closing.
    let sequence = if result.is_ok() { GetClipboardSequenceNumber() } else { 0 };
    *own_seq = sequence;
    drop(own_seq);

    for (_, m) in blocks {
        if !m.0.is_null() {
            let _ = GlobalFree(Some(m));
        }
    }
    result.map(|()| sequence)
}

fn write_formats_sequence(formats: Vec<(u32, Vec<u8>)>) -> Result<u32, String> {
    if let Some(writer) = CLIPBOARD_WRITER.as_ref() {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled_job = std::sync::Arc::clone(&cancelled);
        let send_ok = writer
            .tx
            .send(Box::new(move |hwnd| {
                if cancelled_job.load(std::sync::atomic::Ordering::Acquire) {
                    return;
                }
                let res = unsafe { write_formats_with_hwnd(hwnd, &formats) };
                let _ = reply_tx.send(res);
            }))
            .is_ok();
        if send_ok {
            let hwnd = HWND(writer.hwnd as *mut std::ffi::c_void);
            if unsafe { PostMessageW(Some(hwnd), WM_CLIPBOARD_WRITE, WPARAM(0), LPARAM(0)) }.is_ok() {
                return reply_rx.recv().map_err(|_| "剪贴板写入线程已退出".to_string())?;
            }
            cancelled.store(true, std::sync::atomic::Ordering::Release);
        }
        return Err("无法投递剪贴板写入请求".into());
    }
    unsafe {
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!(""),
            WINDOW_STYLE(0),
            0, 0, 0, 0,
            Some(HWND_MESSAGE),
            None, None, None,
        )
        .map_err(|e| format!("无法创建剪贴板窗口: {e}"))?;
        let res = write_formats_with_hwnd(hwnd, &formats);
        let _ = DestroyWindow(hwnd);
        res
    }
}

enum ClipboardSnapshot {
    Image { width: usize, height: usize, rgba: Vec<u8>, png: Vec<u8> },
    Files(String),
    Text(String),
}

fn snapshot_with<T>(lock: &Mutex<()>, read: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _storage = lock.lock().unwrap_or_else(|e| e.into_inner());
    read()
}

/// Reads the row and image together before releasing storage for clipboard I/O.
pub fn write_id(id: i64) -> Result<(), String> { write_id_inner(id, false).map(|_| ()) }

pub fn write_id_sequence(id: i64) -> Result<u32, String> { write_id_inner(id, true) }

fn write_id_inner(id: i64, for_paste: bool) -> Result<u32, String> {
    let snapshot = snapshot_with(&IMAGE_STORAGE, || {
        let clip = get(id)?;
        match clip.kind.as_str() {
            "image" => {
                let png = read_png_file(&clip.content)?;
                let (width, height, rgba) = decode_png_bytes(&png)?;
                Ok(ClipboardSnapshot::Image { width, height, rgba, png })
            }
            "files" => Ok(ClipboardSnapshot::Files(clip.content)),
            _ => Ok(ClipboardSnapshot::Text(clip.content)),
        }
    })?;
    match snapshot {
        ClipboardSnapshot::Image { width, height, rgba, png } => {
            let seq = write_image_formats_sequence(width, height, &rgba, Some(png))?;
            Ok(if for_paste { seq } else { 0 })
        }
        ClipboardSnapshot::Text(content) if !for_paste => set_text(&content).map(|_| 0),
        ClipboardSnapshot::Files(content) => {
            let paths: Vec<&str> = content.lines().filter(|l| !l.is_empty()).collect();
            set_file_list_sequence(&paths)
        }
        ClipboardSnapshot::Text(content) => set_text_sequence(&content),
    }
}

fn image_dib(w: usize, h: usize, bytes: &[u8]) -> Vec<u8> {
    let mut dib = vec![0u8; 124 + bytes.len()];
    for (offset, value) in [
        (0, 124u32),
        (4, w as u32),
        (8, h as u32),
        (16, 3),
        (20, bytes.len() as u32),
        (40, 0x00ff0000),
        (44, 0x0000ff00),
        (48, 0x000000ff),
        (52, 0xff000000),
        (56, 0x73524742),
        (108, 4), // LCS_GM_IMAGES
    ] {
        dib[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    dib[12..14].copy_from_slice(&1u16.to_le_bytes());
    dib[14..16].copy_from_slice(&32u16.to_le_bytes());
    for y in 0..h {
        for x in 0..w {
            let src = ((h - 1 - y) * w + x) * 4;
            let dst = 124 + (y * w + x) * 4;
            dib[dst..dst + 4].copy_from_slice(&[bytes[src + 2], bytes[src + 1], bytes[src], bytes[src + 3]]);
        }
    }
    dib
}

struct BitMask {
    mask: u32,
    shift: u32,
    bits: u32,
    max_val: u32,
}

impl BitMask {
    fn from_u32(mask: u32) -> Option<Self> {
        if mask == 0 {
            return Some(Self { mask: 0, shift: 0, bits: 0, max_val: 0 });
        }
        let shift = mask.trailing_zeros();
        let bits = mask.count_ones();
        let expected = if bits == 32 { u32::MAX } else { (1u32 << bits) - 1 };
        if (mask >> shift) != expected {
            return None;
        }
        Some(Self { mask, shift, bits, max_val: expected })
    }

    #[inline]
    fn extract(&self, pixel: u32) -> u8 {
        if self.bits == 0 {
            return 0;
        }
        let raw = (pixel & self.mask) >> self.shift;
        if self.bits == 8 {
            raw as u8
        } else if self.bits > 8 {
            (raw >> (self.bits - 8)) as u8
        } else {
            ((raw * 255 + self.max_val / 2) / self.max_val) as u8
        }
    }
}

fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?))
}

fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?))
}

fn read_le_i32(bytes: &[u8], offset: usize) -> Option<i32> {
    Some(i32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?))
}

/// Decodes standard Windows clipboard DIB/DIBV5 (24-bit BI_RGB and 32-bit BI_RGB / BI_BITFIELDS).
/// Handles both standard BITMAPV5HEADER layouts (pixels at offset 124) and Windows-synthesized
/// BITMAPV5HEADER + BI_BITFIELDS layouts that duplicate the 12-byte RGB masks after the header.
fn decode_dib(bytes: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let header_size = read_le_u32(bytes, 0)?;
    if !matches!(header_size, 40 | 52 | 56 | 108 | 124) {
        return None;
    }
    let header_len = header_size as usize;
    if bytes.len() < header_len {
        return None;
    }
    let width_i32 = read_le_i32(bytes, 4)?;
    let height_i32 = read_le_i32(bytes, 8)?;
    if width_i32 <= 0 || height_i32 == 0 || height_i32 == i32::MIN {
        return None;
    }
    let top_down = height_i32 < 0;
    let width = width_i32 as usize;
    let height = height_i32.unsigned_abs() as usize;
    if width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM {
        return None;
    }
    let rgba_len = width.checked_mul(height)?.checked_mul(4)?;
    if rgba_len > MAX_IMAGE_RGBA_BYTES {
        return None;
    }
    let planes = read_le_u16(bytes, 12)?;
    let bit_count = read_le_u16(bytes, 14)?;
    let compression = read_le_u32(bytes, 16)?;
    let clr_used = read_le_u32(bytes, 32)? as usize;
    if planes != 1 {
        return None;
    }

    match (bit_count, compression) {
        (24, 0) => {
            let palette_bytes = if header_len == 40 { clr_used.checked_mul(4)? } else { 0 };
            let pixel_offset = header_len.checked_add(palette_bytes)?;
            let row_stride = width.checked_mul(3)?.checked_add(3)? & !3;
            let pixel_bytes = row_stride.checked_mul(height)?;
            let pixels = bytes.get(pixel_offset..pixel_offset.checked_add(pixel_bytes)?)?;
            let mut out = vec![0u8; rgba_len];
            for y in 0..height {
                let src_y = if top_down { y } else { height - 1 - y };
                let src_row = &pixels[src_y * row_stride..src_y * row_stride + width * 3];
                let dst_row = &mut out[y * width * 4..(y + 1) * width * 4];
                for x in 0..width {
                    let s = x * 3;
                    let d = x * 4;
                    dst_row[d] = src_row[s + 2];
                    dst_row[d + 1] = src_row[s + 1];
                    dst_row[d + 2] = src_row[s];
                    dst_row[d + 3] = 255;
                }
            }
            Some((width, height, out))
        }
        (32, 0 | 3 | 6) => {
            let row_stride = width.checked_mul(4)?;
            let pixel_bytes = row_stride.checked_mul(height)?;
            let (r_mask, g_mask, b_mask, a_mask, pixel_offset) = if compression == 0 {
                let palette_bytes = if header_len == 40 { clr_used.checked_mul(4)? } else { 0 };
                (
                    0x00ff0000u32,
                    0x0000ff00u32,
                    0x000000ffu32,
                    0xff000000u32,
                    header_len.checked_add(palette_bytes)?,
                )
            } else if header_len == 40 {
                let mask_count = if compression == 6 { 4 } else { 3 };
                let r = read_le_u32(bytes, 40)?;
                let g = read_le_u32(bytes, 44)?;
                let b = read_le_u32(bytes, 48)?;
                let a = if compression == 6 { read_le_u32(bytes, 52)? } else { 0 };
                (r, g, b, a, 40 + mask_count * 4)
            } else {
                let r = read_le_u32(bytes, 40)?;
                let g = read_le_u32(bytes, 44)?;
                let b = read_le_u32(bytes, 48)?;
                let a = if header_len >= 56 { read_le_u32(bytes, 52)? } else { 0 };
                let has_extra_masks = header_len >= 108
                    && compression == 3
                    && bytes.len() >= header_len.saturating_add(12).saturating_add(pixel_bytes)
                    && bytes.get(header_len..header_len + 12) == bytes.get(40..52);
                let offset = if has_extra_masks { header_len + 12 } else { header_len };
                (r, g, b, a, offset)
            };

            let r_bf = BitMask::from_u32(r_mask)?;
            let g_bf = BitMask::from_u32(g_mask)?;
            let b_bf = BitMask::from_u32(b_mask)?;
            let a_bf = BitMask::from_u32(a_mask)?;
            if r_bf.bits == 0 || g_bf.bits == 0 || b_bf.bits == 0 {
                return None;
            }
            let pixels = bytes.get(pixel_offset..pixel_offset.checked_add(pixel_bytes)?)?;
            let mut out = vec![0u8; rgba_len];
            let mut any_alpha = false;
            let mut any_rgb = false;
            let standard_bgra = r_mask == 0x00ff0000
                && g_mask == 0x0000ff00
                && b_mask == 0x000000ff
                && (a_mask == 0 || a_mask == 0xff000000);

            for y in 0..height {
                let src_y = if top_down { y } else { height - 1 - y };
                let src_row = &pixels[src_y * row_stride..(src_y + 1) * row_stride];
                let dst_row = &mut out[y * row_stride..(y + 1) * row_stride];
                if standard_bgra {
                    for (src, dst) in src_row
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .zip(dst_row.as_chunks_mut::<4>().0.iter_mut())
                    {
                        let r = src[2];
                        let g = src[1];
                        let b = src[0];
                        let a = if a_mask == 0 { 255 } else { src[3] };
                        dst[0] = r;
                        dst[1] = g;
                        dst[2] = b;
                        dst[3] = a;
                        any_alpha |= a != 0;
                        any_rgb |= (r | g | b) != 0;
                    }
                } else {
                    for (src, dst) in src_row
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .zip(dst_row.as_chunks_mut::<4>().0.iter_mut())
                    {
                        let px = u32::from_le_bytes(*src);
                        let r = r_bf.extract(px);
                        let g = g_bf.extract(px);
                        let b = b_bf.extract(px);
                        let a = if a_bf.bits == 0 { 255 } else { a_bf.extract(px) };
                        dst[0] = r;
                        dst[1] = g;
                        dst[2] = b;
                        dst[3] = a;
                        any_alpha |= a != 0;
                        any_rgb |= (r | g | b) != 0;
                    }
                }
            }
            if !any_alpha && (compression == 0 || any_rgb) {
                for px in out.as_chunks_mut::<4>().0 {
                    px[3] = 255;
                }
            }
            Some((width, height, out))
        }
        _ => None,
    }
}

fn read_png_file(path: &str) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("图片不存在: {e}"))?;
    if meta.len() > MAX_CLIPBOARD_PNG_BYTES as u64 {
        return Err("图片尺寸过大，拒绝解码".into());
    }
    std::fs::read(path).map_err(|e| format!("图片不存在: {e}"))
}

fn decode_png_bytes(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let info = reader.info();
    let (w, h) = (info.width as usize, info.height as usize);
    let rgba_len = w
        .checked_mul(h)
        .and_then(|n| n.checked_mul(4))
        .ok_or("图片尺寸过大，拒绝解码")?;
    if w == 0 || h == 0 || w > MAX_IMAGE_DIM || h > MAX_IMAGE_DIM || rgba_len > MAX_IMAGE_RGBA_BYTES {
        return Err("图片尺寸过大，拒绝解码".into());
    }
    let out_size = reader.output_buffer_size().ok_or("图片尺寸过大，拒绝解码")?;
    if out_size > MAX_IMAGE_RGBA_BYTES {
        return Err("图片尺寸过大，拒绝解码".into());
    }
    let mut buf = vec![0; out_size];
    let frame = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(frame.buffer_size());
    let rgba = match frame.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf
            .as_chunks::<3>().0
            .iter()
            .flat_map(|&[r, g, b]| [r, g, b, 255])
            .collect(),
        png::ColorType::Grayscale => buf
            .iter()
            .flat_map(|&v| [v, v, v, 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buf
            .as_chunks::<2>().0
            .iter()
            .flat_map(|&[v, a]| [v, v, v, a])
            .collect(),
        _ => return Err("不支持的图片格式".into()),
    };
    if rgba.len() != rgba_len {
        return Err("图片数据长度无效".into());
    }
    Ok((w, h, rgba))
}

fn decode_png(path: &str) -> Result<(usize, usize, Vec<u8>), String> {
    decode_png_bytes(&read_png_file(path)?)
}

fn open_clipboard_inner(owner: Option<HWND>, timeout: Duration, yield_to_foreground: bool) -> bool {
    let start = Instant::now();
    let mut attempt = 0u32;
    loop {
        if yield_to_foreground && watcher_should_yield() {
            return false;
        }
        if unsafe { OpenClipboard(owner) }.is_ok() {
            return true;
        }
        let elapsed = start.elapsed();
        if elapsed >= timeout {
            return false;
        }
        let step = match attempt {
            0..=5 => Duration::from_millis(4),
            6..=15 => Duration::from_millis(10),
            _ => Duration::from_millis(20),
        };
        thread::sleep(step.min(timeout.saturating_sub(elapsed)));
        attempt = attempt.saturating_add(1);
    }
}

fn open_clipboard(owner: Option<HWND>) -> bool {
    open_clipboard_inner(owner, Duration::from_millis(900), false)
}

fn open_clipboard_watcher(owner: Option<HWND>) -> bool {
    open_clipboard_inner(owner, Duration::from_millis(200), true)
}

fn read_file_list() -> Result<Option<Vec<String>>, ()> {
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP).is_err() {
            return Ok(None);
        }
        if !open_clipboard_watcher(None) {
            return Err(());
        }
        let mut out = vec![];
        if let Ok(h) = GetClipboardData(CF_HDROP) {
            let hdrop = HDROP(h.0);
            let n = DragQueryFileW(hdrop, u32::MAX, None);
            for i in 0..n {
                let len = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                out.push(String::from_utf16_lossy(&buf[..len]));
            }
        }
        let _ = CloseClipboard();
        Ok(Some(out))
    }
}

pub fn copy_files(paths: &[&str]) -> Result<(), String> {
    set_file_list(paths)
}

fn set_file_list(paths: &[&str]) -> Result<(), String> { set_file_list_sequence(paths).map(|_| ()) }

fn set_file_list_sequence(paths: &[&str]) -> Result<u32, String> {
    let mut wide: Vec<u16> = vec![];
    for p in paths {
        wide.extend(p.encode_utf16());
        wide.push(0);
    }
    wide.push(0);
    // DROPFILES { pFiles: u32, pt: POINT, fNC: BOOL, fWide: BOOL } = 20 bytes
    let header = 20usize;
    let mut buf = vec![0u8; header + wide.len() * 2];
    buf[0..4].copy_from_slice(&(header as u32).to_le_bytes());
    buf[16..20].copy_from_slice(&1u32.to_le_bytes());
    for (i, unit) in wide.iter().enumerate() {
        let off = header + i * 2;
        buf[off..off + 2].copy_from_slice(&unit.to_le_bytes());
    }
    write_formats_sequence(vec![(CF_HDROP, buf)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dib_preserves_alpha_and_flips_rows() {
        let dib = image_dib(1, 2, &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 124);
        assert_eq!(u32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(&dib[124..], &[7, 6, 5, 8, 3, 2, 1, 4]);
    }

    #[test]
    fn partial_control_changes_preserve_other_field_in_either_order() {
        let initial = ClipboardControls { paused_until: 0, excluded_apps: vec!["old.exe".into()] };
        let pause = merge_controls(&initial, Some(-1), None).unwrap();
        let both = merge_controls(&pause, None, Some(vec![" secret.exe ".into()])).unwrap();
        assert_eq!(both.paused_until, -1);
        assert_eq!(both.excluded_apps, ["secret.exe"]);
        let exclusions = merge_controls(&initial, None, Some(vec!["secret.exe".into()])).unwrap();
        let both = merge_controls(&exclusions, Some(-1), None).unwrap();
        assert_eq!(both.paused_until, -1);
        assert_eq!(both.excluded_apps, ["secret.exe"]);
        assert!(merge_controls(&both, Some(-2), None).is_err());
    }

    #[test]
    fn own_file_sequence_attribution_respects_exclusions_and_unknown_owners() {
        let own = || Some("pipe".to_string());
        let settings = ClipboardControls { paused_until: 0, excluded_apps: vec!["secret.exe".into()] };
        let source = attributed_owner(42, 42, None, own);
        assert_eq!(source.as_deref(), Some("pipe"));
        assert!(capture_allowed(&settings, source.as_deref(), 0));
        let excluded = ClipboardControls { paused_until: 0, excluded_apps: vec!["PIPE.EXE".into()] };
        assert!(!capture_allowed(&excluded, source.as_deref(), 0));
        assert_eq!(attributed_owner(43, 42, None, own), None);
        let open = ClipboardControls { paused_until: 0, excluded_apps: Vec::new() };
        assert_eq!(capture_source(&settings, None, || Some("editor".into())), None);
        assert_eq!(capture_source(&ClipboardControls::default(), None, || Some("editor".into())), None);
        assert_eq!(capture_source(&open, None, || Some("editor".into())), Some(Some("editor".into())));
        // Ownerless image-only copies (e.g. PrtScn, Win+Shift+S) fall back to foreground
        // while still honoring exclusions when an excluded app is active.
        let fg_editor = capture_source_for(&ClipboardControls::default(), None, true, || Some("editor".into()));
        assert_eq!(fg_editor, Some(Some("editor".into())));
        assert!(capture_allowed(&ClipboardControls::default(), fg_editor.unwrap().as_deref(), 0));
        let fg_secret = capture_source_for(&ClipboardControls::default(), None, true, || Some("KeePassXC".into()));
        assert_eq!(fg_secret, Some(Some("KeePassXC".into())));
        assert!(!capture_allowed(&ClipboardControls::default(), fg_secret.unwrap().as_deref(), 0));
        assert_eq!(capture_source_for(&ClipboardControls::default(), None, true, || None), Some(None));
        assert_eq!(attributed_owner(0, 0, None, own), None);
        assert_eq!(attributed_owner(43, 42, Some("secret".into()), own).as_deref(), Some("secret"));
        assert!(!capture_allowed(&settings, Some("secret"), 0));
    }

    #[test]
    fn snapshot_blocks_deletion_until_image_is_decoded_and_releases_before_write() {
        use std::sync::{Arc, mpsc};
        let lock = Arc::new(Mutex::new(()));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let worker_lock = Arc::clone(&lock);
        let worker = thread::spawn(move || {
            snapshot_with(&worker_lock, || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
                Ok(vec![1, 2, 3])
            }).unwrap()
        });
        entered_rx.recv().unwrap();
        assert!(lock.try_lock().is_err());
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), vec![1, 2, 3]);
        assert!(lock.try_lock().is_ok());
    }

    #[test]
    fn sensitive_clear_preserves_replaced_clipboard() {
        assert!(same_clipboard_sequence(123, 123));
        assert!(!same_clipboard_sequence(123, 124));
        assert!(!same_clipboard_sequence(0, 0));
    }

    #[test]
    fn invalid_control_files_pause_recording() {
        for data in [b"{".as_slice(), b"{}", br#"{"paused_until":-2,"excluded_apps":[]}"#] {
            assert_eq!(parse_controls(data).paused_until, -1);
        }
        let loaded = parse_controls(br#"{"paused_until":0,"excluded_apps":["secret.exe"]}"#);
        assert_eq!(loaded.paused_until, 0);
        assert_eq!(loaded.excluded_apps, ["secret.exe"]);
    }

    #[test]
    fn pause_and_exclusions_apply_at_capture_time() {
        let mut settings = ClipboardControls::default();
        assert!(capture_allowed(&settings, Some("Editor"), 1000));
        settings.paused_until = 2000;
        assert!(!capture_allowed(&settings, Some("Editor"), 1000));
        assert!(capture_allowed(&settings, Some("Editor"), 2000));
        settings.paused_until = -1;
        assert!(!capture_allowed(&settings, None, i64::MAX));
        settings.paused_until = 0;
        settings.excluded_apps = vec!["C:\\Tools\\PASSWORD.EXE".into()];
        assert!(!capture_allowed(&settings, Some("password"), 1000));
        assert!(capture_allowed(&settings, Some("Editor"), 1000));
    }

    #[test]
    fn default_controls_exclude_password_managers_while_respecting_saved_empty_list() {
        let defaults = ClipboardControls::default();
        assert_eq!(defaults.paused_until, 0);
        assert!(!defaults.excluded_apps.is_empty());
        for app in ["1Password", "Bitwarden", "KeePass", "KeePassXC", "Proton Pass"] {
            assert!(!capture_allowed(&defaults, Some(app), 0), "{app} should be excluded by default");
        }
        assert!(capture_allowed(&defaults, Some("Editor"), 0));

        // Missing file falls back to defaults.
        let missing = std::env::temp_dir().join(format!("pipe-missing-controls-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&missing);
        let loaded_missing = load_controls(&missing);
        assert_eq!(loaded_missing.excluded_apps, defaults.excluded_apps);

        // Explicitly saved empty exclusion list is preserved.
        let cleared = parse_controls(br#"{"paused_until":0,"excluded_apps":[]}"#);
        assert_eq!(cleared.paused_until, 0);
        assert!(cleared.excluded_apps.is_empty());
        assert!(capture_allowed(&cleared, Some("KeePassXC"), 0));
    }

    #[test]
    fn privacy_restricted_covers_all_four_markers_and_fail_closed() {
        assert!(!privacy_restricted(true, false, false, None, None));
        assert!(!privacy_restricted(true, false, false, Some(Some(1)), Some(Some(1))));
        assert!(privacy_restricted(true, true, false, Some(Some(1)), Some(Some(1))));
        assert!(privacy_restricted(true, false, true, Some(Some(1)), Some(Some(1))));
        assert!(privacy_restricted(true, false, false, Some(Some(0)), Some(Some(1))));
        assert!(privacy_restricted(true, false, false, Some(Some(1)), Some(Some(0))));
        assert!(privacy_restricted(true, false, false, Some(None), None));
        assert!(privacy_restricted(true, false, false, None, Some(None)));
        assert!(privacy_restricted(false, false, false, None, None));
    }

    #[test]
    fn retries_locked_clipboard_and_rechecks_privacy() {
        use std::cell::Cell;
        let captures = Cell::new(0);
        let capture = |_| { captures.set(captures.get() + 1); Ok(Some(true)) };
        assert_eq!(capture_checked(7, || None, || 7, capture).unwrap(), None);
        assert_eq!(capture_checked(7, || Some(false), || 7, capture).unwrap(), Some(false));
        assert_eq!(captures.get(), 0);
        assert_eq!(capture_checked(7, || Some(true), || 8, capture).unwrap(), Some(false));
        assert_eq!(captures.get(), 0);
        assert_eq!(capture_checked(7, || Some(true), || 7, |_| Ok(None)).unwrap(), None);
        assert_eq!(capture_checked(7, || Some(false), || 7, capture).unwrap(), Some(false));
        assert_eq!(captures.get(), 0);
        assert_eq!(capture_checked(7, || Some(true), || 7, capture).unwrap(), Some(true));
        assert_eq!(captures.get(), 1);
    }

    #[test]
    fn clipboard_latency_sample() -> rusqlite::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE clips(id INTEGER PRIMARY KEY, kind, content, source, created_at, pinned, width, height);
             WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 500)
             INSERT INTO clips SELECT i, 'text', '测试文本 ' || i, 'Editor', i, 0, NULL, NULL FROM ids;",
        )?;
        let mut elapsed = Vec::new();
        for _ in 0..50 {
            let start = std::time::Instant::now();
            let matches = list_rows(&db, "测试", None)?;
            elapsed.push(start.elapsed());
            assert_eq!(matches.len(), 500);
        }
        elapsed.sort();
        println!("500 clipboard rows P95 = {:?}", elapsed[47]);
        Ok(())
    }

    #[test]
    fn history_includes_old_pins_and_searches_beyond_preview() -> rusqlite::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE clips(id INTEGER PRIMARY KEY, kind, content, source, created_at, pinned, width, height);
             WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 501)
             INSERT INTO clips SELECT i, 'text', 'short', NULL, i, i = 1, NULL, NULL FROM ids;",
        )?;
        let text = "文".repeat(6000) + "tail";
        db.execute("UPDATE clips SET content = ?1 WHERE id = 1", [&text])?;
        let all = list_rows(&db, "", None)?;
        assert_eq!(all.len(), 501);
        assert!(all[500].pinned);
        assert_eq!(list_rows(&db, "", Some(8))?.len(), 8);
        let found = list_rows(&db, "tail", None)?;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].text_chars, Some(6004));
        assert_eq!(found[0].content.chars().count(), PREVIEW_CHARS);
        Ok(())
    }

    #[test]
    fn escape_like_escapes_sql_wildcards() {
        assert_eq!(escape_like("100%_\\test"), "100\\%\\_\\\\test");
    }

    #[test]
    fn thumb_dimensions_cover_hidpi_box_and_keep_small_originals() {
        assert_eq!(thumb_dimensions(2300, 1284), Some((720, 402)));
        assert_eq!(thumb_dimensions(3840, 2160), Some((720, 405)));
        assert_eq!(thumb_dimensions(2560, 739), Some((831, 240)));
        assert_eq!(thumb_dimensions(1080, 3600), Some((720, 2400)));
        assert_eq!(thumb_dimensions(6000, 200), Some((2400, 80)));
        assert_eq!(thumb_dimensions(1452, 165), None);
        assert_eq!(thumb_dimensions(350, 280), None);
        assert_eq!(thumb_dimensions(125, 151), None);
    }

    #[test]
    fn downscale_rgba_preserves_solid_colors_and_premultiplied_alpha() {
        let mut rgba = Vec::with_capacity(640 * 320 * 4);
        for _ in 0..(640 * 320) {
            rgba.extend_from_slice(&[128, 64, 200, 255]);
        }
        let out = downscale_rgba(640, 320, &rgba, 320, 160);
        assert_eq!(out.len(), 320 * 160 * 4);
        assert_eq!(&out[0..4], &[128, 64, 200, 255]);
        assert_eq!(&out[(160 * 320 - 1) * 4..], &[128, 64, 200, 255]);

        // Left half transparent black, right half opaque white: semi-transparent edge stays white.
        let mut split = vec![0u8; 64 * 16 * 4];
        for y in 0..16 {
            for x in 32..64 {
                let o = (y * 64 + x) * 4;
                split[o..o + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        let edge = downscale_rgba(64, 16, &split, 16, 4);
        for px in edge.as_chunks::<4>().0 {
            if px[3] > 0 {
                assert!(px[0] >= 250 && px[1] >= 250 && px[2] >= 250, "got {px:?}");
            }
        }
    }

    #[test]
    fn selection_suppress_tracks_depth_and_ignored_sequences() {
        let before = SELECTION_SUPPRESS_DEPTH.load(std::sync::atomic::Ordering::Acquire);
        {
            let guard = begin_selection_suppress();
            assert_eq!(
                SELECTION_SUPPRESS_DEPTH.load(std::sync::atomic::Ordering::Acquire),
                before + 1
            );
            guard.ignore_sequence(987_654);
            guard.ignore_sequence(0);
        }
        assert_eq!(
            SELECTION_SUPPRESS_DEPTH.load(std::sync::atomic::Ordering::Acquire),
            before
        );
        assert!(take_ignored_sequence(987_654));
        assert!(!take_ignored_sequence(987_654));
        assert!(!take_ignored_sequence(0));
    }

    #[test]
    fn dibv5_and_png_round_trip_without_truncating_pixels() {
        // 2x2 RGBA with mixed transparency (exact 124 + 16 byte layout that image 0.25's BmpDecoder rejects).
        let rgba = vec![
            10, 20, 30, 255,   40, 50, 60, 128,
            70, 80, 90, 0,     100, 110, 120, 200,
        ];
        let dib = image_dib(2, 2, &rgba);
        assert_eq!(dib.len(), 124 + rgba.len());
        assert_eq!(decode_dib(&dib), Some((2, 2, rgba.clone())));

        let png = icons::encode_png_fast(2, 2, &rgba).expect("encode_png_fast");
        assert_eq!(decode_png_bytes(&png).unwrap(), (2, 2, rgba));
    }

    #[test]
    fn decode_dib_handles_windows_synthesized_extra_masks_and_standard_dibs() {
        let rgba = vec![
            255, 0, 0, 255,   0, 255, 0, 255,
            0, 0, 255, 255,   12, 34, 56, 255,
        ];
        let base = image_dib(2, 2, &rgba);
        // Simulate Windows user32 synthesizing 12 duplicate mask bytes right after BITMAPV5HEADER.
        let mut synthesized = Vec::with_capacity(base.len() + 12);
        synthesized.extend_from_slice(&base[..124]);
        synthesized.extend_from_slice(&base[40..52]);
        synthesized.extend_from_slice(&base[124..]);
        assert_eq!(decode_dib(&synthesized), Some((2, 2, rgba.clone())));

        // 40-byte BITMAPINFOHEADER 24-bit BI_RGB with odd width (3x1 -> 9 bytes padded to 12).
        let mut dib24 = vec![0u8; 40 + 12];
        dib24[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib24[4..8].copy_from_slice(&3i32.to_le_bytes());
        dib24[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib24[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib24[14..16].copy_from_slice(&24u16.to_le_bytes());
        // BGR pixels: (1,2,3), (4,5,6), (7,8,9)
        dib24[40..49].copy_from_slice(&[3, 2, 1, 6, 5, 4, 9, 8, 7]);
        assert_eq!(
            decode_dib(&dib24),
            Some((3, 1, vec![1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255]))
        );

        // 40-byte BITMAPINFOHEADER top-down 32-bit BI_RGB with zeroed XRGB alpha -> opaque 255.
        let mut dib32_xrgb = vec![0u8; 40 + 8];
        dib32_xrgb[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib32_xrgb[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib32_xrgb[8..12].copy_from_slice(&(-1i32).to_le_bytes());
        dib32_xrgb[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib32_xrgb[14..16].copy_from_slice(&32u16.to_le_bytes());
        dib32_xrgb[40..48].copy_from_slice(&[30, 20, 10, 0, 60, 50, 40, 0]);
        assert_eq!(
            decode_dib(&dib32_xrgb),
            Some((2, 1, vec![10, 20, 30, 255, 40, 50, 60, 255]))
        );

        // 40-byte BITMAPINFOHEADER 32-bit BI_BITFIELDS (masks immediately after 40-byte header).
        let mut dib32_bf = vec![0u8; 40 + 12 + 4];
        dib32_bf[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib32_bf[4..8].copy_from_slice(&1i32.to_le_bytes());
        dib32_bf[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib32_bf[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib32_bf[14..16].copy_from_slice(&32u16.to_le_bytes());
        dib32_bf[16..20].copy_from_slice(&3u32.to_le_bytes());
        dib32_bf[40..44].copy_from_slice(&0x00ff0000u32.to_le_bytes());
        dib32_bf[44..48].copy_from_slice(&0x0000ff00u32.to_le_bytes());
        dib32_bf[48..52].copy_from_slice(&0x000000ffu32.to_le_bytes());
        dib32_bf[52..56].copy_from_slice(&[99, 88, 77, 0]);
        assert_eq!(decode_dib(&dib32_bf), Some((1, 1, vec![77, 88, 99, 255])));

        // Reject malformed / truncated DIBs cleanly.
        assert_eq!(decode_dib(&base[..123]), None);
        assert_eq!(decode_dib(&base[..base.len() - 1]), None);
        let mut bad_height = dib32_xrgb.clone();
        bad_height[8..12].copy_from_slice(&i32::MIN.to_le_bytes());
        assert_eq!(decode_dib(&bad_height), None);
    }

    #[test]
    fn unlocked_privacy_clear_fails_closed_on_any_marker_or_exclusion() {
        assert!(unlocked_privacy_clear(true, false, false, false));
        assert!(!unlocked_privacy_clear(false, false, false, false));
        assert!(!unlocked_privacy_clear(true, true, false, false));
        assert!(!unlocked_privacy_clear(true, false, true, false));
        assert!(!unlocked_privacy_clear(true, false, false, true));
    }

    #[test]
    fn watcher_open_yields_immediately_during_selection_suppress() {
        let _guard = begin_selection_suppress();
        let start = Instant::now();
        assert!(!open_clipboard_watcher(None));
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn watcher_open_yields_immediately_during_foreground_priority() {
        let _guard = begin_clipboard_priority();
        let start = Instant::now();
        assert!(!open_clipboard_watcher(None));
        assert!(start.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn decode_utf16le_clipboard_handles_cjk_nul_and_odd_bytes() {
        let mut bytes: Vec<u8> = "Hi中文".encode_utf16().chain([0, 'X' as u16]).flat_map(u16::to_le_bytes).collect();
        bytes.push(0xFF);
        assert_eq!(decode_utf16le_clipboard(&bytes).as_deref(), Some("Hi中文"));
        assert_eq!(decode_utf16le_clipboard(&[0, 0]).as_deref(), Some(""));
    }

    #[test]
    fn clipboard_busy_error_names_holder_when_available() {
        assert_eq!(
            format_clipboard_busy_error(Some("Excel".into())),
            "剪贴板正被 Excel 占用，请稍后重试"
        );
        assert_eq!(
            format_clipboard_busy_error(Some("   ".into())),
            "剪贴板正被其他程序占用，请稍后重试"
        );
        assert_eq!(
            format_clipboard_busy_error(None),
            "剪贴板正被其他程序占用，请稍后重试"
        );
    }
}
