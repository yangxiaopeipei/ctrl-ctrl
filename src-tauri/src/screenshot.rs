//! Physical-pixel desktop capture and screenshot session lifecycle.
use crate::{config, icons, pin};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, WebviewWindow};
use windows::{
    core::{w, Interface, BOOL, HSTRING},
    Foundation::{PropertyType, PropertyValue},
    Graphics::Imaging::{
        BitmapAlphaMode, BitmapEncoder, BitmapPixelFormat, BitmapPropertySet, BitmapTypedValue,
    },
    Storage::Streams::{DataReader, InMemoryRandomAccessStream},
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::{
            Dwm::{
                DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK,
                DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWA_TRANSITIONS_FORCEDISABLED,
                DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
            },
            Gdi::*,
        },
        Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH},
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
            },
            SystemInformation::GetLocalTime,
            Variant::{VARIANT, VT_DISPATCH, VT_I4},
        },
        UI::{
            Accessibility::{
                AccessibleObjectFromWindow, CUIAutomation, CUIAutomation8, IAccessible,
                IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest, IUIAutomationCondition,
                IUIAutomationElement, TreeScope_Children, TreeScope_Element,
                UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId,
                UIA_CustomControlTypeId, UIA_DocumentControlTypeId, UIA_GroupControlTypeId,
                UIA_IsOffscreenPropertyId, UIA_ListControlTypeId, UIA_PaneControlTypeId,
                UIA_TabControlTypeId, UIA_TableControlTypeId, UIA_TreeControlTypeId,
                UIA_WindowControlTypeId,
            },
            HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI},
            Shell::{
                Common::COMDLG_FILTERSPEC, FileSaveDialog, IFileSaveDialog, SIGDN_FILESYSPATH,
            },
            WindowsAndMessaging::*,
        },
    },
};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RectPx {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Serialize)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    scale_factor: f64,
}
#[derive(Clone, Serialize)]
pub struct CaptureMeta {
    id: u64,
    origin_x: i32,
    origin_y: i32,
    width: u32,
    height: u32,
    cursor_x: i32,
    cursor_y: i32,
    monitors: Vec<MonitorRect>,
    windows: Vec<RectPx>,
    intent: String,
}
struct Session {
    meta: CaptureMeta,
    rgba: Arc<Vec<u8>>,
    window_hwnds: Vec<(isize, RectPx)>,
    prev_foreground: isize,
    staged: Option<Vec<u8>>,
    presented: bool,
}
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static LAST_SELECTION: Mutex<Option<RectPx>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
// Serialize capture/finish so stale commands cannot affect a newer session.
static OPERATION: Mutex<()> = Mutex::new(());

#[derive(Default)]
struct CaptureDelay {
    // None means no delay is active; Some(true) means it was cancelled.
    state: Mutex<Option<bool>>,
    wake: Condvar,
}
impl CaptureDelay {
    fn begin(&self) -> CaptureDelayGuard<'_> {
        *self.state.lock() = Some(false);
        CaptureDelayGuard(self)
    }
    fn cancel(&self) -> bool {
        let mut state = self.state.lock();
        if let Some(cancelled) = state.as_mut() {
            *cancelled = true;
            self.wake.notify_all();
            true
        } else {
            false
        }
    }
    fn wait(&self, duration: Duration) -> bool {
        let mut state = self.state.lock();
        let deadline = Instant::now() + duration;
        while *state == Some(false) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else { break };
            self.wake.wait_for(&mut state, remaining);
        }
        let cancelled = *state == Some(true);
        *state = None;
        cancelled
    }
}
struct CaptureDelayGuard<'a>(&'a CaptureDelay);
impl Drop for CaptureDelayGuard<'_> {
    fn drop(&mut self) {
        *self.0.state.lock() = None;
    }
}
static CAPTURE_DELAY: CaptureDelay = CaptureDelay { state: Mutex::new(None), wake: Condvar::new() };

#[derive(Default)]
struct OverlayHideState {
    pending: usize,
    needs_flush: bool,
    failed: bool,
    failure_generation: u64,
}
#[derive(Default)]
struct OverlayHideBarrier {
    state: Mutex<OverlayHideState>,
    wake: Condvar,
}
impl OverlayHideBarrier {
    fn begin(&self) {
        self.state.lock().pending += 1;
    }
    fn complete(&self, success: bool) {
        self.complete_recovery(success, None);
    }
    fn complete_recovery(&self, success: bool, recovery: Option<u64>) {
        let mut state = self.state.lock();
        state.pending -= 1;
        state.needs_flush |= success;
        if !success {
            state.failed = true;
            state.failure_generation = state.failure_generation.wrapping_add(1);
        } else if recovery == Some(state.failure_generation) {
            state.failed = false;
        }
        self.wake.notify_all();
    }
    fn wait(&self, timeout: Duration) -> Result<(), String> {
        let mut state = self.state.lock();
        let deadline = Instant::now() + timeout;
        while state.pending != 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err("timed out waiting for screenshot overlay to hide".into());
            };
            self.wake.wait_for(&mut state, remaining);
        }
        Ok(())
    }
    fn failure_generation(&self) -> u64 {
        self.state.lock().failure_generation
    }
    fn require_flush(&self) {
        self.state.lock().needs_flush = true;
    }
    // Call while holding OPERATION, so another hide cannot be queued after this check.
    fn take_flush(&self) -> Result<Option<bool>, String> {
        let mut state = self.state.lock();
        if state.pending != 0 { return Ok(None); }
        if state.failed { return Err("screenshot overlay could not be hidden".into()); }
        Ok(Some(std::mem::take(&mut state.needs_flush)))
    }
}
static OVERLAY_HIDE: OverlayHideBarrier = OverlayHideBarrier {
    state: Mutex::new(OverlayHideState { pending: 0, needs_flush: false, failed: false, failure_generation: 0 }),
    wake: Condvar::new(),
};

pub(crate) fn cancel_capture_delay() -> bool {
    CAPTURE_DELAY.cancel()
}
// Track the hidden screenshot overlay's pre-applied desktop bounds so show() avoids resizing WebView2.
static OVERLAY_BOUNDS: Mutex<Option<(i32, i32, i32, i32)>> = Mutex::new(None);
// Monotonic sequence for latest-wins hit-testing so stale cursor probes abort immediately.
static LATEST_HIT_SEQ: AtomicU64 = AtomicU64::new(0);
// Timestamp (ms) of the last Escape handled inside the overlay DOM (e.g. clearing selection).
static LAST_DOM_ESC_MS: AtomicU64 = AtomicU64::new(0);

fn screenshot_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "screenshot" {
        Ok(())
    } else {
        Err("screenshot window required".into())
    }
}
fn image_len(width: u32, height: u32) -> Result<usize, String> {
    if width == 0 || height == 0 {
        return Err("empty image".into());
    }
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|n| *n <= 512 * 1024 * 1024)
        .ok_or_else(|| "image too large".into())
}
fn validate_rect(rect: RectPx, width: u32, height: u32) -> Result<(), String> {
    if rect.x < 0
        || rect.y < 0
        || rect.width == 0
        || rect.height == 0
        || (rect.x as u32)
            .checked_add(rect.width)
            .filter(|v| *v <= width)
            .is_none()
        || (rect.y as u32)
            .checked_add(rect.height)
            .filter(|v| *v <= height)
            .is_none()
    {
        return Err("selection outside captured desktop".into());
    }
    image_len(rect.width, rect.height)?;
    Ok(())
}
fn crop(rgba: &[u8], width: u32, height: u32, rect: RectPx) -> Result<Vec<u8>, String> {
    validate_rect(rect, width, height)?;
    if rgba.len() != image_len(width, height)? {
        return Err("invalid frame length".into());
    }
    let stride = width as usize * 4;
    let row = rect.width as usize * 4;
    let mut out = Vec::with_capacity(image_len(rect.width, rect.height)?);
    for y in rect.y as usize..rect.y as usize + rect.height as usize {
        let start = y * stride + rect.x as usize * 4;
        out.extend_from_slice(&rgba[start..start + row]);
    }
    Ok(out)
}
fn waiting_for_presentation(session: Option<&Session>, id: u64) -> bool {
    session.is_some_and(|s| s.meta.id == id && !s.presented)
}
fn session(id: u64) -> Result<(CaptureMeta, Arc<Vec<u8>>), String> {
    let guard = SESSION.lock();
    let s = guard
        .as_ref()
        .filter(|s| s.meta.id == id)
        .ok_or("stale screenshot session")?;
    Ok((s.meta.clone(), s.rgba.clone()))
}
fn rect_from_win(r: RECT) -> Option<RectPx> {
    let width = r.right.checked_sub(r.left)?;
    let height = r.bottom.checked_sub(r.top)?;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(RectPx {
        x: r.left,
        y: r.top,
        width: width as u32,
        height: height as u32,
    })
}
unsafe extern "system" fn monitor_proc(mon: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
    let out = &mut *(data.0 as *mut Vec<MonitorRect>);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(mon, &mut info).as_bool() {
        if let (Some(r), Some(work)) = (rect_from_win(info.rcMonitor), rect_from_win(info.rcWork)) {
            let mut x = 96;
            let mut y = 96;
            let _ = GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &mut x, &mut y);
            out.push(MonitorRect {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                work_x: work.x,
                work_y: work.y,
                work_w: work.width,
                work_h: work.height,
                scale_factor: x as f64 / 96.0,
            });
        }
    }
    BOOL(1)
}
struct WindowEnumCtx<'a> {
    skip_hwnd: isize,
    out: &'a mut Vec<(isize, RectPx)>,
}

unsafe extern "system" fn window_proc(hwnd: HWND, data: LPARAM) -> BOOL {
    let ctx = &mut *(data.0 as *mut WindowEnumCtx<'_>);
    if hwnd.0 as isize == ctx.skip_hwnd {
        return BOOL(1);
    }
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return BOOL(1);
    }
    // Visible app windows (including Settings, popups, and pins) are kept for capture and snapping.
    let mut cloaked = 0u32;
    let _ = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut _ as *mut c_void,
        4,
    );
    if cloaked != 0 {
        return BOOL(1);
    }
    let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if (ex & WS_EX_LAYERED.0) != 0 {
        if (ex & WS_EX_TRANSPARENT.0) != 0 {
            return BOOL(1);
        }
        let mut alpha = 255u8;
        let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
        if GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
            && (flags.0 & LWA_ALPHA.0) != 0
            && alpha == 0
        {
            return BOOL(1);
        }
    }
    let mut cls_buf = [0u16; 64];
    let cls_len = GetClassNameW(hwnd, &mut cls_buf) as usize;
    if cls_len > 0 {
        let cls = String::from_utf16_lossy(&cls_buf[..cls_len]);
        if matches!(
            cls.as_str(),
            "Progman"
                | "WorkerW"
                | "EdgeUiInputTopWndClass"
                | "Shell_InputSwitchTopLevelWindow"
                | "ForegroundStaging"
                | "ApplicationManager_DesktopShellWindow"
        ) {
            return BOOL(1);
        }
    }
    let mut r = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut r as *mut _ as *mut c_void,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_err()
        && GetWindowRect(hwnd, &mut r).is_err()
    {
        return BOOL(1);
    }
    if let Some(r) = rect_from_win(r) {
        if r.width >= 8 && r.height >= 8 {
            ctx.out.push((hwnd.0 as isize, r));
        }
    }
    BOOL(1)
}

struct HitTestReq {
    seq: u64,
    hwnd: isize,
    abs_x: i32,
    abs_y: i32,
    win_rect: RectPx,
    reply: mpsc::Sender<Vec<RectPx>>,
}

struct HitMailbox {
    slot: Mutex<Option<HitTestReq>>,
    ready: Condvar,
}

static UIA_MAILBOX: OnceLock<Arc<HitMailbox>> = OnceLock::new();

fn rect_contains_pt(r: RectPx, x: i32, y: i32) -> bool {
    i64::from(x) >= i64::from(r.x)
        && i64::from(y) >= i64::from(r.y)
        && i64::from(x) < i64::from(r.x) + i64::from(r.width)
        && i64::from(y) < i64::from(r.y) + i64::from(r.height)
}

fn rect_intersect(a: RectPx, b: RectPx) -> Option<RectPx> {
    let left = i64::from(a.x.max(b.x));
    let top = i64::from(a.y.max(b.y));
    let right = (i64::from(a.x) + i64::from(a.width))
        .min(i64::from(b.x) + i64::from(b.width));
    let bottom = (i64::from(a.y) + i64::from(a.height))
        .min(i64::from(b.y) + i64::from(b.height));
    if right <= left || bottom <= top {
        return None;
    }
    Some(RectPx {
        x: left as i32,
        y: top as i32,
        width: (right - left) as u32,
        height: (bottom - top) as u32,
    })
}

fn rect_area(r: RectPx) -> u64 {
    r.width as u64 * r.height as u64
}

fn rects_nearly_equal(a: RectPx, b: RectPx) -> bool {
    (i64::from(a.x) - i64::from(b.x)).abs() <= 2
        && (i64::from(a.y) - i64::from(b.y)).abs() <= 2
        && (a.width as i64 - b.width as i64).abs() <= 4
        && (a.height as i64 - b.height as i64).abs() <= 4
}

fn finalize_hit_rects(
    raw: Vec<RectPx>,
    win_rect: RectPx,
    abs_x: i32,
    abs_y: i32,
    desktop: RectPx,
) -> Vec<RectPx> {
    let clipped_win = rect_intersect(win_rect, desktop);
    let mut abs_rects: Vec<RectPx> = Vec::with_capacity(raw.len() + 1);
    for r in raw {
        let Some(c) = rect_intersect(r, win_rect).and_then(|c| rect_intersect(c, desktop)) else {
            continue;
        };
        if c.width >= 6 && c.height >= 6 && rect_contains_pt(c, abs_x, abs_y) {
            abs_rects.push(c);
        }
    }
    if let Some(w) = clipped_win {
        if w.width >= 6 && w.height >= 6 && rect_contains_pt(w, abs_x, abs_y) {
            abs_rects.push(w);
        }
    }
    abs_rects.sort_by_key(|r| rect_area(*r));
    let mut deduped: Vec<RectPx> = Vec::with_capacity(abs_rects.len());
    for r in abs_rects {
        let rel = RectPx {
            x: r.x - desktop.x,
            y: r.y - desktop.y,
            width: r.width,
            height: r.height,
        };
        if !deduped.iter().any(|existing| rects_nearly_equal(*existing, rel)) {
            deduped.push(rel);
        }
    }
    deduped
}

struct ChildEnumCtx<'a> {
    abs_x: i32,
    abs_y: i32,
    win_rect: RectPx,
    out: &'a mut Vec<(isize, RectPx)>,
}

unsafe extern "system" fn child_window_proc(hwnd: HWND, data: LPARAM) -> BOOL {
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let ctx = &mut *(data.0 as *mut ChildEnumCtx<'_>);
    let mut r = RECT::default();
    if GetWindowRect(hwnd, &mut r).is_ok() {
        if let Some(rect) = rect_from_win(r).and_then(|c| rect_intersect(c, ctx.win_rect)) {
            if rect.width >= 6
                && rect.height >= 6
                && rect_contains_pt(rect, ctx.abs_x, ctx.abs_y)
            {
                ctx.out.push((hwnd.0 as isize, rect));
            }
        }
    }
    BOOL(1)
}

/// Fast (<0.2ms) Win32 child window hit-test; returns matching child HWNDs sorted smallest first.
unsafe fn enum_child_hwnds_at(
    top_hwnd: isize,
    abs_x: i32,
    abs_y: i32,
    win_rect: RectPx,
) -> Vec<(isize, RectPx)> {
    let mut out = Vec::new();
    let mut ctx = ChildEnumCtx {
        abs_x,
        abs_y,
        win_rect,
        out: &mut out,
    };
    let _ = EnumChildWindows(
        Some(HWND(top_hwnd as *mut c_void)),
        Some(child_window_proc),
        LPARAM(&mut ctx as *mut _ as isize),
    );
    out.sort_by_key(|(_, r)| rect_area(*r));
    out
}

unsafe fn msaa_acc_rect(acc: &IAccessible, child_id: i32, win_rect: RectPx, abs_x: i32, abs_y: i32) -> Option<RectPx> {
    let mut left = 0i32;
    let mut top = 0i32;
    let mut width = 0i32;
    let mut height = 0i32;
    let var = VARIANT::from(child_id);
    if acc
        .accLocation(&mut left, &mut top, &mut width, &mut height, &var)
        .is_err()
    {
        return None;
    }
    if width < 6 || height < 6 {
        return None;
    }
    let rect = RectPx {
        x: left,
        y: top,
        width: width as u32,
        height: height as u32,
    };
    let clipped = rect_intersect(rect, win_rect)?;
    if clipped.width >= 6 && clipped.height >= 6 && rect_contains_pt(clipped, abs_x, abs_y) {
        Some(clipped)
    } else {
        None
    }
}

/// Delegates hit-testing to the target process via MSAA IAccessible::accHitTest (O(depth) RPCs).
/// Works reliably behind the fullscreen screenshot overlay for Chromium/Electron/WebView2/DirectUI/Win32.
unsafe fn msaa_hit_test(
    hwnd: isize,
    abs_x: i32,
    abs_y: i32,
    win_rect: RectPx,
    seq: u64,
    deadline: Instant,
    out: &mut Vec<RectPx>,
) {
    let mut raw: *mut c_void = std::ptr::null_mut();
    if AccessibleObjectFromWindow(
        HWND(hwnd as *mut c_void),
        OBJID_CLIENT.0 as u32,
        &IAccessible::IID,
        &mut raw,
    )
    .is_err()
        || raw.is_null()
    {
        return;
    }
    let mut cur = IAccessible::from_raw(raw);
    let mut last_rect = msaa_acc_rect(&cur, CHILDID_SELF as i32, win_rect, abs_x, abs_y);
    if let Some(r) = last_rect {
        out.push(r);
    }
    let mut same_streak = 0u32;
    for _ in 0..36 {
        if LATEST_HIT_SEQ.load(Ordering::Relaxed) != seq || Instant::now() >= deadline {
            break;
        }
        let Ok(hit) = cur.accHitTest(abs_x, abs_y) else {
            break;
        };
        let vt = hit.Anonymous.Anonymous.vt;
        if vt == VT_I4 {
            let child_id = hit.Anonymous.Anonymous.Anonymous.lVal;
            if child_id > 0 {
                if let Some(r) = msaa_acc_rect(&cur, child_id, win_rect, abs_x, abs_y) {
                    out.push(r);
                }
            }
            break;
        } else if vt == VT_DISPATCH {
            let disp_opt = &*hit.Anonymous.Anonymous.Anonymous.pdispVal;
            let Some(disp) = disp_opt.as_ref() else {
                break;
            };
            let Ok(next_acc) = disp.cast::<IAccessible>() else {
                break;
            };
            if next_acc.as_raw() == cur.as_raw() {
                break;
            }
            let next_rect = msaa_acc_rect(&next_acc, CHILDID_SELF as i32, win_rect, abs_x, abs_y);
            if let Some(r) = next_rect {
                out.push(r);
                if last_rect.is_some_and(|prev| rects_nearly_equal(prev, r)) {
                    same_streak += 1;
                    if same_streak >= 6 {
                        break;
                    }
                } else {
                    same_streak = 0;
                }
                last_rect = Some(r);
            } else {
                same_streak += 1;
                if same_streak >= 6 {
                    break;
                }
            }
            cur = next_acc;
        } else {
            break;
        }
    }
}

#[allow(non_upper_case_globals)]
fn is_container_control_type(ct: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID) -> bool {
    matches!(
        ct,
        UIA_PaneControlTypeId
            | UIA_GroupControlTypeId
            | UIA_CustomControlTypeId
            | UIA_DocumentControlTypeId
            | UIA_WindowControlTypeId
            | UIA_ListControlTypeId
            | UIA_TabControlTypeId
            | UIA_TableControlTypeId
            | UIA_TreeControlTypeId
    )
}

struct UiaSearch<'a> {
    true_cond: &'a IUIAutomationCondition,
    cache_req: &'a IUIAutomationCacheRequest,
    abs_x: i32,
    abs_y: i32,
    win_rect: RectPx,
    seq: u64,
    deadline: Instant,
    expansions: usize,
    out: &'a mut Vec<RectPx>,
}

impl UiaSearch<'_> {
    /// Cached multi-branch DFS using FindAllBuildCache (1 COM RPC per node instead of O(siblings)).
    /// Returns the smallest area found in this subtree (if any).
    unsafe fn dfs(&mut self, el: &IUIAutomationElement, depth: usize) -> Option<u64> {
        if depth >= 28
            || self.expansions >= 36
            || LATEST_HIT_SEQ.load(Ordering::Relaxed) != self.seq
            || Instant::now() >= self.deadline
        {
            return None;
        }
        self.expansions += 1;
        let Ok(children) = el.FindAllBuildCache(TreeScope_Children, self.true_cond, self.cache_req)
        else {
            return None;
        };
        let Ok(len) = children.Length() else {
            return None;
        };
        if len <= 0 {
            return None;
        }
        let mut hits: Vec<(IUIAutomationElement, RectPx, u64)> = Vec::new();
        let mut zero_containers: Vec<IUIAutomationElement> = Vec::new();
        for i in 0..len.min(512) {
            let Ok(child) = children.GetElement(i) else {
                continue;
            };
            if child.CachedIsOffscreen().is_ok_and(|b| b.as_bool()) {
                continue;
            }
            if let Ok(br) = child.CachedBoundingRectangle() {
                if let Some(rect) = rect_from_win(br).and_then(|c| rect_intersect(c, self.win_rect))
                {
                    if rect.width >= 6
                        && rect.height >= 6
                        && rect_contains_pt(rect, self.abs_x, self.abs_y)
                    {
                        let area = rect_area(rect);
                        self.out.push(rect);
                        hits.push((child, rect, area));
                    }
                    continue;
                }
            }
            // Some UWP/WPF/Chromium layout wrappers expose empty rects while their children are visible.
            if zero_containers.len() < 4
                && child
                    .CachedControlType()
                    .is_ok_and(is_container_control_type)
            {
                zero_containers.push(child);
            }
        }
        hits.sort_by_key(|(_, _, area)| *area);

        let mut best_area: Option<u64> = hits.first().map(|(_, _, a)| *a);
        let mut tried = 0usize;
        let mut prev_rect: Option<RectPx> = None;
        for (child, rect, area) in hits {
            if tried >= 3 {
                break;
            }
            if prev_rect.is_some_and(|p| rects_nearly_equal(p, rect)) && best_area.is_some_and(|b| b < area) {
                continue;
            }
            tried += 1;
            prev_rect = Some(rect);
            let sub = self.dfs(&child, depth + 1);
            if let Some(sub_area) = sub {
                best_area = Some(best_area.map_or(sub_area, |b| b.min(sub_area)));
                // If the smallest matching branch drilled into a strictly smaller descendant, stop exploring wider siblings.
                if sub_area < area {
                    break;
                }
            }
        }
        if best_area.is_none() {
            for container in zero_containers {
                if let Some(sub_area) = self.dfs(&container, depth + 1) {
                    best_area = Some(best_area.map_or(sub_area, |b| b.min(sub_area)));
                    break;
                }
            }
        }
        best_area
    }
}

struct UiaRuntime {
    uia: IUIAutomation,
    true_cond: IUIAutomationCondition,
    cache_req: IUIAutomationCacheRequest,
}

impl UiaRuntime {
    unsafe fn init() -> Option<Self> {
        let uia: IUIAutomation = if let Ok(u2) =
            CoCreateInstance::<_, IUIAutomation2>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        {
            let _ = u2.SetConnectionTimeout(80);
            let _ = u2.SetTransactionTimeout(120);
            let _ = u2.SetAutoSetFocus(false);
            u2.cast().ok()?
        } else {
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?
        };
        let true_cond = uia.CreateTrueCondition().ok()?;
        let cache_req = uia.CreateCacheRequest().ok()?;
        let _ = cache_req.AddProperty(UIA_BoundingRectanglePropertyId);
        let _ = cache_req.AddProperty(UIA_IsOffscreenPropertyId);
        let _ = cache_req.AddProperty(UIA_ControlTypePropertyId);
        let _ = cache_req.SetTreeScope(TreeScope_Element);
        let _ = cache_req.SetTreeFilter(&true_cond);
        Some(Self {
            uia,
            true_cond,
            cache_req,
        })
    }

    unsafe fn probe_hwnd(
        &self,
        hwnd: isize,
        req: &HitTestReq,
        deadline: Instant,
        out: &mut Vec<RectPx>,
    ) {
        let Ok(root) = self.uia.ElementFromHandle(HWND(hwnd as *mut c_void)) else {
            return;
        };
        let mut search = UiaSearch {
            true_cond: &self.true_cond,
            cache_req: &self.cache_req,
            abs_x: req.abs_x,
            abs_y: req.abs_y,
            win_rect: req.win_rect,
            seq: req.seq,
            deadline,
            expansions: 0,
            out,
        };
        let _ = search.dfs(&root, 0);
    }
}

unsafe fn perform_hit_test(rt: Option<&UiaRuntime>, req: &HitTestReq) -> Vec<RectPx> {
    let deadline = Instant::now() + Duration::from_millis(130);
    let mut collected = vec![req.win_rect];
    if !IsWindowVisible(HWND(req.hwnd as *mut c_void)).as_bool() {
        return collected;
    }

    // 1. Instant (<0.2ms) Win32 child HWND hierarchy (catches CoreWindow, RenderWidgetHost, DirectUI, native controls).
    let child_hwnds = enum_child_hwnds_at(req.hwnd, req.abs_x, req.abs_y, req.win_rect);
    for (_, r) in &child_hwnds {
        collected.push(*r);
    }
    let deepest_hwnd = child_hwnds.first().map(|(h, _)| *h).unwrap_or(req.hwnd);

    // 2. Fast in-process MSAA accHitTest (drills 30+ levels in Chrome/Electron/WebView2/DirectUI/Win32 in ~5-15ms).
    let before_msaa = collected.len();
    msaa_hit_test(
        deepest_hwnd,
        req.abs_x,
        req.abs_y,
        req.win_rect,
        req.seq,
        deadline,
        &mut collected,
    );
    if deepest_hwnd != req.hwnd
        && collected.len() == before_msaa
        && LATEST_HIT_SEQ.load(Ordering::Relaxed) == req.seq
        && Instant::now() < deadline
    {
        msaa_hit_test(
            req.hwnd,
            req.abs_x,
            req.abs_y,
            req.win_rect,
            req.seq,
            deadline,
            &mut collected,
        );
    }

    // Determine whether MSAA already reached a fine-grained control so we can skip redundant UIA work.
    let win_area = rect_area(req.win_rect).max(1);
    let smallest_so_far = collected
        .iter()
        .map(|r| rect_area(*r))
        .min()
        .unwrap_or(win_area);
    let msaa_added_distinct = collected[before_msaa..]
        .iter()
        .any(|r| !rects_nearly_equal(*r, req.win_rect) && rect_area(*r) * 6 < win_area);

    // 3. Cached UIA8 traversal for WinUI 3 / UWP / WPF / XAML Islands / titlebar controls or coarse MSAA results.
    if let Some(rt) = rt {
        let need_uia = !msaa_added_distinct || smallest_so_far * 8 >= win_area;
        if need_uia
            && LATEST_HIT_SEQ.load(Ordering::Relaxed) == req.seq
            && Instant::now() < deadline
        {
            let before_uia = collected.len();
            rt.probe_hwnd(
                deepest_hwnd,
                req,
                deadline,
                &mut collected,
            );
            // If probing the child HWND didn't find anything finer, also probe the top-level window (e.g. titlebar/frame).
            let uia_found_smaller = collected[before_uia..]
                .iter()
                .any(|r| rect_area(*r) < smallest_so_far);
            if deepest_hwnd != req.hwnd
                && !uia_found_smaller
                && LATEST_HIT_SEQ.load(Ordering::Relaxed) == req.seq
                && Instant::now() < deadline
            {
                rt.probe_hwnd(
                    req.hwnd,
                    req,
                    deadline,
                    &mut collected,
                );
            }
        }
    }
    collected
}

fn hit_mailbox() -> &'static Arc<HitMailbox> {
    UIA_MAILBOX.get_or_init(|| {
        let mailbox = Arc::new(HitMailbox {
            slot: Mutex::new(None),
            ready: Condvar::new(),
        });
        let worker_box = mailbox.clone();
        std::thread::spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let rt = UiaRuntime::init();
            loop {
                let req = {
                    let mut guard = worker_box.slot.lock();
                    while guard.is_none() {
                        worker_box.ready.wait(&mut guard);
                    }
                    guard.take().unwrap()
                };
                if LATEST_HIT_SEQ.load(Ordering::Relaxed) != req.seq {
                    continue;
                }
                let rects = perform_hit_test(rt.as_ref(), &req);
                let _ = req.reply.send(rects);
            }
        });
        mailbox
    })
}

fn bgra_to_rgba_opaque(src: &[u8]) -> Vec<u8> {
    let pixels = src.len() / 4;
    let mut out = Vec::<u8>::with_capacity(pixels * 4);
    let dst = out.spare_capacity_mut();
    for i in 0..pixels {
        let base = i * 4;
        dst[base].write(src[base + 2]);
        dst[base + 1].write(src[base + 1]);
        dst[base + 2].write(src[base]);
        dst[base + 3].write(255);
    }
    unsafe {
        out.set_len(pixels * 4);
    }
    out
}

fn set_overlay_cloaked(raw_hwnd: isize, cloaked: bool) {
    if raw_hwnd == 0 {
        return;
    }
    let val: u32 = if cloaked { 1 } else { 0 };
    unsafe {
        let _ = DwmSetWindowAttribute(
            HWND(raw_hwnd as *mut c_void),
            DWMWA_CLOAK,
            &val as *const _ as *const c_void,
            std::mem::size_of_val(&val) as u32,
        );
    }
}

fn set_overlay_passive(raw_hwnd: isize, enabled: bool) {
    if raw_hwnd == 0 {
        return;
    }
    let passive = (WS_EX_TRANSPARENT.0 | WS_EX_NOACTIVATE.0) as i32;
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE);
        let mut next = (ex & !(WS_EX_APPWINDOW.0 as i32)) | (WS_EX_TOOLWINDOW.0 as i32);
        if enabled {
            next |= passive;
        } else {
            next &= !passive;
        }
        if next != ex {
            let _ = SetWindowLongW(hwnd, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

fn configure_overlay_dwm(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    crate::input::make_tool_window(raw_hwnd);
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        let disable_anim: u32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_TRANSITIONS_FORCEDISABLED,
            &disable_anim as *const _ as *const c_void,
            std::mem::size_of_val(&disable_anim) as u32,
        );
        let corner = DWMWCP_DONOTROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const _ as *const c_void,
            std::mem::size_of_val(&corner) as u32,
        );
    }
}

fn do_hide_overlay_on_ui_thread(raw_hwnd: isize, restore_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        if restore_hwnd != 0 && GetForegroundWindow() == hwnd {
            let prev = HWND(restore_hwnd as *mut c_void);
            if IsWindow(Some(prev)).as_bool()
                && IsWindowVisible(prev).as_bool()
                && !IsIconic(prev).as_bool()
            {
                let _ = SetForegroundWindow(prev);
            }
        }
        set_overlay_cloaked(raw_hwnd, true);
        set_overlay_passive(raw_hwnd, false);
        let _ = ShowWindow(hwnd, SW_HIDE);
        set_overlay_cloaked(raw_hwnd, false);
    }
}

/// Hides the screenshot overlay atomically on its owning UI thread without DWM fade-out,
/// cloak races, or lingering click-through / no-activate flags.
fn hide_overlay(window: &WebviewWindow, restore_hwnd: isize) -> Result<(), String> {
    dispatch_overlay_hide(window, restore_hwnd, None)
}

fn dispatch_overlay_hide(window: &WebviewWindow, restore_hwnd: isize, recovery: Option<u64>) -> Result<(), String> {
    OVERLAY_HIDE.begin();
    let result = crate::input::try_run_on_window_thread(window, move |raw_hwnd| {
        do_hide_overlay_on_ui_thread(raw_hwnd, restore_hwnd);
        let hwnd = HWND(raw_hwnd as *mut c_void);
        let hidden = unsafe { !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() };
        OVERLAY_HIDE.complete_recovery(hidden, recovery);
    });
    if result.is_err() {
        OVERLAY_HIDE.complete(false);
    }
    result
}

fn ensure_overlay_bounds(raw_hwnd: isize, x: i32, y: i32, w: i32, h: i32) {
    if raw_hwnd == 0 || w <= 0 || h <= 0 {
        return;
    }
    let bounds = (x, y, w, h);
    let mut guard = OVERLAY_BOUNDS.lock();
    if *guard == Some(bounds) {
        return;
    }
    unsafe {
        if SetWindowPos(
            HWND(raw_hwnd as *mut c_void),
            None,
            x,
            y,
            w,
            h,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        )
        .is_ok()
        {
            *guard = Some(bounds);
        }
    }
}

// Serialized by OPERATION on a worker. A freshly loaded overlay retrieves
// the session via screenshot_pending if it missed screenshot-start.
fn capture_overlay(app: &tauri::AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("screenshot") {
        return Ok(window);
    }
    let config = app.config().app.windows.iter().find(|w| w.label == "screenshot")
        .ok_or("screenshot window unavailable")?;
    tauri::WebviewWindowBuilder::from_config(app, config)
        .and_then(|builder| builder.build())
        .map_err(|e| e.to_string())
}
pub(crate) unsafe fn capture_pixels(x: i32, y: i32, width: u32, height: u32) -> Result<Vec<u8>, String> {
    capture_pixels_opts(x, y, width, height, false)
}

pub(crate) unsafe fn capture_pixels_opts(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    draw_cursor: bool,
) -> Result<Vec<u8>, String> {
    let len = image_len(width, height)?;
    let dc = GetDC(None);
    if dc.0.is_null() {
        return Err("GetDC failed".into());
    }
    let mem = CreateCompatibleDC(Some(dc));
    if mem.0.is_null() {
        ReleaseDC(None, dc);
        return Err("CreateCompatibleDC failed".into());
    }
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
        Ok(b) => b,
        Err(e) => {
            let _ = DeleteDC(mem);
            ReleaseDC(None, dc);
            return Err(e.to_string());
        }
    };
    let old = SelectObject(mem, bitmap.into());
    let result = BitBlt(
        mem,
        0,
        0,
        width as i32,
        height as i32,
        Some(dc),
        x,
        y,
        SRCCOPY | CAPTUREBLT,
    )
    .map_err(|e| e.to_string())
    .and_then(|_| {
        if draw_cursor {
            let mut ci = CURSORINFO {
                cbSize: std::mem::size_of::<CURSORINFO>() as u32,
                ..Default::default()
            };
            if GetCursorInfo(&mut ci).is_ok() && (ci.flags.0 & CURSOR_SHOWING.0) != 0 {
                let icon = HICON(ci.hCursor.0);
                let mut ii = ICONINFO::default();
                let (hx, hy) = if GetIconInfo(icon, &mut ii).is_ok() {
                    if !ii.hbmMask.is_invalid() {
                        let _ = DeleteObject(ii.hbmMask.into());
                    }
                    if !ii.hbmColor.is_invalid() {
                        let _ = DeleteObject(ii.hbmColor.into());
                    }
                    (ii.xHotspot as i32, ii.yHotspot as i32)
                } else {
                    (0, 0)
                };
                let cx = ci.ptScreenPos.x.saturating_sub(x).saturating_sub(hx);
                let cy = ci.ptScreenPos.y.saturating_sub(y).saturating_sub(hy);
                if cx > -128 && cy > -128 && cx < width as i32 + 128 && cy < height as i32 + 128 {
                    let _ = DrawIconEx(mem, cx, cy, icon, 0, 0, 0, None, DI_NORMAL);
                }
            }
        }
        if bits.is_null() {
            return Err("empty bitmap".into());
        }
        if !GdiFlush().as_bool() {
            return Err("GDI flush failed".into());
        }
        let raw = std::slice::from_raw_parts(bits as *const u8, len);
        Ok(bgra_to_rgba_opaque(raw))
    });
    SelectObject(mem, old);
    let _ = DeleteObject(bitmap.into());
    let _ = DeleteDC(mem);
    ReleaseDC(None, dc);
    result
}

/// Blocking: call from a worker thread. Only one screenshot may start or finish at a time.
/// Keeps Ctrl Ctrl's own visible windows on screen so global-hotkey captures can screenshot them.
pub fn start_capture(app: &tauri::AppHandle, intent: &str) -> Result<(), String> {
    start_capture_inner(app, intent, false)
}

/// Starts a screenshot triggered from inside the main launcher command list, hiding only the launcher window.
pub fn start_capture_from_launcher(app: &tauri::AppHandle, intent: &str) -> Result<(), String> {
    start_capture_inner(app, intent, true)
}

fn start_capture_inner(app: &tauri::AppHandle, intent: &str, hide_main: bool) -> Result<(), String> {
    // Never wait for the UI thread while holding OPERATION: UI callbacks may need it.
    let mut retried_hide = false;
    let (_op, overlay_needs_flush) = loop {
        OVERLAY_HIDE.wait(Duration::from_secs(2))?;
        let Some(op) = OPERATION.try_lock() else { return Ok(()) };
        match OVERLAY_HIDE.take_flush() {
            Ok(Some(flush)) => break (op, flush),
            Ok(None) => drop(op),
            Err(error) => {
                if retried_hide { return Err(error); }
                retried_hide = true;
                let generation = OVERLAY_HIDE.failure_generation();
                if let Some(window) = app.get_webview_window("screenshot") {
                    dispatch_overlay_hide(&window, 0, Some(generation))?;
                } else {
                    // A destroyed overlay cannot appear in the next frame, but DWM may
                    // still have its last frame queued.
                    OVERLAY_HIDE.begin();
                    OVERLAY_HIDE.complete_recovery(true, Some(generation));
                }
                drop(op);
            }
        }
    };
    if overlay_needs_flush {
        let flushed = unsafe { DwmFlush().is_ok() && DwmFlush().is_ok() };
        if !flushed {
            OVERLAY_HIDE.require_flush();
            return Err("could not synchronize screenshot overlay with compositor".into());
        }
    }
    if !matches!(intent, "capture" | "ocr" | "translate" | "scroll" | "gif" | "color") {
        return Err("invalid capture intent".into());
    }
    if crate::capture_live::is_running() {
        crate::capture_live::reveal_bar(app);
        return Err("正在录制 GIF 或长截图中，请先在控制条中完成或取消当前任务".into());
    }
    if SESSION.lock().is_some() {
        return Ok(());
    }
    let delay = Duration::from_secs(config::get().screenshot_delay_secs as u64);
    // Register before cold WebView creation, which can take longer than the delay itself.
    let mut delay_guard = (!delay.is_zero()).then(|| CAPTURE_DELAY.begin());
    let overlay = capture_overlay(app)?;
    let overlay_hwnd = overlay.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    let toast_hwnd = app
        .get_webview_window("capture-toast")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .unwrap_or(0);
    let mut hidden = Vec::new();
    let mut cancelled = false;
    type CapturedFrame = (CaptureMeta, Vec<u8>, Vec<(isize, RectPx)>, isize);
    let captured = (|| -> Result<CapturedFrame, String> {
        let mut hid_any = false;
        if let Some(toast) = app.get_webview_window("capture-toast") {
            if toast.is_visible().unwrap_or(false) {
                crate::capture_toast::hide(app);
                hid_any = true;
            }
        }
        if let Some(pbar) = app.get_webview_window("pin-bar") {
            if pbar.is_visible().unwrap_or(false) {
                crate::pin::hide_pin_bar(app);
                hid_any = true;
            }
        }
        if hide_main {
            if let Some(main_win) = app.get_webview_window("main") {
                if main_win.is_visible().map_err(|e| e.to_string())? {
                    main_win.hide().map_err(|e| e.to_string())?;
                    hidden.push(main_win);
                    hid_any = true;
                }
            }
        }
        if !delay.is_zero() {
            let was_cancelled = CAPTURE_DELAY.wait(delay);
            drop(delay_guard.take());
            if was_cancelled {
                cancelled = true;
                return Err("capture cancelled".into());
            }
        }
        // Only wait for DWM to drop just-hidden windows when something was actually hidden.
        if hid_any {
            let flushed = unsafe { DwmFlush().is_ok() && DwmFlush().is_ok() };
            if !flushed {
                std::thread::sleep(Duration::from_millis(35));
            }
        }
        let fg = crate::input::foreground_hwnd();
        let prev_foreground = if fg != 0 && fg != overlay_hwnd && fg != toast_hwnd {
            fg
        } else {
            0
        };
        let (x, y, w, h) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        if w <= 0 || h <= 0 {
            return Err("virtual desktop unavailable".into());
        }
        let rgba = unsafe { capture_pixels(x, y, w as u32, h as u32)? };
        // Keep the hidden overlay pre-sized to the current desktop topology before emitting.
        configure_overlay_dwm(overlay_hwnd);
        ensure_overlay_bounds(overlay_hwnd, x, y, w, h);
        let mut monitors = Vec::new();
        let mut window_hwnds: Vec<(isize, RectPx)> = Vec::new();
        unsafe {
            if !EnumDisplayMonitors(
                None,
                None,
                Some(monitor_proc),
                LPARAM(&mut monitors as *mut _ as isize),
            )
            .as_bool()
            {
                return Err("monitor enumeration failed".into());
            }
            if intent != "color" {
                let mut enum_ctx = WindowEnumCtx {
                    skip_hwnd: overlay_hwnd,
                    out: &mut window_hwnds,
                };
                EnumWindows(
                    Some(window_proc),
                    LPARAM(&mut enum_ctx as *mut _ as isize),
                )
                .map_err(|e| e.to_string())?;
            }
        }
        let windows = window_hwnds.iter().map(|(_, r)| *r).collect();
        let mut cursor = windows::Win32::Foundation::POINT { x, y };
        let _ = unsafe { GetCursorPos(&mut cursor) };
        let meta = CaptureMeta {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            origin_x: x,
            origin_y: y,
            width: w as u32,
            height: h as u32,
            cursor_x: cursor.x.saturating_sub(x).clamp(0, w - 1),
            cursor_y: cursor.y.saturating_sub(y).clamp(0, h - 1),
            monitors,
            windows,
            intent: intent.into(),
        };
        Ok((meta, rgba, window_hwnds, prev_foreground))
    })();
    let (meta, rgba, window_hwnds, prev_foreground) = match captured {
        Ok(captured) => captured,
        Err(error) => {
            for win in hidden {
                let _ = win.show();
            }
            if cancelled {
                drop(_op);
                crate::capture_toast::show(app, "success", "已取消截图", "", 1800, vec![], crate::capture_toast::ToastContext::default());
                return Ok(());
            }
            return Err(error);
        }
    };
    *SESSION.lock() = Some(Session {
        meta: meta.clone(),
        rgba: Arc::new(rgba),
        window_hwnds,
        prev_foreground,
        staged: None,
        presented: false,
    });
    let id = meta.id;
    // Wake the WebView compositor while DWM-cloaked, click-through, and non-activating via
    // SW_SHOWNOACTIVATE (avoiding overlay.show(), which calls SW_SHOW in Tao and steals focus
    // from the active app while the overlay is still invisible, shrinking its taskbar indicator).
    set_overlay_cloaked(overlay_hwnd, true);
    crate::input::run_on_window_thread(&overlay, move |raw_hwnd| {
        if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(id) {
            return;
        }
        set_overlay_cloaked(raw_hwnd, true);
        set_overlay_passive(raw_hwnd, true);
        unsafe {
            let hwnd = HWND(raw_hwnd as *mut c_void);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    });
    // The WebView may respond to this event immediately and needs the operation lock.
    drop(_op);
    if let Err(e) = overlay.emit("screenshot-start", meta) {
        abort_capture(app, Some(id));
        return Err(e.to_string());
    }
    // A failed or unloaded WebView must not leave capture permanently busy.
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15));
        let _op = OPERATION.lock();
        let expired = {
            let mut guard = SESSION.lock();
            if waiting_for_presentation(guard.as_ref(), id) {
                guard.take().map(|s| s.prev_foreground)
            } else {
                None
            }
        };
        if let Some(prev_fg) = expired {
            if let Some(window) = app.get_webview_window("screenshot") {
                let _ = hide_overlay(&window, prev_fg);
            }
        }
    });
    Ok(())
}
pub fn current_session_id() -> Option<u64> {
    SESSION.lock().as_ref().map(|s| s.meta.id)
}
pub(crate) fn hook_session_id() -> Option<u64> {
    SESSION.try_lock().and_then(|session| session.as_ref().map(|s| s.meta.id))
}
pub fn abort_capture(app: &tauri::AppHandle, expected_id: Option<u64>) {
    let _op = OPERATION.lock();
    let hide_restore = {
        let mut guard = SESSION.lock();
        match (expected_id, guard.as_ref().map(|s| s.meta.id)) {
            (Some(id), Some(cur)) if cur == id => guard.take().map(|s| s.prev_foreground),
            (None, None) => Some(0),
            _ => None,
        }
    };
    if let Some(prev_fg) = hide_restore {
        LATEST_HIT_SEQ.fetch_add(1, Ordering::Relaxed);
        if let Some(w) = app.get_webview_window("screenshot") {
            let _ = w.emit("screenshot-abort", expected_id);
            let _ = hide_overlay(&w, prev_fg);
        }
    }
}

/// Global Escape failsafe triggered by the low-level keyboard hook.
/// - Color picker has no selection state to undo, so Escape exits immediately.
/// - Other screenshot modes give the overlay DOM a brief window to handle Escape first
///   (e.g. clearing a selection), then force-abort if the overlay lacked keyboard focus.
pub fn handle_global_escape(app: &tauri::AppHandle, id: u64) {
    let active = {
        let guard = SESSION.lock();
        guard.as_ref().filter(|s| s.meta.id == id).map(|s| s.meta.intent == "color")
    };
    let Some(immediate) = active else {
        return;
    };
    if immediate {
        abort_capture(app, Some(id));
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(55));
        let still_same = SESSION.lock().as_ref().map(|s| s.meta.id) == Some(id);
        if !still_same {
            return;
        }
        let now = crate::paths::now_ms().max(0) as u64;
        let last_dom = LAST_DOM_ESC_MS.load(Ordering::Relaxed);
        if now.saturating_sub(last_dom) < 180 {
            return;
        }
        abort_capture(&app, Some(id));
    });
}

#[tauri::command]
pub fn screenshot_ack_escape(window: WebviewWindow) -> Result<(), String> {
    screenshot_only(&window)?;
    LAST_DOM_ESC_MS.store(crate::paths::now_ms().max(0) as u64, Ordering::Relaxed);
    Ok(())
}
/// Consumes an active screenshot session, hides the overlay, and returns the physical desktop rect.
pub(crate) fn consume_session_rect(
    window: &WebviewWindow,
    session_id: u64,
    rect: RectPx,
) -> Result<RectPx, String> {
    screenshot_only(window)?;
    let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
    let (meta, prev_fg) = {
        let guard = SESSION.lock();
        let s = guard
            .as_ref()
            .filter(|s| s.meta.id == session_id)
            .ok_or("stale screenshot session")?;
        (s.meta.clone(), s.prev_foreground)
    };
    validate_rect(rect, meta.width, meta.height)?;
    *LAST_SELECTION.lock() = Some(rect);
    let abs = RectPx {
        x: meta.origin_x.saturating_add(rect.x),
        y: meta.origin_y.saturating_add(rect.y),
        width: rect.width,
        height: rect.height,
    };
    hide_overlay(window, prev_fg)?;
    *SESSION.lock() = None;
    Ok(abs)
}

#[tauri::command]
pub fn screenshot_pending(window: WebviewWindow) -> Result<Option<CaptureMeta>, String> {
    screenshot_only(&window)?;
    Ok(SESSION.lock().as_ref().map(|s| s.meta.clone()))
}

#[tauri::command]
pub async fn screenshot_hit_test(
    window: WebviewWindow,
    session_id: u64,
    x: i32,
    y: i32,
) -> Result<Vec<RectPx>, String> {
    screenshot_only(&window)?;
    let (origin_x, origin_y, width, height, target, seq) = {
        let guard = SESSION.lock();
        let Some(s) = guard.as_ref().filter(|s| s.meta.id == session_id) else {
            return Ok(Vec::new());
        };
        let seq = LATEST_HIT_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        if x < 0 || y < 0 || x as u32 >= s.meta.width || y as u32 >= s.meta.height {
            return Ok(Vec::new());
        }
        let abs_x = s.meta.origin_x.saturating_add(x);
        let abs_y = s.meta.origin_y.saturating_add(y);
        let hit = s
            .window_hwnds
            .iter()
            .find(|(_, r)| rect_contains_pt(*r, abs_x, abs_y))
            .copied();
        (s.meta.origin_x, s.meta.origin_y, s.meta.width, s.meta.height, hit, seq)
    };
    let Some((hwnd, win_rect)) = target else {
        return Ok(Vec::new());
    };
    let abs_x = origin_x.saturating_add(x);
    let abs_y = origin_y.saturating_add(y);
    let rects = tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();
        let mailbox = hit_mailbox();
        {
            let mut slot = mailbox.slot.lock();
            *slot = Some(HitTestReq {
                seq,
                hwnd,
                abs_x,
                abs_y,
                win_rect,
                reply: tx,
            });
            mailbox.ready.notify_one();
        }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(rects) => rects,
            Err(_) => {
                // Fast fallback: still return Win32 child windows + top window if UIA/MSAA timed out or was superseded.
                let mut fallback = vec![win_rect];
                unsafe {
                    for (_, r) in enum_child_hwnds_at(hwnd, abs_x, abs_y, win_rect) {
                        fallback.push(r);
                    }
                }
                fallback
            }
        }
    })
    .await
    .unwrap_or_else(|_| vec![win_rect]);

    if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(session_id)
        || LATEST_HIT_SEQ.load(Ordering::Relaxed) != seq
    {
        return Ok(Vec::new());
    }
    Ok(finalize_hit_rects(
        rects, win_rect, abs_x, abs_y, RectPx { x: origin_x, y: origin_y, width, height },
    ))
}
/// Refresh the frozen color-picker frame without capturing the overlay itself.
#[tauri::command]
pub async fn screenshot_refresh_color(window: WebviewWindow, session_id: u64) -> Result<(), String> {
    screenshot_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
        let (meta, _) = session(session_id)?;
        if meta.intent != "color" { return Err("color picker session required".into()); }
        let current = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
        if current != (meta.origin_x, meta.origin_y, meta.width as i32, meta.height as i32) {
            return Err("display topology changed during capture".into());
        }
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        struct CloakGuard(isize);
        impl Drop for CloakGuard { fn drop(&mut self) { set_overlay_cloaked(self.0, false); } }
        set_overlay_cloaked(hwnd, true);
        let _cloak = CloakGuard(hwnd);
        unsafe { let _ = DwmFlush(); let _ = DwmFlush(); }
        let rgba = unsafe { capture_pixels(meta.origin_x, meta.origin_y, meta.width, meta.height)? };
        let mut guard = SESSION.lock();
        let active = guard.as_mut().filter(|s| s.meta.id == session_id).ok_or("stale screenshot session")?;
        active.rgba = Arc::new(rgba);
        active.staged = None;
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn screenshot_frame(
    window: WebviewWindow,
    session_id: u64,
) -> Result<tauri::ipc::Response, String> {
    screenshot_only(&window)?;
    let (_, rgba) = session(session_id)?;
    let body = tauri::async_runtime::spawn_blocking(move || (*rgba).clone())
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(body))
}
#[tauri::command]
pub fn screenshot_stage(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    screenshot_only(&window)?;
    let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
    let id: u64 = request
        .headers()
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("invalid screenshot session header")?;
    let mut guard = SESSION.lock();
    let s = guard
        .as_mut()
        .filter(|s| s.meta.id == id)
        .ok_or("stale screenshot session")?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes,
        _ => return Err("binary image required".into()),
    };
    if bytes.is_empty() || bytes.len() > s.rgba.len() || bytes.len() % 4 != 0 {
        return Err("invalid composited image length".into());
    }
    // Release a previous staging buffer before allocating its replacement.
    drop(s.staged.take());
    s.staged = Some(bytes.clone());
    Ok(())
}
#[tauri::command]
pub fn screenshot_ready(window: WebviewWindow, session_id: u64) -> Result<(), String> {
    screenshot_only(&window)?;
    let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
    let (meta, _) = session(session_id)?;
    let result = (|| {
        let current = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        let target_bounds = (
            meta.origin_x,
            meta.origin_y,
            meta.width as i32,
            meta.height as i32,
        );
        if current != target_bounds {
            return Err("display topology changed during capture".to_string());
        }
        let hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let raw_hwnd = hwnd.0 as isize;
        let app = window.app_handle().clone();
        let win_focus = window.clone();
        app.run_on_main_thread(move || {
            if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(session_id) {
                return;
            }
            let hwnd = HWND(raw_hwnd as *mut c_void);
            let already_sized = *OVERLAY_BOUNDS.lock() == Some(target_bounds);
            unsafe {
                if already_sized {
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOPMOST),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                } else if SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    target_bounds.0,
                    target_bounds.1,
                    target_bounds.2,
                    target_bounds.3,
                    SWP_NOACTIVATE,
                )
                .is_ok()
                {
                    *OVERLAY_BOUNDS.lock() = Some(target_bounds);
                }
                if !IsWindowVisible(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
                // Wait one vsync so DWM latches the newly composited WebView2 frame before uncloaking.
                let _ = DwmFlush();
            }
            set_overlay_passive(raw_hwnd, false);
            set_overlay_cloaked(raw_hwnd, false);
            // Wait one vsync so DWM presents the opaque fullscreen overlay over the taskbar
            // before transferring foreground focus away from the previously active app.
            unsafe {
                let _ = DwmFlush();
            }
            if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(session_id) {
                return;
            }
            crate::input::force_foreground(raw_hwnd);
            // Move keyboard focus into WebView2's inner Chromium widget so DOM keydown receives Escape/shortcuts.
            let _ = win_focus.set_focus();
        })
        .map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let prev_fg = SESSION.lock().take().map(|s| s.prev_foreground).unwrap_or(0);
        let _ = hide_overlay(&window, prev_fg);
    } else if let Some(s) = SESSION.lock().as_mut() {
        s.presented = true;
    }
    result
}
#[tauri::command]
pub async fn screenshot_cancel(window: WebviewWindow, session_id: u64) -> Result<(), String> {
    screenshot_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _op = OPERATION.lock();
        let mut guard = SESSION.lock();
        let hide_restore = match guard.as_ref() {
            None => Some(0),
            Some(s) if s.meta.id == session_id => guard.take().map(|s| s.prev_foreground),
            Some(_) => None,
        };
        drop(guard);
        if let Some(prev_fg) = hide_restore {
            LATEST_HIT_SEQ.fetch_add(1, Ordering::Relaxed);
            hide_overlay(&window, prev_fg)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn screenshot_nudge_cursor(
    window: WebviewWindow,
    session_id: u64,
    dx: i32,
    dy: i32,
) -> Result<(), String> {
    screenshot_only(&window)?;
    let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
    session(session_id)?;
    if dx.unsigned_abs() > 10 || dy.unsigned_abs() > 10 {
        return Err("invalid cursor movement".into());
    }
    unsafe {
        let mut p = Default::default();
        GetCursorPos(&mut p).map_err(|e| e.to_string())?;
        SetCursorPos(p.x.saturating_add(dx), p.y.saturating_add(dy)).map_err(|e| e.to_string())
    }
}
#[tauri::command]
pub fn screenshot_last_rect(window: WebviewWindow) -> Result<Option<RectPx>, String> {
    screenshot_only(&window)?;
    Ok(*LAST_SELECTION.lock())
}
#[tauri::command]
pub async fn screenshot_copy_color(
    window: WebviewWindow,
    session_id: u64,
    color: String,
) -> Result<bool, String> {
    screenshot_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _op = OPERATION.try_lock().ok_or("screenshot busy")?;
        let (prev_fg, is_color) = {
            let guard = SESSION.lock();
            let s = guard
                .as_ref()
                .filter(|s| s.meta.id == session_id)
                .ok_or("stale screenshot session")?;
            (s.prev_foreground, s.meta.intent == "color")
        };
        if color.is_empty() || color.len() > 64 || color.chars().any(char::is_control) {
            return Err("invalid color".into());
        }
        crate::clipboard::set_text(&color)?;
        let continuous = is_color && config::get().screenshot_color_continuous;
        if !continuous {
            hide_overlay(&window, prev_fg)?;
            *SESSION.lock() = None;
            crate::capture_toast::show_color(window.app_handle(), color);
        }
        Ok(continuous)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn encode(
    rgba: &[u8],
    width: u32,
    height: u32,
    format: &str,
    quality: u8,
) -> Result<Vec<u8>, String> {
    if rgba.len() != image_len(width, height)? {
        return Err("invalid image length".into());
    }
    if format == "png" {
        return icons::encode_png(width, height, rgba).ok_or_else(|| "PNG encoding failed".into());
    }
    if format != "jpg" {
        return Err("unsupported image format".into());
    }
    let _com = crate::ocr::WinRtComGuard::new()?;
    let do_encode = || -> windows::core::Result<Vec<u8>> {
        let stream = InMemoryRandomAccessStream::new()?;
        let options = BitmapPropertySet::new()?;
        let value = PropertyValue::CreateSingle(quality.clamp(1, 100) as f32 / 100.0)?;
        options.Insert(
            &HSTRING::from("ImageQuality"),
            &BitmapTypedValue::Create(&value, PropertyType::Single)?,
        )?;
        let encoder = BitmapEncoder::CreateWithEncodingOptionsAsync(
            BitmapEncoder::JpegEncoderId()?,
            &stream,
            &options,
        )?
        .get()?;
        encoder.SetPixelData(
            BitmapPixelFormat::Rgba8,
            BitmapAlphaMode::Ignore,
            width,
            height,
            96.0,
            96.0,
            rgba,
        )?;
        encoder.FlushAsync()?.get()?;
        let size = u32::try_from(stream.Size()?).map_err(|_| windows::core::Error::from_win32())?;
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        reader.LoadAsync(size)?.get()?;
        let mut bytes = vec![0; size as usize];
        reader.ReadBytes(&mut bytes)?;
        Ok(bytes)
    };
    do_encode().map_err(|e| e.to_string())
}
fn format_ocr_text(text: &str, keep_lines: bool) -> String {
    if keep_lines {
        text.trim().to_string()
    } else {
        fn cjk(c: char) -> bool {
            matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{ac00}'..='\u{d7af}')
        }
        fn punctuation(c: char) -> bool {
            matches!(c, '\u{3001}'..='\u{303f}' | '\u{ff01}'..='\u{ff60}' | '\u{2014}' | '\u{2018}' | '\u{2019}' | '\u{201c}' | '\u{201d}' | '\u{2026}')
        }
        let mut out = String::new();
        for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
            if let (Some(a), Some(b)) = (out.chars().last(), line.chars().next()) {
                if !punctuation(a) && !punctuation(b) && !(cjk(a) && cjk(b)) {
                    out.push(' ');
                }
            }
            out.push_str(line);
        }
        out
    }
}

fn filename_from_template(
    template: &str,
    format: &str,
    t: windows::Win32::Foundation::SYSTEMTIME,
) -> String {
    let date = format!("{:04}{:02}{:02}", t.wYear, t.wMonth, t.wDay);
    let time = format!("{:02}{:02}{:02}", t.wHour, t.wMinute, t.wSecond);
    let timestamp = format!("{date}_{time}");
    let mut stem = template.to_string();
    for (token, value) in [
        ("{timestamp}", timestamp.clone()), ("{date}", date), ("{time}", time),
        ("{year}", format!("{:04}", t.wYear)), ("{month}", format!("{:02}", t.wMonth)),
        ("{day}", format!("{:02}", t.wDay)), ("{hour}", format!("{:02}", t.wHour)),
        ("{minute}", format!("{:02}", t.wMinute)), ("{second}", format!("{:02}", t.wSecond)),
    ] {
        stem = stem.replace(token, &value);
    }
    let mut units = 0;
    let safe: String = stem.chars().map(|c| {
        if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c }
    }).take_while(|c| {
        units += c.len_utf16();
        units <= 120
    }).collect();
    let safe = safe.trim().trim_end_matches(['.', ' ']);
    let reserved = safe.split('.').next().unwrap_or("").to_ascii_uppercase();
    let is_reserved = matches!(reserved.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (reserved.len() == 4 && (reserved.starts_with("COM") || reserved.starts_with("LPT"))
            && matches!(reserved.as_bytes()[3], b'1'..=b'9'));
    let stem = if safe.is_empty() || is_reserved { format!("CtrlCtrl_{timestamp}") } else { safe.to_string() };
    format!("{stem}.{format}")
}

fn filename(format: &str) -> String {
    filename_from_template(&config::get().screenshot_filename_template, format, unsafe { GetLocalTime() })
}
fn collision_filename(name: &str, format: &str, n: u32) -> String {
    if n == 0 { return name.to_owned(); }
    let suffix = format!(".{format}");
    let stem = name.strip_suffix(&suffix).unwrap_or(name);
    format!("{stem}_{n}.{format}")
}
pub(crate) fn save_new(dir: &Path, bytes: &[u8], format: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = filename(format);
    for n in 0..10000 {
        let name = collision_filename(&name, format, n);
        let path = dir.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut f) => {
                if let Err(e) = f.write_all(bytes) {
                    drop(f);
                    let _ = std::fs::remove_file(&path);
                    return Err(e.to_string());
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("could not allocate screenshot filename".into())
}
fn dialog(default_format: &str) -> Result<Option<PathBuf>, String> {
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let run = || -> windows::core::Result<Option<PathBuf>> {
            let d: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
            let filters = [
                COMDLG_FILTERSPEC {
                    pszName: w!("PNG image"),
                    pszSpec: w!("*.png"),
                },
                COMDLG_FILTERSPEC {
                    pszName: w!("JPEG image"),
                    pszSpec: w!("*.jpg;*.jpeg"),
                },
            ];
            d.SetFileTypes(&filters)?;
            d.SetFileTypeIndex(if default_format == "jpg" { 2 } else { 1 })?;
            d.SetFileName(&HSTRING::from(filename(default_format)))?;
            d.SetDefaultExtension(&HSTRING::from(default_format))?;
            if let Err(e) = d.Show(None) {
                if e.code().0 as u32 == 0x800704c7 {
                    return Ok(None);
                }
                return Err(e);
            }
            let item = d.GetResult()?;
            let s = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = s.to_string();
            CoTaskMemFree(Some(s.0 as *const c_void));
            let mut path = PathBuf::from(path?);
            if path.extension().is_none() {
                path.set_extension(if d.GetFileTypeIndex()? == 2 {
                    "jpg"
                } else {
                    "png"
                });
            }
            Ok(Some(path))
        };
        let result = run().map_err(|e| e.to_string());
        if initialized {
            CoUninitialize();
        }
        result
    }
}
pub(crate) fn configured_save_dir() -> Result<PathBuf, String> {
    let cfg = config::get();
    if cfg.screenshot_save_dir.trim().is_empty() {
        let path = unsafe {
            windows::Win32::UI::Shell::SHGetKnownFolderPath(
                &windows::Win32::UI::Shell::FOLDERID_Pictures,
                windows::Win32::UI::Shell::KF_FLAG_DEFAULT,
                None,
            )
        }
        .map_err(|e| e.to_string())?;
        let value = unsafe { path.to_string() }.map_err(|e| e.to_string());
        unsafe {
            CoTaskMemFree(Some(path.0 as *const c_void));
        }
        Ok(PathBuf::from(value?).join("Ctrl Ctrl"))
    } else {
        Ok(PathBuf::from(&cfg.screenshot_save_dir))
    }
}

/// Save an RGBA image using the user's configured directory and format. Blocking.
pub fn quick_save(rgba: &[u8], width: u32, height: u32) -> Result<String, String> {
    let cfg = config::get();
    let format = configured_format(&cfg.screenshot_format);
    let dir = configured_save_dir()?;
    let bytes = encode(rgba, width, height, format, cfg.screenshot_jpg_quality)?;
    Ok(save_new(&dir, &bytes, format)?
        .to_string_lossy()
        .into_owned())
}
fn configured_format(format: &str) -> &'static str {
    if format.eq_ignore_ascii_case("jpg") || format.eq_ignore_ascii_case("jpeg") {
        "jpg"
    } else {
        "png"
    }
}
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let pid = std::process::id();
    let mut tmp = None;
    for attempt in 0..1000u32 {
        let candidate = dir.join(format!(".ctrlctrl-{pid}-{attempt}.tmp"));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut file) => {
                if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = std::fs::remove_file(&candidate);
                    return Err(e.to_string());
                }
                tmp = Some(candidate);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    let tmp = tmp.ok_or_else(|| "could not allocate temporary screenshot file".to_string())?;
    let res = unsafe {
        MoveFileExW(
            &HSTRING::from(tmp.as_os_str()),
            &HSTRING::from(path.as_os_str()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}
/// Show a native save dialog and save a GIF animation. Blocking.
pub fn save_gif_as(bytes: &[u8], cancel: &std::sync::atomic::AtomicBool) -> Result<Option<String>, String> {
    let Some(path) = std::thread::spawn(move || unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let run = || -> windows::core::Result<Option<PathBuf>> {
            let d: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
            let filters = [COMDLG_FILTERSPEC {
                pszName: w!("GIF animation"),
                pszSpec: w!("*.gif"),
            }];
            d.SetFileTypes(&filters)?;
            d.SetFileTypeIndex(1)?;
            d.SetFileName(&HSTRING::from(filename("gif")))?;
            d.SetDefaultExtension(&HSTRING::from("gif"))?;
            if let Err(e) = d.Show(None) {
                if e.code().0 as u32 == 0x800704c7 {
                    return Ok(None);
                }
                return Err(e);
            }
            let item = d.GetResult()?;
            let s = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = s.to_string();
            CoTaskMemFree(Some(s.0 as *const c_void));
            let mut path = PathBuf::from(path?);
            if path.extension().is_none() {
                path.set_extension("gif");
            }
            Ok(Some(path))
        };
        let result = run().map_err(|e| e.to_string());
        if initialized {
            CoUninitialize();
        }
        result
    })
    .join()
    .map_err(|_| "save dialog thread failed".to_string())??
    else {
        return Ok(None);
    };
    if cancel.load(Ordering::SeqCst) {
        return Ok(None);
    }
    atomic_write(&path, bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Show a native save dialog and save an RGBA image. Blocking; caller manages its window.
pub fn save_as(rgba: &[u8], width: u32, height: u32) -> Result<Option<String>, String> {
    let cfg = config::get();
    let format = configured_format(&cfg.screenshot_format);
    let Some(path) = std::thread::spawn(move || dialog(format))
        .join()
        .map_err(|_| "save dialog thread failed".to_string())??
    else {
        return Ok(None);
    };
    let fmt = match path
        .extension()
        .and_then(|x| x.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => "jpg",
        Some("png") => "png",
        _ => format,
    };
    let bytes = encode(rgba, width, height, fmt, cfg.screenshot_jpg_quality)?;
    atomic_write(&path, &bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}
fn refocus_overlay(window: &WebviewWindow, session_id: u64) {
    let win_focus = window.clone();
    crate::input::run_on_window_thread(window, move |raw_hwnd| {
        if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(session_id) {
            return;
        }
        set_overlay_cloaked(raw_hwnd, true);
        unsafe {
            let hwnd = HWND(raw_hwnd as *mut c_void);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        set_overlay_passive(raw_hwnd, false);
        set_overlay_cloaked(raw_hwnd, false);
        unsafe {
            let _ = DwmFlush();
        }
        if SESSION.lock().as_ref().map(|s| s.meta.id) != Some(session_id) {
            return;
        }
        crate::input::force_foreground(raw_hwnd);
        let _ = win_focus.set_focus();
    });
}
#[tauri::command]
pub async fn screenshot_finish(
    window: WebviewWindow,
    session_id: u64,
    rect: RectPx,
    mode: String,
) -> Result<Option<String>, String> {
    screenshot_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || finish(window, session_id, rect, &mode))
        .await
        .map_err(|e| e.to_string())?
}
fn finish(
    window: WebviewWindow,
    id: u64,
    rect: RectPx,
    mode: &str,
) -> Result<Option<String>, String> {
    let _op = OPERATION.lock();
    let (meta, frame, staged, prev_foreground) = {
        let mut guard = SESSION.lock();
        let s = guard
            .as_mut()
            .filter(|s| s.meta.id == id)
            .ok_or("stale screenshot session")?;
        (s.meta.clone(), s.rgba.clone(), s.staged.take(), s.prev_foreground)
    };
    validate_rect(rect, meta.width, meta.height)?;
    let rgba = match staged {
        Some(v) if v.len() == image_len(rect.width, rect.height)? => v,
        Some(_) => return Err("invalid composited image length".into()),
        None => crop(&frame, meta.width, meta.height, rect)?,
    };
    let mut restore_focus = true;
    let result = match mode {
        "copy" => {
            crate::clipboard::set_image(rect.width as usize, rect.height as usize, &rgba)?;
            None
        }
        "save" => {
            let path = quick_save(&rgba, rect.width, rect.height)?;
            let name = Path::new(&path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&path)
                .to_string();
            crate::capture_toast::show(
                window.app_handle(),
                "success",
                "截图已保存",
                name,
                3200,
                vec![crate::capture_toast::ToastAction {
                    id: "reveal".into(),
                    label: "打开目录".into(),
                    primary: false,
                }],
                crate::capture_toast::ToastContext { reveal_path: Some(path.clone()), ocr_ctx: None, ..Default::default() },
            );
            Some(path)
        }
        "save_as" => {
            restore_focus = false;
            hide_overlay(&window, 0)?;
            match save_as(&rgba, rect.width, rect.height) {
                Ok(Some(path)) => Some(path),
                Ok(None) => {
                    refocus_overlay(&window, id);
                    return Ok(None);
                }
                Err(e) => {
                    refocus_overlay(&window, id);
                    return Err(e);
                }
            }
        }
        "pin" | "ocr" | "translate" => {
            let x = meta
                .origin_x
                .checked_add(rect.x)
                .ok_or("invalid selection position")?;
            let y = meta
                .origin_y
                .checked_add(rect.y)
                .ok_or("invalid selection position")?;
            if mode == "ocr" && meta.intent == "ocr" && config::get().ocr_silent {
                let app = window.app_handle().clone();
                let cfg = config::get();
                let w = rect.width;
                let h = rect.height;
                let engine = if cfg.ocr_engine == "vision_api" && crate::ocr::vision_ready(&cfg)
                {
                    "vision_api".to_string()
                } else {
                    "windows".to_string()
                };
                let lang = cfg.ocr_lang.clone();
                let keep_lines = cfg.screenshot_ocr_keep_lines;
                tauri::async_runtime::spawn(async move {
                    let rgba = Arc::new(rgba);
                    let res = crate::ocr::recognize(
                        cfg,
                        Arc::clone(&rgba),
                        w,
                        h,
                        engine,
                        lang,
                        None,
                    )
                    .await;
                    let ctx = crate::capture_toast::SilentOcrContext {
                        rgba: Arc::unwrap_or_clone(rgba),
                        width: w,
                        height: h,
                        x,
                        y,
                    };
                    match res {
                        Ok(r) if !r.full_text.trim().is_empty() => {
                            let clean = format_ocr_text(&r.full_text, keep_lines);
                            if let Err(err) = crate::clipboard::set_text(&clean) {
                                crate::capture_toast::show(
                                    &app,
                                    "warn",
                                    "OCR 已识别，但复制失败",
                                    err,
                                    4800,
                                    vec![crate::capture_toast::ToastAction {
                                        id: "open_ocr".into(),
                                        label: "打开窗口".into(),
                                        primary: true,
                                    }],
                                    crate::capture_toast::ToastContext { reveal_path: None, ocr_ctx: Some(ctx), ..Default::default() },
                                );
                                return;
                            }
                            let char_count = clean.chars().count();
                            let qr_count = r.qr_codes.len();
                            let qr_url = crate::ocr::first_safe_qr_url(&r.qr_codes);
                            let title = if qr_count > 0 && r.lines.is_empty() {
                                if qr_count == 1 {
                                    "已识别二维码并复制".to_string()
                                } else {
                                    format!("已识别 {qr_count} 个二维码并复制")
                                }
                            } else if qr_count > 0 {
                                format!("OCR 已识别并复制（{char_count} 字，含 {qr_count} 个二维码）")
                            } else {
                                format!("OCR 已识别并复制（{char_count} 字）")
                            };
                            let preview: String = clean
                                .replace('\n', " ")
                                .chars()
                                .take(76)
                                .collect();
                            let mut actions = Vec::new();
                            if qr_url.is_some() {
                                actions.push(crate::capture_toast::ToastAction {
                                    id: "open_url".into(),
                                    label: "打开链接".into(),
                                    primary: true,
                                });
                            }
                            actions.push(crate::capture_toast::ToastAction {
                                id: "open_ocr".into(),
                                label: "查看校对".into(),
                                primary: qr_url.is_none(),
                            });
                            if qr_url.is_none() {
                                actions.push(crate::capture_toast::ToastAction {
                                    id: "open_translate".into(),
                                    label: "翻译".into(),
                                    primary: false,
                                });
                            }
                            crate::capture_toast::show(
                                &app,
                                "success",
                                title,
                                preview,
                                4500,
                                actions,
                                crate::capture_toast::ToastContext {
                                    reveal_path: None,
                                    ocr_ctx: Some(ctx),
                                    open_url: qr_url,
                                    ..Default::default()
                                },
                            );
                        }
                        Ok(_) => {
                            crate::capture_toast::show(
                                &app,
                                "warn",
                                "未识别到文字或二维码",
                                "可打开识别窗口切换语言或使用 AI 精识",
                                4200,
                                vec![crate::capture_toast::ToastAction {
                                    id: "open_ocr".into(),
                                    label: "打开窗口".into(),
                                    primary: true,
                                }],
                                crate::capture_toast::ToastContext { reveal_path: None, ocr_ctx: Some(ctx), ..Default::default() },
                            );
                        }
                        Err(err) => {
                            crate::capture_toast::show(
                                &app,
                                "warn",
                                "静默 OCR 失败",
                                err,
                                4800,
                                vec![crate::capture_toast::ToastAction {
                                    id: "open_ocr".into(),
                                    label: "打开窗口".into(),
                                    primary: true,
                                }],
                                crate::capture_toast::ToastContext { reveal_path: None, ocr_ctx: Some(ctx), ..Default::default() },
                            );
                        }
                    }
                });
                None
            } else {
                restore_focus = false;
                let pin_mode = match mode {
                    "ocr" => pin::PinMode::Ocr,
                    "translate" => pin::PinMode::Translate,
                    _ => pin::PinMode::Pin,
                };
                Some(pin::create_image_pin(
                    window.app_handle(),
                    rgba,
                    rect.width,
                    rect.height,
                    x,
                    y,
                    pin_mode,
                )?)
            }
        }
        _ => return Err("invalid screenshot action".into()),
    };
    *LAST_SELECTION.lock() = Some(rect);
    LATEST_HIT_SEQ.fetch_add(1, Ordering::Relaxed);
    hide_overlay(&window, if restore_focus { prev_foreground } else { 0 })?;
    *SESSION.lock() = None;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filename_templates_expand_and_stay_in_save_directory() {
        let t = windows::Win32::Foundation::SYSTEMTIME {
            wYear: 2026, wMonth: 3, wDay: 4, wHour: 5, wMinute: 6, wSecond: 7,
            ..Default::default()
        };
        assert_eq!(filename_from_template("CtrlCtrl_{timestamp}", "png", t), "CtrlCtrl_20260304_050607.png");
        assert_eq!(filename_from_template("../{date}:{time}", "jpg", t), ".._20260304_050607.jpg");
        assert_eq!(filename_from_template("CON", "png", t), "CtrlCtrl_20260304_050607.png");
        assert_eq!(filename_from_template("{year}-{month}-{day}_{hour}-{minute}-{second}", "png", t), "2026-03-04_05-06-07.png");
    }

    #[test]
    fn delay_cancellation_wakes_and_does_not_affect_next_wait() {
        let delay = Arc::new(CaptureDelay::default());
        let guard = delay.begin();
        let worker = delay.clone();
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            tx.send(worker.wait(Duration::from_secs(10))).unwrap();
        });
        assert!(delay.cancel());
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
        thread.join().unwrap();
        assert!(!delay.cancel());
        drop(guard);
        let _guard = delay.begin();
        assert!(!delay.wait(Duration::from_millis(1)));
    }

    #[test]
    fn cancellation_during_initialization_and_early_cleanup() {
        let delay = CaptureDelay::default();
        {
            let _guard = delay.begin();
            assert!(delay.cancel()); // Escape before WebView creation returns.
            assert!(delay.wait(Duration::from_secs(10)));
        }
        assert!(!delay.cancel());
        {
            let _guard = delay.begin(); // Creation fails before wait.
            assert!(delay.cancel());
        }
        assert!(!delay.cancel());
        let _guard = delay.begin();
        assert!(!delay.wait(Duration::ZERO));
    }

    #[test]
    fn next_capture_waits_for_hide_then_requires_compositor_flush() {
        let barrier = Arc::new(OverlayHideBarrier::default());
        barrier.begin();
        assert_eq!(barrier.take_flush().unwrap(), None);
        let (tx, rx) = mpsc::channel();
        let worker = barrier.clone();
        let thread = std::thread::spawn(move || {
            worker.wait(Duration::from_secs(2)).unwrap();
            tx.send(worker.take_flush()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(30)).is_err());
        barrier.complete(true);
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap(), Some(true));
        thread.join().unwrap();
        assert_eq!(barrier.take_flush().unwrap(), Some(false));
    }

    #[test]
    fn failed_hide_cannot_be_mistaken_for_a_clean_capture() {
        let barrier = OverlayHideBarrier::default();
        barrier.begin();
        barrier.complete(false);
        barrier.wait(Duration::from_secs(1)).unwrap();
        assert!(barrier.take_flush().is_err());
        let generation = barrier.failure_generation();
        barrier.begin();
        barrier.complete_recovery(false, Some(generation));
        assert!(barrier.take_flush().is_err());
        let generation = barrier.failure_generation();
        barrier.begin();
        barrier.complete_recovery(true, Some(generation));
        assert_eq!(barrier.take_flush().unwrap(), Some(true));
        barrier.require_flush(); // A failed compositor synchronization must be retried.
        assert_eq!(barrier.take_flush().unwrap(), Some(true));
    }

    #[test]
    fn recovery_does_not_clear_a_newer_failure() {
        let barrier = OverlayHideBarrier::default();
        barrier.begin();
        barrier.complete(false);
        let generation = barrier.failure_generation();
        barrier.begin();
        barrier.begin();
        barrier.complete(false);
        barrier.complete_recovery(true, Some(generation));
        assert!(barrier.take_flush().is_err());
    }

    #[test]
    fn pending_hide_wait_is_bounded_and_can_complete_later() {
        let barrier = OverlayHideBarrier::default();
        barrier.begin();
        assert!(barrier.wait(Duration::from_millis(1)).is_err());
        barrier.complete(true);
        barrier.wait(Duration::from_secs(1)).unwrap();
        assert_eq!(barrier.take_flush().unwrap(), Some(true));
    }

    #[test]
    fn long_unicode_filename_and_repeated_extension_are_safe() {
        let t = windows::Win32::Foundation::SYSTEMTIME::default();
        let name = filename_from_template(&"😀".repeat(200), "png", t);
        assert_eq!(name.encode_utf16().count(), 124);
        assert_eq!(collision_filename("example.png.png", "png", 1), "example.png_1.png");
    }

    #[test]
    fn atomic_save_accepts_long_destination_component() {
        let dir = std::env::temp_dir().join(format!("ctrlctrl-test-{}-{}", std::process::id(), NEXT_ID.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = std::fs::canonicalize(&dir).unwrap().join(format!("{}.png", "a".repeat(240)));
        atomic_write(&path, b"first").unwrap();
        atomic_write(&path, b"second").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn silent_ocr_text_respects_line_setting() {
        assert_eq!(format_ocr_text("  one\r\n two \n\nthree  ", true), "one\r\n two \n\nthree");
        assert_eq!(format_ocr_text("  one\r\n two \n\nthree  ", false), "one two three");
        assert_eq!(format_ocr_text("中文\n文字\n，\nhello\nworld", false), "中文文字，hello world");
    }

    #[test]
    fn bgra_to_rgba_swaps_channels_and_sets_opaque_alpha() {
        let bgra = [10u8, 20, 30, 0, 100, 150, 200, 42];
        assert_eq!(bgra_to_rgba_opaque(&bgra), vec![30, 20, 10, 255, 200, 150, 100, 255]);
    }
    #[test]
    fn finalize_hit_rects_sorts_innermost_first_clips_and_dedups() {
        let win = RectPx { x: 100, y: 100, width: 1000, height: 800 };
        let raw = vec![
            win,
            // Slightly protruding panel should be clipped to win
            RectPx { x: 80, y: 120, width: 420, height: 600 },
            // Nearly duplicate of the button
            RectPx { x: 201, y: 201, width: 99, height: 39 },
            // Exact button
            RectPx { x: 200, y: 200, width: 100, height: 40 },
            // Unrelated rect not containing cursor (250, 220)
            RectPx { x: 600, y: 600, width: 80, height: 80 },
            // Tiny noise rect (< 6px)
            RectPx { x: 249, y: 219, width: 4, height: 4 },
        ];
        let out = finalize_hit_rects(raw, win, 250, 220, RectPx { x: 100, y: 50, width: 1920, height: 1080 });
        assert_eq!(out.len(), 3);
        // Innermost button first (relative to origin (100, 50))
        assert_eq!(out[0].width, 99);
        assert_eq!(out[0].height, 39);
        // Clipped panel second: left clipped from 80 -> 100, so rel x = 0, width = 400
        assert_eq!(out[1], RectPx { x: 0, y: 70, width: 400, height: 600 });
        // Whole window outermost
        assert_eq!(out[2], RectPx { x: 0, y: 50, width: 1000, height: 800 });
    }
    #[test]
    fn negative_desktop_boundaries_and_large_rectangles_are_half_open() {
        let left = RectPx { x: -1920, y: -200, width: 1920, height: 1080 };
        let right = RectPx { x: 0, y: -200, width: 2560, height: 1440 };
        assert!(rect_contains_pt(left, -1, 0));
        assert!(!rect_contains_pt(left, 0, 0));
        assert!(rect_contains_pt(right, 0, 0));
        assert_eq!(rect_intersect(left, right), None);
        let wide = RectPx { x: i32::MIN, y: 0, width: u32::MAX, height: 1 };
        assert!(rect_contains_pt(wide, i32::MAX - 1, 0));
        assert!(!rect_contains_pt(wide, i32::MAX, 0));
        assert_eq!(rect_intersect(wide, right), Some(RectPx { x: 0, y: 0, width: 2560, height: 1 }));
        assert!(!rects_nearly_equal(wide, right));
    }
    #[test]
    fn presentation_timeout_only_targets_unpresented_matching_session() {
        let mut s = Session {
            meta: CaptureMeta {
                id: 42,
                origin_x: -100,
                origin_y: 0,
                width: 1,
                height: 1,
                cursor_x: 0,
                cursor_y: 0,
                monitors: vec![],
                windows: vec![],
                intent: "capture".into(),
            },
            rgba: Arc::new(vec![0; 4]),
            window_hwnds: vec![],
            prev_foreground: 0,
            staged: None,
            presented: false,
        };
        assert!(waiting_for_presentation(Some(&s), 42));
        assert!(!waiting_for_presentation(Some(&s), 41));
        assert!(!waiting_for_presentation(None, 42));
        s.presented = true;
        assert!(!waiting_for_presentation(Some(&s), 42));
    }
    #[test]
    fn crop_checks_bounds_and_preserves_rows() {
        let data: Vec<u8> = (0..48).collect();
        let r = RectPx {
            x: 1,
            y: 1,
            width: 2,
            height: 2,
        };
        assert_eq!(
            crop(&data, 4, 3, r).unwrap(),
            [&data[20..28], &data[36..44]].concat()
        );
        assert!(crop(&data, 4, 3, RectPx { x: -1, ..r }).is_err());
        assert!(crop(&data, 4, 3, RectPx { x: i32::MAX, ..r }).is_err());
        assert!(crop(&data[..47], 4, 3, r).is_err());
    }
    #[test]
    fn rect_rejects_empty_overflow_and_outside() {
        for r in [
            RectPx {
                x: 0,
                y: 0,
                width: 0,
                height: 1,
            },
            RectPx {
                x: 0,
                y: 0,
                width: u32::MAX,
                height: 1,
            },
            RectPx {
                x: 3,
                y: 2,
                width: 2,
                height: 1,
            },
        ] {
            assert!(validate_rect(r, 4, 3).is_err());
        }
        assert!(validate_rect(
            RectPx {
                x: 3,
                y: 2,
                width: 1,
                height: 1
            },
            4,
            3
        )
        .is_ok());
    }
    #[test]
    fn png_and_jpeg_encode_real_images() {
        let pixels = vec![255u8; 8 * 8 * 4];
        assert!(encode(&pixels, 8, 8, "png", 92)
            .unwrap()
            .starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(encode(&pixels, 8, 8, "jpg", 92)
            .unwrap()
            .starts_with(&[0xff, 0xd8]));
        assert!(encode(&pixels[..3], 8, 8, "jpg", 92).is_err());
    }
    #[test]
    fn atomic_write_replaces_existing_file_cleanly() {
        let dir = std::env::temp_dir().join(format!("pipe-atomic-test-{}", std::process::id()));
        let path = dir.join("shot.png");
        atomic_write(&path, b"first").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        atomic_write(&path, b"second-payload").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"second-payload");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
