//! Win32 helpers: foreground window handling, UIA selection capture, and synthetic keyboard input.
use std::{
    ffi::c_void,
    path::Path,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use windows::core::{w, Interface, BOOL, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, GlobalFree, SetLastError, HANDLE, HGLOBAL, HWND, LPARAM,
    WIN32_ERROR,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardOwner,
    GetClipboardSequenceNumber, GetOpenClipboardWindow, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomation2, IUIAutomationElement,
    IUIAutomationTextChildPattern, IUIAutomationTextPattern, UIA_TextChildPatternId,
    UIA_TextPatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, MapVirtualKeyW, SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
    KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC_EX, VIRTUAL_KEY, VK_CONTROL, VK_LCONTROL, VK_LMENU,
    VK_LSHIFT, VK_LWIN, VK_MENU, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, CreateWindowExW, DestroyWindow, EnumChildWindows, GetForegroundWindow,
    GetWindowLongW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
    SetWindowLongW, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_MESSAGE, HWND_TOPMOST,
    SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_RESTORE,
    SW_SHOW, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WINDOW_STYLE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

pub fn foreground_hwnd() -> isize {
    unsafe { GetForegroundWindow().0 as isize }
}

/// Runs `f` inline when already on the window's owning UI thread, otherwise dispatches it
/// FIFO onto Tauri's main thread without blocking (avoiding cross-thread ShowWindow / lock deadlocks).
pub fn run_on_window_thread(
    win: &tauri::WebviewWindow,
    f: impl FnOnce(isize) + Send + 'static,
) {
    let _ = try_run_on_window_thread(win, f);
}

pub fn try_run_on_window_thread(
    win: &tauri::WebviewWindow,
    f: impl FnOnce(isize) + Send + 'static,
) -> Result<(), String> {
    let raw_hwnd = win.hwnd().map_err(|e| e.to_string())?.0 as isize;
    if raw_hwnd == 0 {
        return Err("window handle unavailable".into());
    }
    let on_owner_thread = unsafe {
        GetCurrentThreadId() == GetWindowThreadProcessId(HWND(raw_hwnd as *mut c_void), None)
    };
    if on_owner_thread {
        f(raw_hwnd);
        Ok(())
    } else {
        win.app_handle().run_on_main_thread(move || f(raw_hwnd)).map_err(|e| e.to_string())
    }
}

/// Replaces `WS_EX_APPWINDOW` with `WS_EX_TOOLWINDOW` so Explorer / custom taskbars never
/// register or relayout a taskbar button for transient overlay/popup windows.
pub fn make_tool_window(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE);
        let next = (ex & !(WS_EX_APPWINDOW.0 as i32)) | (WS_EX_TOOLWINDOW.0 as i32);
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

/// Shows a topmost popup/toast window without stealing foreground focus from the active app.
/// (Workaround for Tao clearing `MARKER_DONT_FOCUS` immediately after window creation, which
/// causes `WebviewWindow::show()` to call `ShowWindow(SW_SHOW)` and activate the window.)
pub fn show_window_no_activate(win: &tauri::WebviewWindow) {
    run_on_window_thread(win, |raw_hwnd| {
        make_tool_window(raw_hwnd);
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
}

/// Hides a window that was shown via `show_window_no_activate` (where Tao's cached `VISIBLE`
/// flag may still be `false`, causing `WebviewWindow::hide()` to become a no-op).
pub fn hide_window_raw(win: &tauri::WebviewWindow) {
    run_on_window_thread(win, |raw_hwnd| unsafe {
        let _ = ShowWindow(HWND(raw_hwnd as *mut c_void), SW_HIDE);
    });
}

/// Brings `hwnd` to the foreground, working around the foreground lock.
pub fn force_foreground(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let h = HWND(hwnd as *mut c_void);
        let fg = GetForegroundWindow();
        if fg == h {
            let _ = SetFocus(Some(h));
            return;
        }
        let cur = GetCurrentThreadId();
        let fg_tid = if fg.0.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg, None)
        };
        let attach = fg_tid != 0 && fg_tid != cur;
        if attach {
            let _ = AttachThreadInput(cur, fg_tid, true);
        }
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        } else if !IsWindowVisible(h).as_bool() {
            let _ = ShowWindow(h, SW_SHOW);
        }
        let _ = BringWindowToTop(h);
        let _ = SetForegroundWindow(h);
        let _ = SetFocus(Some(h));
        if attach {
            let _ = AttachThreadInput(cur, fg_tid, false);
        }
    }
}

/// Re-activates another application's window (e.g. before pasting).
pub fn activate_window(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let h = HWND(hwnd as *mut c_void);
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        let _ = SetForegroundWindow(h);
    }
}

pub fn foreground_process_name() -> Option<String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        r.ok()?;
        let p = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&p)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
    }
}

fn key_input(vk: u16, up: bool) -> INPUT {
    // Populate hardware scan codes: frameworks such as Flutter Windows derive physical keys
    // from lParam's scan code and desync modifiers when wScan is 0.
    let mapped = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC_EX) };
    let scan = (mapped & 0xFF) as u16;
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if matches!(mapped >> 8, 0xE0 | 0xE1) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Builds a hardware-scancode keyboard event (`KEYEVENTF_SCANCODE`) so Windows translates
/// it through the same kernel path as a physical keyboard (e.g. Left Ctrl emits
/// `WM_KEYDOWN(VK_CONTROL)` with scancode `0x1D`, which Flutter Windows requires).
fn scan_key_input(vk: u16, up: bool) -> INPUT {
    let mapped = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC_EX) };
    let scan = (mapped & 0xFF) as u16;
    if scan == 0 {
        return key_input(vk, up);
    }
    let mut flags = KEYEVENTF_SCANCODE;
    if matches!(mapped >> 8, 0xE0 | 0xE1) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Sends Ctrl+<vk>, e.g. 0x56 for Ctrl+V.
/// Uses hardware scan codes (`KEYEVENTF_SCANCODE`) and brief holds so Flutter Windows,
/// Chromium/Electron, and native apps receive events identical to a physical keyboard.
pub fn send_ctrl_combo(vk: u16) {
    let ctrl_down = [scan_key_input(VK_LCONTROL.0, false)];
    let key_down = [scan_key_input(vk, false)];
    let up = [scan_key_input(vk, true), scan_key_input(VK_LCONTROL.0, true)];
    unsafe {
        SendInput(&ctrl_down, std::mem::size_of::<INPUT>() as i32);
    }
    thread::sleep(Duration::from_millis(12));
    unsafe {
        SendInput(&key_down, std::mem::size_of::<INPUT>() as i32);
    }
    thread::sleep(Duration::from_millis(18));
    unsafe {
        SendInput(&up, std::mem::size_of::<INPUT>() as i32);
    }
}

fn snippet_inputs(count: usize, text: &str) -> Vec<INPUT> {
    let mut inputs = Vec::new();
    for _ in 0..count {
        inputs.push(key_input(0x08, false)); // VK_BACK
        inputs.push(key_input(0x08, true));
    }
    // Send CR for each line break, as Windows text controls do for Enter.
    let mut units = text.encode_utf16().peekable();
    while let Some(unit) = units.next() {
        let unit = match unit {
            0x0d => {
                if units.peek() == Some(&0x0a) {
                    units.next();
                }
                0x0d
            }
            0x0a => 0x0d,
            _ => unit,
        };
        for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: unit,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
    }
    inputs
}

/// Replaces a snippet keyword without using or modifying the clipboard.
pub fn send_snippet_expansion(count: usize, text: &str) {
    let inputs = snippet_inputs(count, text);
    if inputs.is_empty() {
        return;
    }
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        eprintln!("snippet expansion: sent {sent} of {} input events", inputs.len());
    }
}

#[cfg(test)]
mod snippet_tests {
    use super::*;

    #[test]
    fn expansion_builds_backspaces_and_unicode_pairs() {
        let inputs = snippet_inputs(2, "A中\u{20000}\r\nB\nC\rD");
        let keys: Vec<_> = inputs.iter().map(|input| unsafe { input.Anonymous.ki }).collect();
        assert_eq!(keys.len(), 4 + 2 * 10);
        for pair in keys[..4].as_chunks::<2>().0 {
            assert_eq!(pair[0].wVk.0, 0x08);
            assert_eq!(pair[0].dwFlags, KEYBD_EVENT_FLAGS(0));
            assert_eq!(pair[1].wVk.0, 0x08);
            assert_eq!(pair[1].dwFlags, KEYEVENTF_KEYUP);
        }
        let expected: Vec<u16> = "A中\u{20000}\rB\rC\rD".encode_utf16().collect();
        for (pair, unit) in keys[4..].as_chunks::<2>().0.iter().zip(expected) {
            assert_eq!(pair[0].wVk.0, 0);
            assert_eq!(pair[0].wScan, unit);
            assert_eq!(pair[0].dwFlags, KEYEVENTF_UNICODE);
            assert_eq!(pair[1].wScan, unit);
            assert_eq!(pair[1].dwFlags, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        }
    }

    #[test]
    fn empty_expansion_can_still_delete_keyword() {
        assert!(snippet_inputs(0, "").is_empty());
        assert_eq!(snippet_inputs(3, "").len(), 6);
    }

    #[test]
    fn ctrl_combo_keys_include_distinct_hardware_scan_codes() {
        let ctrl = unsafe { scan_key_input(VK_LCONTROL.0, false).Anonymous.ki };
        let key_v = unsafe { scan_key_input(0x56, false).Anonymous.ki };
        let key_c = unsafe { scan_key_input(0x43, false).Anonymous.ki };
        assert_eq!(ctrl.wVk.0, 0);
        assert_eq!(key_v.wVk.0, 0);
        assert!(ctrl.dwFlags.contains(KEYEVENTF_SCANCODE));
        assert!(key_v.dwFlags.contains(KEYEVENTF_SCANCODE));
        assert_ne!(ctrl.wScan, 0);
        assert_ne!(key_v.wScan, 0);
        assert_ne!(key_c.wScan, 0);
        assert_ne!(ctrl.wScan, key_v.wScan);
        assert_ne!(ctrl.wScan, key_c.wScan);
    }
}

pub fn wait_modifiers_released(timeout: Duration) -> bool {
    let start = Instant::now();
    let mods = [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN];
    while start.elapsed() < timeout {
        let down = mods
            .iter()
            .any(|k| (unsafe { GetAsyncKeyState(k.0 as i32) } as u16) & 0x8000 != 0);
        if !down {
            return true;
        }
        thread::sleep(Duration::from_millis(10));
    }
    false
}

/// Releases any non-Ctrl modifier keys that remain logically down after waiting so
/// synthetic Ctrl+C / Ctrl+V is not interpreted as Ctrl+Alt+Shift+...
pub fn release_stuck_non_ctrl_modifiers() {
    let mods = [VK_LMENU, VK_RMENU, VK_LSHIFT, VK_RSHIFT, VK_LWIN, VK_RWIN];
    let mut ups = Vec::new();
    for k in mods {
        if (unsafe { GetAsyncKeyState(k.0 as i32) } as u16) & 0x8000 != 0 {
            ups.push(key_input(k.0, true));
        }
    }
    if !ups.is_empty() {
        unsafe {
            SendInput(&ups, std::mem::size_of::<INPUT>() as i32);
        }
        thread::sleep(Duration::from_millis(15));
    }
}

/// Sends Ctrl+C with hardware scan codes and a brief key-hold interval so slower or
/// scan-code-sensitive UI frameworks (Flutter, Electron, Java, RDP) reliably observe it.
fn send_ctrl_copy() {
    let ctrl_down = [scan_key_input(VK_LCONTROL.0, false)];
    let key_down = [scan_key_input(0x43, false)];
    let up = [scan_key_input(0x43, true), scan_key_input(VK_LCONTROL.0, true)];
    unsafe {
        SendInput(&ctrl_down, std::mem::size_of::<INPUT>() as i32);
    }
    thread::sleep(Duration::from_millis(8));
    unsafe {
        SendInput(&key_down, std::mem::size_of::<INPUT>() as i32);
    }
    thread::sleep(Duration::from_millis(12));
    unsafe {
        SendInput(&up, std::mem::size_of::<INPUT>() as i32);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectionCopyError {
    /// Another selection-copy hotkey invocation is already running.
    Busy,
    /// Selection comes from a password field or carries clipboard privacy restrictions.
    ProtectedSelection,
    /// Existing clipboard holds privacy-restricted data that must not be read or overwritten.
    ProtectedClipboard,
    /// Foreground window is elevated and UIPI likely dropped synthetic Ctrl+C.
    ElevatedWindow,
    /// Clipboard is locked by another application (with optional process name).
    ClipboardBusy(Option<String>),
    /// No non-empty text selection was captured.
    NoSelection,
}

impl SelectionCopyError {
    pub fn message(&self) -> String {
        match self {
            Self::Busy => String::new(),
            Self::ProtectedSelection => "选中内容受隐私保护，已跳过翻译。".into(),
            Self::ProtectedClipboard => "当前剪贴板含受保护内容，为避免覆盖已跳过划词复制。".into(),
            Self::ElevatedWindow => "目标窗口以管理员权限运行，无法自动复制选中文本。".into(),
            Self::ClipboardBusy(Some(holder)) => {
                format!("剪贴板正被 {holder} 占用，请稍后重试。")
            }
            Self::ClipboardBusy(None) => "剪贴板正被其他程序占用，请稍后重试。".into(),
            Self::NoSelection => "未获取到选中文本，请先选中文字后重试。".into(),
        }
    }
}

static SELECTION_COPY_LOCK: Mutex<()> = Mutex::new(());

const MAX_SNAPSHOT_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_UIA_SELECTION_CHARS: i32 = 100_000;

// An open clipboard serializes the sequence check with other writers.
struct ClipboardGuard;
impl ClipboardGuard {
    fn open_for(owner: Option<HWND>, timeout: Duration) -> Option<Self> {
        let start = Instant::now();
        let mut attempt = 0u32;
        loop {
            if unsafe { OpenClipboard(owner) }.is_ok() {
                return Some(Self);
            }
            let elapsed = start.elapsed();
            if elapsed >= timeout {
                return None;
            }
            // Start with tight 4ms polling to win brief contention races before other listeners.
            let step = match attempt {
                0..=5 => Duration::from_millis(4),
                6..=15 => Duration::from_millis(10),
                _ => Duration::from_millis(20),
            };
            thread::sleep(step.min(timeout.saturating_sub(elapsed)));
            attempt = attempt.saturating_add(1);
        }
    }

    fn open(owner: Option<HWND>) -> Option<Self> {
        Self::open_for(owner, Duration::from_millis(600))
    }
}
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

/// Temporary message-only HWND owned by our process so `OpenClipboard` + `EmptyClipboard`
/// can atomically read and restore the clipboard in one lock without leaking a window.
struct MessageWindowGuard(Option<HWND>);
impl MessageWindowGuard {
    fn create() -> Self {
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!(""),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
            .ok()
        };
        Self(hwnd)
    }

    fn hwnd(&self) -> Option<HWND> {
        self.0
    }
}
impl Drop for MessageWindowGuard {
    fn drop(&mut self) {
        if let Some(hwnd) = self.0.take() {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
        }
    }
}

struct ComGuard(bool);
impl ComGuard {
    fn init_multithreaded() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr.is_ok())
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ClipboardSnapshot {
    /// Restorable HGLOBAL formats (empty means clipboard was originally empty).
    Restore(Vec<(u32, Vec<u8>)>),
    /// Clipboard had no privacy restrictions, only non-copyable proprietary formats.
    SkipRestore,
}

// Only these standard formats have documented HGLOBAL storage. Other standard formats
// (CF_BITMAP, CF_METAFILEPICT, CF_ENHMETAFILE, etc.) contain GDI handles.
fn copyable_format(format: u32, registered: &[u32]) -> bool {
    matches!(format, 1 | 7 | 8 | 13 | 15 | 16 | 17) || (format != 0 && registered.contains(&format))
}

fn can_restore(expected: u32, current: u32) -> bool {
    expected != 0 && expected == current
}

/// Filters clipboard formats to the subset that can be safely copied as HGLOBAL bytes,
/// ignoring auxiliary/OLE metadata formats (e.g. chromium/*, DataObject, Ole Private Data)
/// instead of aborting selection translation.
fn selectable_snapshot_formats(
    formats: &[u32],
    registered: &[u32],
    synthesized_dib_available: bool,
) -> Option<Vec<u32>> {
    if formats.is_empty() {
        return Some(Vec::new());
    }
    let has_unicode = formats.contains(&13);
    let has_dibv5 = formats.contains(&17);
    let mut out: Vec<u32> = formats
        .iter()
        .copied()
        .filter(|&f| copyable_format(f, registered))
        // Windows synthesizes CF_TEXT/CF_OEMTEXT from CF_UNICODETEXT and CF_DIB from CF_DIBV5,
        // so skip redundant legacy formats to avoid triggering extra delayed-render requests.
        .filter(|&f| !(has_unicode && matches!(f, 1 | 7)))
        .filter(|&f| !(has_dibv5 && f == 8))
        .collect();
    // If only CF_BITMAP (2) was present, Windows synthesizes CF_DIB (8) on demand.
    if formats.contains(&2)
        && !out.contains(&8)
        && !out.contains(&17)
        && synthesized_dib_available
    {
        out.push(8);
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

unsafe fn clipboard_has_privacy_restriction() -> bool {
    crate::clipboard::open_clipboard_has_privacy_restriction(
        crate::clipboard::PrivacyFormats::register(),
    )
}

unsafe fn clipboard_bytes(format: u32) -> Option<Vec<u8>> {
    let handle = GetClipboardData(format).ok()?;
    let memory = HGLOBAL(handle.0);
    let size = GlobalSize(memory);
    if size == 0 || size > MAX_SNAPSHOT_TOTAL_BYTES {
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

fn decode_utf16_clipboard(bytes: &[u8]) -> Option<String> {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .take_while(|&c| c != 0)
        .collect();
    String::from_utf16(&units)
        .ok()
        .filter(|t| !t.trim().is_empty())
}

// Captures restorable formats from the open clipboard while refusing to read or
// overwrite privacy-restricted content.
unsafe fn snapshot_clipboard() -> Result<ClipboardSnapshot, SelectionCopyError> {
    if clipboard_has_privacy_restriction() {
        return Err(SelectionCopyError::ProtectedClipboard);
    }
    let mut formats = Vec::new();
    let mut format = 0;
    loop {
        SetLastError(WIN32_ERROR(0));
        format = EnumClipboardFormats(format);
        if format == 0 {
            if GetLastError().0 != 0 {
                return Ok(ClipboardSnapshot::SkipRestore);
            }
            break;
        }
        formats.push(format);
    }
    if formats.is_empty() {
        return Ok(ClipboardSnapshot::Restore(Vec::new()));
    }
    let registered: Vec<u32> = [
        RegisterClipboardFormatW(w!("HTML Format")),
        RegisterClipboardFormatW(w!("Rich Text Format")),
        RegisterClipboardFormatW(w!("PNG")),
        RegisterClipboardFormatW(w!("UniformResourceLocator")),
        RegisterClipboardFormatW(w!("UniformResourceLocatorW")),
        RegisterClipboardFormatW(w!("Preferred DropEffect")),
        RegisterClipboardFormatW(w!("Shell IDList Array")),
        RegisterClipboardFormatW(w!("FileName")),
        RegisterClipboardFormatW(w!("FileNameW")),
    ]
    .into_iter()
    .filter(|&f| f != 0)
    .collect();
    let synthesized_dib = IsClipboardFormatAvailable(8).is_ok();
    let Some(to_save) = selectable_snapshot_formats(&formats, &registered, synthesized_dib) else {
        return Ok(ClipboardSnapshot::SkipRestore);
    };
    let mut saved = Vec::with_capacity(to_save.len());
    let mut total_bytes = 0usize;
    for f in to_save {
        if let Some(bytes) = clipboard_bytes(f) {
            if total_bytes.saturating_add(bytes.len()) <= MAX_SNAPSHOT_TOTAL_BYTES {
                total_bytes += bytes.len();
                saved.push((f, bytes));
            }
        }
    }
    if saved.is_empty() {
        Ok(ClipboardSnapshot::SkipRestore)
    } else {
        Ok(ClipboardSnapshot::Restore(saved))
    }
}

unsafe fn allocate_snapshot_blocks(entries: &[(u32, Vec<u8>)]) -> Option<Vec<(u32, HGLOBAL)>> {
    let mut blocks = Vec::with_capacity(entries.len());
    for (format, bytes) in entries {
        let Ok(memory) = GlobalAlloc(GMEM_MOVEABLE, bytes.len()) else {
            for (_, mem) in blocks {
                let _ = GlobalFree(Some(mem));
            }
            return None;
        };
        let ptr = GlobalLock(memory) as *mut u8;
        if ptr.is_null() {
            let _ = GlobalFree(Some(memory));
            for (_, mem) in blocks {
                let _ = GlobalFree(Some(mem));
            }
            return None;
        }
        if !bytes.is_empty() {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        }
        let _ = GlobalUnlock(memory);
        blocks.push((*format, memory));
    }
    Some(blocks)
}

/// Restores `snapshot` while the caller ALREADY holds `OpenClipboard(Some(msg_hwnd))`.
/// Allocates all HGLOBAL blocks before calling `EmptyClipboard` so OOM leaves the clipboard intact.
unsafe fn restore_snapshot_while_open(snapshot: &ClipboardSnapshot) -> bool {
    let ClipboardSnapshot::Restore(entries) = snapshot else {
        return false;
    };
    let Some(mut blocks) = allocate_snapshot_blocks(entries) else {
        return false;
    };
    let mut restored = false;
    if EmptyClipboard().is_ok() {
        for (format, memory) in &mut blocks {
            if SetClipboardData(*format, Some(HANDLE(memory.0))).is_ok() {
                *memory = HGLOBAL(std::ptr::null_mut());
            }
        }
        restored = true;
    }
    for (_, memory) in blocks {
        if !memory.0.is_null() {
            let _ = GlobalFree(Some(memory));
        }
    }
    restored
}

fn restore_snapshot(
    snapshot: &ClipboardSnapshot,
    expected: u32,
    suppress: &crate::clipboard::SelectionSuppressGuard,
) {
    let ClipboardSnapshot::Restore(entries) = snapshot else {
        return;
    };
    unsafe {
        // Allocate everything before emptying the clipboard, so allocation failure leaves it intact.
        let Some(mut blocks) = allocate_snapshot_blocks(entries) else {
            return;
        };
        // Always use a temporary message window owned by our own process for EmptyClipboard.
        let msg_window = MessageWindowGuard::create();
        let mut restored = false;
        if let Some(guard) = ClipboardGuard::open(msg_window.hwnd()) {
            if can_restore(expected, GetClipboardSequenceNumber()) && EmptyClipboard().is_ok() {
                for (format, memory) in &mut blocks {
                    if SetClipboardData(*format, Some(HANDLE(memory.0))).is_ok() {
                        *memory = HGLOBAL(std::ptr::null_mut());
                    }
                }
                restored = true;
            }
            drop(guard);
        }
        if restored {
            // Capture sequence after CloseClipboard() so synthesized formats are included.
            suppress.ignore_sequence(GetClipboardSequenceNumber());
        }
        drop(msg_window);
        if restored {
            suppress.ignore_sequence(GetClipboardSequenceNumber());
        }
        for (_, memory) in blocks {
            if !memory.0.is_null() {
                let _ = GlobalFree(Some(memory));
            }
        }
    }
}

fn process_name_by_pid(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        r.ok()?;
        let p = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&p)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
    }
}

fn window_child_contains_pid(parent: HWND, target_pid: u32) -> bool {
    struct State {
        target: u32,
        found: bool,
    }
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut State);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == state.target {
            state.found = true;
            BOOL(0)
        } else {
            BOOL(1)
        }
    }
    let mut state = State {
        target: target_pid,
        found: false,
    };
    unsafe {
        let _ = EnumChildWindows(Some(parent), Some(enum_cb), LPARAM(&mut state as *mut State as isize));
    }
    state.found
}

fn processes_share_parent_or_lineage(a: u32, b: u32) -> bool {
    if a == 0 || b == 0 {
        return false;
    }
    if a == b {
        return true;
    }
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return false;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut parent_a = 0u32;
        let mut parent_b = 0u32;
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                if entry.th32ProcessID == a {
                    parent_a = entry.th32ParentProcessID;
                } else if entry.th32ProcessID == b {
                    parent_b = entry.th32ParentProcessID;
                }
                if (parent_a != 0 && parent_b != 0) || Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
        parent_a == b || parent_b == a
    }
}

fn source_matches(
    source_pid: u32,
    actual_pid: u32,
    actual_excluded: bool,
    child_match: impl FnOnce() -> bool,
    same_image: impl FnOnce() -> bool,
    lineage_match: impl FnOnce() -> bool,
) -> bool {
    if source_pid == 0 {
        return false;
    }
    // Many apps (Rust/arboard, Qt, Go, Python, Win32 tools) write via OpenClipboard(NULL).
    if actual_pid == 0 {
        return true;
    }
    if actual_pid == source_pid {
        return true;
    }
    if actual_excluded {
        return false;
    }
    child_match() || same_image() || lineage_match()
}

fn is_allowed_copy_source(owner: HWND, source_pid: u32, actual_pid: u32) -> bool {
    let actual_name = if actual_pid != 0 && actual_pid != source_pid {
        process_name_by_pid(actual_pid)
    } else {
        None
    };
    let actual_excluded = crate::clipboard::is_source_excluded(actual_name.as_deref());
    source_matches(
        source_pid,
        actual_pid,
        actual_excluded,
        || window_child_contains_pid(owner, actual_pid),
        || match (process_name_by_pid(source_pid), actual_name.as_deref()) {
            (Some(src), Some(act)) => src.eq_ignore_ascii_case(act),
            _ => false,
        },
        || processes_share_parent_or_lineage(source_pid, actual_pid),
    )
}

fn clipboard_owner_pid() -> u32 {
    let mut pid = 0u32;
    unsafe {
        if let Ok(copied_owner) = GetClipboardOwner() {
            if !copied_owner.0.is_null() {
                GetWindowThreadProcessId(copied_owner, Some(&mut pid));
            }
        }
    }
    pid
}

fn is_current_process_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        let mut elev = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok.then_some(elev.TokenIsElevated != 0)
    }
}

fn is_target_elevated_mismatch(target_pid: u32) -> bool {
    if target_pid == 0 || is_current_process_elevated().unwrap_or(false) {
        return false;
    }
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, target_pid) {
            Ok(h) => {
                let mut token = HANDLE::default();
                let res = OpenProcessToken(h, TOKEN_QUERY, &mut token);
                let _ = CloseHandle(h);
                let Ok(()) = res else {
                    // Opening token of an elevated process from a medium-IL process fails with ACCESS_DENIED.
                    return true;
                };
                let mut elev = TOKEN_ELEVATION::default();
                let mut len = 0u32;
                let elevated = GetTokenInformation(
                    token,
                    TokenElevation,
                    Some(&mut elev as *mut _ as *mut c_void),
                    std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                    &mut len,
                )
                .is_ok()
                    && elev.TokenIsElevated != 0;
                let _ = CloseHandle(token);
                elevated
            }
            Err(_) => true,
        }
    }
}

fn clipboard_lock_holder() -> Option<String> {
    unsafe {
        let hwnd = GetOpenClipboardWindow().ok()?;
        if hwnd.0.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        process_name_by_pid(pid)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UiaSelection {
    /// UIA read non-empty selected text directly.
    Text(String),
    /// Focused text control cleanly reported an empty selection (collapsed caret).
    EmptyCaret,
    /// UIA could not inspect the selection.
    Unavailable,
}

unsafe fn read_uia_text_pattern(element: &IUIAutomationElement) -> Option<UiaSelection> {
    let pattern = element
        .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
        .ok()?;
    let ranges = pattern.GetSelection().ok()?;
    let count = ranges.Length().ok()?;
    if count <= 0 {
        return Some(UiaSelection::EmptyCaret);
    }
    let mut out = String::new();
    let mut any_error = false;
    for i in 0..count.min(32) {
        let Ok(range) = ranges.GetElement(i) else {
            any_error = true;
            continue;
        };
        let Ok(bstr) = range.GetText(MAX_UIA_SELECTION_CHARS) else {
            any_error = true;
            continue;
        };
        let piece = bstr.to_string();
        if !piece.is_empty() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&piece);
        }
    }
    if !out.trim().is_empty() {
        Some(UiaSelection::Text(out))
    } else if !any_error {
        Some(UiaSelection::EmptyCaret)
    } else {
        None
    }
}

/// Attempts to read the focused control's text selection directly via Windows UI Automation
/// without touching the clipboard or sending synthetic keystrokes.
fn try_read_selection_uia(owner: HWND, source_pid: u32) -> Result<UiaSelection, SelectionCopyError> {
    let _com = ComGuard::init_multithreaded();
    unsafe {
        let Ok(automation): Result<IUIAutomation, _> =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        else {
            return Ok(UiaSelection::Unavailable);
        };
        if let Ok(uia2) = automation.cast::<IUIAutomation2>() {
            let _ = uia2.SetConnectionTimeout(150);
            let _ = uia2.SetTransactionTimeout(200);
        }
        let Ok(focused) = automation.GetFocusedElement() else {
            return Ok(UiaSelection::Unavailable);
        };
        let Ok(focus_pid) = focused.CurrentProcessId() else {
            return Ok(UiaSelection::Unavailable);
        };
        let focus_pid = focus_pid.max(0) as u32;
        if focus_pid == 0 || !is_allowed_copy_source(owner, source_pid, focus_pid) {
            return Ok(UiaSelection::Unavailable);
        }
        if focused.CurrentIsPassword().is_ok_and(|b| b.as_bool()) {
            return Err(SelectionCopyError::ProtectedSelection);
        }
        if let Some(selection) = read_uia_text_pattern(&focused) {
            return Ok(selection);
        }

        // Some rich controls (browsers, WebView2, Word, WPF) focus a child node while exposing
        // `TextPattern` on its text container or an enclosing ancestor.
        if let Ok(child_pattern) =
            focused.GetCurrentPatternAs::<IUIAutomationTextChildPattern>(UIA_TextChildPatternId)
        {
            if let Ok(container) = child_pattern.TextContainer() {
                let container_pid = container.CurrentProcessId().unwrap_or(0).max(0) as u32;
                if container_pid != 0 && is_allowed_copy_source(owner, source_pid, container_pid) {
                    if container.CurrentIsPassword().is_ok_and(|b| b.as_bool()) {
                        return Err(SelectionCopyError::ProtectedSelection);
                    }
                    if let Some(UiaSelection::Text(text)) = read_uia_text_pattern(&container) {
                        return Ok(UiaSelection::Text(text));
                    }
                }
            }
        }

        if let Ok(walker) = automation.ControlViewWalker() {
            let mut current = focused;
            for _ in 0..6 {
                let Ok(parent) = walker.GetParentElement(&current) else {
                    break;
                };
                let parent_pid = parent.CurrentProcessId().unwrap_or(0).max(0) as u32;
                if parent_pid == 0 || !is_allowed_copy_source(owner, source_pid, parent_pid) {
                    break;
                }
                if parent.CurrentIsPassword().is_ok_and(|b| b.as_bool()) {
                    return Err(SelectionCopyError::ProtectedSelection);
                }
                match read_uia_text_pattern(&parent) {
                    Some(UiaSelection::Text(text)) => return Ok(UiaSelection::Text(text)),
                    // Don't treat an ancestor's empty caret as authoritative EmptyCaret for a
                    // custom child widget; fall back to Ctrl+C cleanly.
                    Some(UiaSelection::EmptyCaret) => return Ok(UiaSelection::Unavailable),
                    _ => {}
                }
                current = parent;
            }
        }

        Ok(UiaSelection::Unavailable)
    }
}

fn resolve_fallback_error(
    uia_empty_caret: bool,
    err: SelectionCopyError,
) -> SelectionCopyError {
    if uia_empty_caret
        && matches!(
            err,
            SelectionCopyError::ClipboardBusy(_) | SelectionCopyError::ProtectedClipboard
        )
    {
        SelectionCopyError::NoSelection
    } else {
        err
    }
}

struct PreCopyState {
    snapshot: ClipboardSnapshot,
    before: u32,
    /// Set when `OpenClipboard` failed before Ctrl+C and we safely proceeded with `SkipRestore`.
    pre_copy_busy_holder: Option<Option<String>>,
}

/// Returns true only when an unreadable/locked clipboard is confirmed free of all Windows
/// privacy formats and excluded apps, so proceeding without snapshotting cannot clobber a secret.
fn can_skip_pre_copy_snapshot(holder: &Option<String>) -> bool {
    let formats = crate::clipboard::PrivacyFormats::register();
    let markers_absent = unsafe { crate::clipboard::unlocked_privacy_markers_absent(formats) };
    let owner_name = process_name_by_pid(clipboard_owner_pid());
    let owner_excluded = crate::clipboard::is_source_excluded(owner_name.as_deref());
    let holder_excluded = crate::clipboard::is_source_excluded(holder.as_deref());
    crate::clipboard::unlocked_privacy_clear(
        formats.is_some(),
        !markers_absent,
        owner_excluded,
        holder_excluded,
    )
}

fn fallback_skip_restore_when_busy() -> Result<PreCopyState, SelectionCopyError> {
    let holder = clipboard_lock_holder();
    let seq = unsafe { GetClipboardSequenceNumber() };
    if seq != 0 && can_skip_pre_copy_snapshot(&holder) {
        eprintln!(
            "copy_selection: OpenClipboard busy before Ctrl+C (holder={holder:?}); proceeding without snapshot"
        );
        Ok(PreCopyState {
            snapshot: ClipboardSnapshot::SkipRestore,
            before: seq,
            pre_copy_busy_holder: Some(holder),
        })
    } else {
        eprintln!("copy_selection: OpenClipboard failed before Ctrl+C (holder={holder:?})");
        Err(SelectionCopyError::ClipboardBusy(holder))
    }
}

fn capture_pre_copy_snapshot(
    owner: HWND,
    suppress: &crate::clipboard::SelectionSuppressGuard,
) -> Result<PreCopyState, SelectionCopyError> {
    for _ in 0..2 {
        if unsafe { GetForegroundWindow() } != owner {
            return Err(SelectionCopyError::NoSelection);
        }
        let Some(guard) = ClipboardGuard::open_for(None, Duration::from_millis(650)) else {
            return fallback_skip_restore_when_busy();
        };
        let initial = unsafe { GetClipboardSequenceNumber() };
        let snapshot = unsafe { snapshot_clipboard() }?;
        // Reading delayed-rendered formats (e.g. Excel/Word/Chrome WM_RENDERFORMAT) can bump the
        // sequence number while we hold OpenClipboard; capture the settled sequence before closing.
        let before = unsafe { GetClipboardSequenceNumber() };
        if before != initial {
            suppress.ignore_sequence(before);
        }
        drop(guard);

        let after_close = unsafe { GetClipboardSequenceNumber() };
        if after_close != initial {
            suppress.ignore_sequence(after_close);
        }
        if unsafe { GetForegroundWindow() } != owner {
            return Err(SelectionCopyError::NoSelection);
        }
        if before != 0 && after_close == before {
            return Ok(PreCopyState {
                snapshot,
                before,
                pre_copy_busy_holder: None,
            });
        }
        // Delayed rendering materialized on CloseClipboard or a concurrent update settled.
        // Wait briefly and retry so the second snapshot reads already-materialized data cleanly.
        let settled = wait_sequence_settled(after_close, Duration::from_millis(90));
        suppress.ignore_sequence(settled);
    }

    // Full snapshot kept triggering format synthesis or sequence churn; fall back to a
    // lightweight privacy-only check (no content reads, zero delayed rendering) with SkipRestore
    // so selection translation still works cleanly.
    if unsafe { GetForegroundWindow() } != owner {
        return Err(SelectionCopyError::NoSelection);
    }
    let Some(guard) = ClipboardGuard::open_for(None, Duration::from_millis(450)) else {
        return fallback_skip_restore_when_busy();
    };
    if unsafe { clipboard_has_privacy_restriction() } {
        return Err(SelectionCopyError::ProtectedClipboard);
    }
    let seq = unsafe { GetClipboardSequenceNumber() };
    drop(guard);
    if unsafe { GetForegroundWindow() } != owner {
        return Err(SelectionCopyError::NoSelection);
    }
    let settled = wait_sequence_settled(unsafe { GetClipboardSequenceNumber() }, Duration::from_millis(80));
    suppress.ignore_sequence(settled);
    let before = if settled != 0 { settled } else { seq };
    if before == 0 {
        return Err(SelectionCopyError::ClipboardBusy(clipboard_lock_holder()));
    }
    Ok(PreCopyState {
        snapshot: ClipboardSnapshot::SkipRestore,
        before,
        pre_copy_busy_holder: None,
    })
}

/// Waits briefly until `GetClipboardSequenceNumber()` stops incrementing across
/// multi-format writes (EmptyClipboard -> SetClipboardData x N).
fn wait_sequence_settled(mut seq: u32, max_wait: Duration) -> u32 {
    let start = Instant::now();
    let mut stable_since = Instant::now();
    while start.elapsed() < max_wait {
        thread::sleep(Duration::from_millis(12));
        let now = unsafe { GetClipboardSequenceNumber() };
        if now != seq {
            seq = now;
            stable_since = Instant::now();
        } else if stable_since.elapsed() >= Duration::from_millis(24) {
            break;
        }
    }
    seq
}

fn post_copy_deadline_reached(
    elapsed_since_copy: Duration,
    elapsed_since_change: Option<Duration>,
    saw_busy: bool,
    change_timeout: Duration,
    busy_read_timeout: Duration,
) -> bool {
    match elapsed_since_change {
        None => elapsed_since_copy >= change_timeout,
        Some(since_change) => {
            if saw_busy {
                since_change >= busy_read_timeout
            } else {
                elapsed_since_copy >= change_timeout
                    && since_change >= Duration::from_millis(250)
            }
        }
    }
}

/// Captures the current selection of the foreground application:
/// 1. Tries Windows UI Automation directly (zero clipboard impact, rejects password fields).
/// 2. Falls back to synthetic Ctrl+C with privacy checks, watcher coordination, and clipboard restore.
pub fn copy_selection() -> Result<String, SelectionCopyError> {
    let Ok(_in_flight) = SELECTION_COPY_LOCK.try_lock() else {
        return Err(SelectionCopyError::Busy);
    };
    let owner = unsafe { GetForegroundWindow() };
    if owner.0.is_null() {
        return Err(SelectionCopyError::NoSelection);
    }
    let mut source_pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(owner, Some(&mut source_pid));
    }
    if source_pid == 0 {
        return Err(SelectionCopyError::NoSelection);
    }

    // Fast path: read selection directly via UI Automation without touching the clipboard.
    let uia_empty_caret = match try_read_selection_uia(owner, source_pid)? {
        UiaSelection::Text(text) => return Ok(text),
        UiaSelection::EmptyCaret => true,
        UiaSelection::Unavailable => false,
    };

    // Fallback path: synthetic Ctrl+C with clipboard snapshot/restore.
    if !wait_modifiers_released(Duration::from_millis(1200)) {
        release_stuck_non_ctrl_modifiers();
    }
    if unsafe { GetForegroundWindow() } != owner {
        return Err(SelectionCopyError::NoSelection);
    }

    let suppress = crate::clipboard::begin_selection_suppress();
    let PreCopyState {
        snapshot,
        before,
        pre_copy_busy_holder,
    } = match capture_pre_copy_snapshot(owner, &suppress) {
        Ok(state) => state,
        Err(err) => return Err(resolve_fallback_error(uia_empty_caret, err)),
    };

    let msg_window = MessageWindowGuard::create();
    send_ctrl_copy();

    let start = Instant::now();
    let change_timeout = Duration::from_millis(700);
    let busy_read_timeout = Duration::from_millis(1200);
    let mut last_seen = before;
    let mut change_seen_at: Option<Instant> = None;
    let mut saw_busy = false;
    let mut busy_holder: Option<String> = None;

    loop {
        if unsafe { GetForegroundWindow() } != owner {
            drop(msg_window);
            if last_seen != before {
                restore_snapshot(&snapshot, last_seen, &suppress);
            }
            return Err(SelectionCopyError::NoSelection);
        }
        if post_copy_deadline_reached(
            start.elapsed(),
            change_seen_at.map(|t| t.elapsed()),
            saw_busy,
            change_timeout,
            busy_read_timeout,
        ) {
            break;
        }

        thread::sleep(Duration::from_millis(8));
        let current = unsafe { GetClipboardSequenceNumber() };
        if current == 0 || current == last_seen {
            continue;
        }
        let seen_at = *change_seen_at.get_or_insert_with(Instant::now);

        // Open immediately (without sleeping first) so we win the lock as soon as the target app
        // closes the clipboard, before external clipboard listeners grab it.
        let open_budget = busy_read_timeout
            .saturating_sub(seen_at.elapsed())
            .min(Duration::from_millis(450));
        let Some(guard) = ClipboardGuard::open_for(msg_window.hwnd(), open_budget) else {
            saw_busy = true;
            busy_holder = clipboard_lock_holder().or(busy_holder);
            continue;
        };
        saw_busy = false;

        let locked_seq = unsafe { GetClipboardSequenceNumber() };
        if locked_seq == 0 || locked_seq == before {
            drop(guard);
            continue;
        }
        last_seen = locked_seq;
        if unsafe { GetForegroundWindow() } != owner {
            drop(guard);
            return Err(SelectionCopyError::NoSelection);
        }
        let actual_pid = clipboard_owner_pid();
        if !is_allowed_copy_source(owner, source_pid, actual_pid) {
            drop(guard);
            return Err(SelectionCopyError::NoSelection);
        }
        let protected = unsafe { clipboard_has_privacy_restriction() };
        if protected {
            suppress.ignore_sequence(locked_seq);
            if msg_window.hwnd().is_some() {
                let restored = unsafe { restore_snapshot_while_open(&snapshot) };
                drop(guard);
                if restored {
                    suppress.ignore_sequence(unsafe { GetClipboardSequenceNumber() });
                }
                drop(msg_window);
                if restored {
                    suppress.ignore_sequence(unsafe { GetClipboardSequenceNumber() });
                }
            } else {
                drop(guard);
                drop(msg_window);
                restore_snapshot(&snapshot, locked_seq, &suppress);
            }
            return Err(SelectionCopyError::ProtectedSelection);
        }
        let parsed = unsafe { clipboard_bytes(CF_UNICODETEXT.0 as u32) }
            .and_then(|bytes| decode_utf16_clipboard(&bytes));
        suppress.ignore_sequence(locked_seq);
        if let Some(text) = parsed {
            let post_read_seq = unsafe { GetClipboardSequenceNumber() };
            if post_read_seq != locked_seq {
                suppress.ignore_sequence(post_read_seq);
            }
            if msg_window.hwnd().is_some() {
                let restored = unsafe { restore_snapshot_while_open(&snapshot) };
                drop(guard);
                if restored {
                    suppress.ignore_sequence(unsafe { GetClipboardSequenceNumber() });
                }
                drop(msg_window);
                if restored {
                    suppress.ignore_sequence(unsafe { GetClipboardSequenceNumber() });
                }
            } else {
                drop(guard);
                drop(msg_window);
                restore_snapshot(&snapshot, post_read_seq, &suppress);
            }
            return Ok(text);
        }
        drop(guard);
        // Two-phase writers may EmptyClipboard + CloseClipboard before writing text.
    }

    drop(msg_window);
    if last_seen != before {
        restore_snapshot(&snapshot, last_seen, &suppress);
    }
    if saw_busy {
        let holder = clipboard_lock_holder().or(busy_holder);
        eprintln!("copy_selection: OpenClipboard failed after Ctrl+C (holder={holder:?})");
        Err(resolve_fallback_error(
            uia_empty_caret,
            SelectionCopyError::ClipboardBusy(holder),
        ))
    } else if last_seen == before {
        if let Some(pre_holder) = pre_copy_busy_holder {
            let holder = clipboard_lock_holder().or(pre_holder);
            eprintln!("copy_selection: clipboard remained busy through Ctrl+C (holder={holder:?})");
            Err(resolve_fallback_error(
                uia_empty_caret,
                SelectionCopyError::ClipboardBusy(holder),
            ))
        } else if is_target_elevated_mismatch(source_pid) {
            Err(SelectionCopyError::ElevatedWindow)
        } else {
            Err(SelectionCopyError::NoSelection)
        }
    } else {
        Err(SelectionCopyError::NoSelection)
    }
}

#[cfg(test)]
mod clipboard_restore_tests {
    use super::*;

    #[test]
    fn only_known_global_memory_formats_are_copyable() {
        let registered = [49152, 49153, 49154];
        for format in [1, 7, 8, 13, 15, 16, 17, 49152, 49153, 49154] {
            assert!(copyable_format(format, &registered));
        }
        for format in [0, 2, 3, 14, 49155] {
            assert!(!copyable_format(format, &registered));
        }
    }

    #[test]
    fn snapshot_keeps_copyable_formats_and_ignores_auxiliary_metadata() {
        let registered = [49152, 49153, 49154];
        // Empty clipboard produces an empty restorable snapshot.
        assert_eq!(selectable_snapshot_formats(&[], &registered, false), Some(vec![]));
        // Common Chrome/VS Code clipboard: CF_UNICODETEXT + HTML Format + unknown chromium/OLE metadata.
        assert_eq!(
            selectable_snapshot_formats(&[13, 49152, 49155, 49156], &registered, false),
            Some(vec![13, 49152])
        );
        // Pure CF_BITMAP falls back to Windows-synthesized CF_DIB when available.
        assert_eq!(selectable_snapshot_formats(&[2], &registered, true), Some(vec![8]));
        assert_eq!(selectable_snapshot_formats(&[2], &registered, false), None);
        // Pure proprietary formats with no standard representations return None (SkipRestore).
        assert_eq!(selectable_snapshot_formats(&[49155, 49156], &registered, false), None);
        // CF_BITMAP alongside CF_DIB does not duplicate CF_DIB.
        assert_eq!(
            selectable_snapshot_formats(&[2, 8, 15, 49152], &registered, true),
            Some(vec![8, 15, 49152])
        );
    }

    #[test]
    fn privacy_restriction_respects_dword_values() {
        use crate::clipboard::privacy_restricted;
        // No markers -> allowed
        assert!(!privacy_restricted(true, false, false, None, None));
        // Explicit allow (DWORD = 1) -> allowed
        assert!(!privacy_restricted(true, false, false, Some(Some(1)), Some(Some(1))));
        // Explicit deny (DWORD = 0) -> restricted
        assert!(privacy_restricted(true, false, false, Some(Some(0)), None));
        assert!(privacy_restricted(true, false, false, None, Some(Some(0))));
        // Exclude or legacy Clipboard Viewer Ignore marker presence -> always restricted
        assert!(privacy_restricted(true, true, false, Some(Some(1)), Some(Some(1))));
        assert!(privacy_restricted(true, false, true, Some(Some(1)), Some(Some(1))));
        // Unreadable marker data or format registration failure -> fail-closed
        assert!(privacy_restricted(true, false, false, Some(None), None));
        assert!(privacy_restricted(true, false, false, None, Some(None)));
        assert!(privacy_restricted(false, false, false, None, None));
    }

    #[test]
    fn restore_requires_unchanged_sequence() {
        assert!(can_restore(42, 42));
        assert!(!can_restore(42, 43));
        assert!(!can_restore(0, 0));
        assert!(!can_restore(0, 1));
    }

    #[test]
    fn source_matching_supports_uwp_multiprocess_and_null_owner() {
        // Direct PID match
        assert!(source_matches(100, 100, false, || false, || false, || false));
        // OpenClipboard(NULL) owner (actual_pid == 0)
        assert!(source_matches(100, 0, false, || false, || false, || false));
        // UWP ApplicationFrameHost child window match
        assert!(source_matches(100, 200, false, || true, || false, || false));
        // Multi-process browser / Electron same image name
        assert!(source_matches(100, 200, false, || false, || true, || false));
        // Parent/child process lineage
        assert!(source_matches(100, 200, false, || false, || false, || true));
        // Unrelated background process rejected
        assert!(!source_matches(100, 200, false, || false, || false, || false));
        // Excluded background app rejected even if somehow related
        assert!(!source_matches(100, 200, true, || true, || true, || true));
        // Missing foreground PID rejected
        assert!(!source_matches(0, 0, false, || true, || true, || true));
    }

    #[test]
    fn utf16_clipboard_decoding_handles_null_terminator_and_whitespace() {
        assert_eq!(decode_utf16_clipboard(&[65, 0, 0, 0]).as_deref(), Some("A"));
        assert_eq!(decode_utf16_clipboard(&[32, 0, 0, 0]), None);
        assert_eq!(decode_utf16_clipboard(&[0, 0]), None);
    }

    #[test]
    fn snapshot_skips_redundant_synthesized_formats() {
        let registered = [49152];
        // CF_UNICODETEXT (13) supersedes CF_TEXT (1) and CF_OEMTEXT (7).
        assert_eq!(
            selectable_snapshot_formats(&[1, 7, 13, 16, 49152], &registered, false),
            Some(vec![13, 16, 49152])
        );
        // CF_DIBV5 (17) supersedes CF_DIB (8).
        assert_eq!(
            selectable_snapshot_formats(&[2, 8, 17], &registered, true),
            Some(vec![17])
        );
    }

    #[test]
    fn empty_uia_caret_treats_clipboard_blockers_as_no_selection() {
        assert_eq!(
            resolve_fallback_error(true, SelectionCopyError::ClipboardBusy(Some("Excel".into()))),
            SelectionCopyError::NoSelection
        );
        assert_eq!(
            resolve_fallback_error(true, SelectionCopyError::ProtectedClipboard),
            SelectionCopyError::NoSelection
        );
        assert_eq!(
            resolve_fallback_error(false, SelectionCopyError::ClipboardBusy(Some("Excel".into()))),
            SelectionCopyError::ClipboardBusy(Some("Excel".into()))
        );
        assert_eq!(
            SelectionCopyError::ClipboardBusy(Some("Excel".into())).message(),
            "剪贴板正被 Excel 占用，请稍后重试。"
        );
    }

    #[test]
    fn post_copy_deadline_extends_budget_after_clipboard_changes() {
        let change = Duration::from_millis(700);
        let busy = Duration::from_millis(1200);

        // Before any clipboard change: stop at change_timeout.
        assert!(!post_copy_deadline_reached(Duration::from_millis(699), None, false, change, busy));
        assert!(post_copy_deadline_reached(Duration::from_millis(700), None, false, change, busy));

        // After change when OpenClipboard is contended: keep waiting up to busy_read_timeout
        // even past change_timeout.
        assert!(!post_copy_deadline_reached(
            Duration::from_millis(900),
            Some(Duration::from_millis(600)),
            true,
            change,
            busy,
        ));
        assert!(post_copy_deadline_reached(
            Duration::from_millis(1400),
            Some(Duration::from_millis(1200)),
            true,
            change,
            busy,
        ));

        // Two-phase writer that changed near change_timeout still gets 250ms grace for phase 2.
        assert!(!post_copy_deadline_reached(
            Duration::from_millis(750),
            Some(Duration::from_millis(100)),
            false,
            change,
            busy,
        ));
        assert!(post_copy_deadline_reached(
            Duration::from_millis(950),
            Some(Duration::from_millis(250)),
            false,
            change,
            busy,
        ));
    }
}
