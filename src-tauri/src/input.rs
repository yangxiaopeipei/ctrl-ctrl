//! Win32 helpers: foreground window handling and synthetic keyboard input.
use std::{
    ffi::c_void,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use windows::core::{w, PWSTR};
use windows::Win32::Foundation::{CloseHandle, GetLastError, GlobalFree, SetLastError, HANDLE, HGLOBAL, HWND, WIN32_ERROR};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardOwner,
    GetClipboardSequenceNumber, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW,
    SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
    KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN,
    VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetWindowLongW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, SetForegroundWindow, SetWindowLongW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
    HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE,
    SW_RESTORE, SW_SHOW, SW_SHOWNOACTIVATE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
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
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Sends Ctrl+<vk>, e.g. 0x56 for Ctrl+V.
pub fn send_ctrl_combo(vk: u16) {
    let inputs = [
        key_input(VK_CONTROL.0, false),
        key_input(vk, false),
        key_input(vk, true),
        key_input(VK_CONTROL.0, true),
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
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
}

pub fn wait_modifiers_released(timeout: Duration) {
    let start = Instant::now();
    let mods = [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN];
    while start.elapsed() < timeout {
        let down = mods
            .iter()
            .any(|k| (unsafe { GetAsyncKeyState(k.0 as i32) } as u16) & 0x8000 != 0);
        if !down {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

// An open clipboard serializes the sequence check with other writers.
struct ClipboardGuard;
impl ClipboardGuard {
    fn open(owner: HWND) -> Option<Self> {
        for _ in 0..5 {
            if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
                return Some(Self);
            }
            thread::sleep(Duration::from_millis(10));
        }
        None
    }
}
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe { let _ = CloseClipboard(); }
    }
}

// Only these formats have documented HGLOBAL storage. Unknown formats may contain
// handles or process-specific data and cannot safely be reconstructed this way.
fn copyable_format(format: u32, registered: &[u32]) -> bool {
    matches!(format, 1 | 7 | 8 | 13 | 15 | 16 | 17) || registered.contains(&format)
}

fn same_source(expected_pid: u32, actual_pid: u32) -> bool {
    expected_pid != 0 && expected_pid == actual_pid
}

fn snapshot_formats(formats: &[u32], markers: &[u32], registered: &[u32]) -> Option<Vec<u32>> {
    if markers.contains(&0) || registered.contains(&0) || formats.iter().any(|f| markers.contains(f)) {
        return None;
    }
    let mut formats = formats.to_vec();
    // Windows synthesizes CF_BITMAP from DIB data; restore the DIB instead.
    if formats.contains(&2) && (formats.contains(&8) || formats.contains(&17)) {
        formats.retain(|&f| f != 2);
    }
    formats.iter().all(|&f| copyable_format(f, registered)).then_some(formats)
}

fn can_restore(expected: u32, current: u32) -> bool {
    expected != 0 && expected == current
}

fn privacy_marker_present(markers: &[u32], formats: &[u32]) -> bool {
    markers.contains(&0) || formats.iter().any(|f| markers.contains(f))
}

unsafe fn clipboard_has_privacy_marker() -> bool {
    let markers = [
        RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")),
        RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")),
        RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")),
    ];
    let present: Vec<u32> = markers.iter().copied()
        .filter(|&f| f != 0 && IsClipboardFormatAvailable(f).is_ok()).collect();
    privacy_marker_present(&markers, &present)
}

unsafe fn clipboard_bytes(format: u32) -> Option<Vec<u8>> {
    let handle = GetClipboardData(format).ok()?;
    let memory = HGLOBAL(handle.0);
    let size = GlobalSize(memory);
    if size == 0 || size > 64 * 1024 * 1024 { return None; }
    let ptr = GlobalLock(memory) as *const u8;
    if ptr.is_null() { return None; }
    let bytes = std::slice::from_raw_parts(ptr, size).to_vec();
    let _ = GlobalUnlock(memory);
    Some(bytes)
}

// None means the snapshot cannot be safely restored. Check privacy markers before
// reading any data, including markers whose value allows history/cloud sync.
unsafe fn snapshot_clipboard() -> Option<Vec<(u32, Vec<u8>)>> {
    let markers = [
        RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")),
        RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")),
        RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")),
    ];
    if markers.contains(&0) || markers.iter().any(|&f| IsClipboardFormatAvailable(f).is_ok()) {
        return None;
    }
    let registered = [
        RegisterClipboardFormatW(w!("HTML Format")),
        RegisterClipboardFormatW(w!("Rich Text Format")),
        RegisterClipboardFormatW(w!("PNG")),
    ];
    if registered.contains(&0) { return None; }
    let mut formats = Vec::new();
    let mut format = 0;
    loop {
        SetLastError(WIN32_ERROR(0));
        format = EnumClipboardFormats(format);
        if format == 0 {
            if GetLastError().0 != 0 { return None; }
            break;
        }
        formats.push(format);
    }
    snapshot_formats(&formats, &markers, &registered)?
        .into_iter().map(|f| Some((f, clipboard_bytes(f)?))).collect()
}

fn restore_clipboard(snapshot: &[(u32, Vec<u8>)], expected: u32, owner: HWND) {
    // Allocate everything before emptying the clipboard, so allocation failure leaves it intact.
    let mut blocks = Vec::new();
    unsafe {
        for (format, bytes) in snapshot {
            let Ok(memory) = GlobalAlloc(GMEM_MOVEABLE, bytes.len()) else { break; };
            let ptr = GlobalLock(memory) as *mut u8;
            if ptr.is_null() {
                let _ = GlobalFree(Some(memory));
                break;
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            let _ = GlobalUnlock(memory);
            blocks.push((*format, memory));
        }
        if blocks.len() == snapshot.len() {
            if let Some(_guard) = ClipboardGuard::open(owner) {
                if can_restore(expected, GetClipboardSequenceNumber()) && EmptyClipboard().is_ok() {
                    for (format, memory) in &mut blocks {
                        if SetClipboardData(*format, Some(HANDLE(memory.0))).is_ok() {
                            *memory = HGLOBAL(std::ptr::null_mut());
                        }
                    }
                }
            }
        }
        for (_, memory) in blocks {
            if !memory.0.is_null() { let _ = GlobalFree(Some(memory)); }
        }
    }
}

// An empty snapshot is valid: it represents an empty clipboard that can be restored.
fn begin_selection_copy<T>(snapshot: Option<T>, unchanged: bool, send_copy: impl FnOnce()) -> Option<T> {
    let previous = snapshot?;
    if !unchanged { return None; }
    send_copy();
    Some(previous)
}

fn finish_selection_copy(
    protected: bool,
    read: impl FnOnce() -> Option<Vec<u8>>,
    release_and_check: impl FnOnce() -> bool,
    restore: impl FnOnce(),
) -> Option<String> {
    let bytes = if protected { None } else { read() };
    if !release_and_check() { return None; }
    restore();
    let bytes = bytes?;
    let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().copied()
        .map(u16::from_le_bytes)
        .take_while(|&c| c != 0)
        .collect();
    String::from_utf16(&units).ok().filter(|t| !t.trim().is_empty())
}

/// Copies the current selection of the foreground app (via Ctrl+C) and returns it as text.
pub fn copy_selection() -> Option<String> {
    wait_modifiers_released(Duration::from_millis(800));
    let owner = unsafe { GetForegroundWindow() };
    if owner.0.is_null() { return None; }
    let mut source_pid = 0;
    unsafe { GetWindowThreadProcessId(owner, Some(&mut source_pid)); }
    if source_pid == 0 { return None; }
    let guard = ClipboardGuard::open(owner)?;
    let initial = unsafe { GetClipboardSequenceNumber() };
    let previous = unsafe { snapshot_clipboard() };
    let before = unsafe { GetClipboardSequenceNumber() };
    drop(guard);
    let unchanged = can_restore(initial, before)
        && unsafe { GetClipboardSequenceNumber() } == before
        && unsafe { GetForegroundWindow() } == owner;
    let previous = begin_selection_copy(previous, unchanged, || send_ctrl_combo(0x43))?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(450) {
        thread::sleep(Duration::from_millis(15));
        let copied = unsafe { GetClipboardSequenceNumber() };
        if copied == before { continue; }
        thread::sleep(Duration::from_millis(30));
        let guard = ClipboardGuard::open(owner)?;
        let mut actual_pid = 0;
        unsafe {
            if let Ok(copied_owner) = GetClipboardOwner() {
                GetWindowThreadProcessId(copied_owner, Some(&mut actual_pid));
            }
        }
        if !can_restore(copied, unsafe { GetClipboardSequenceNumber() })
            || !same_source(source_pid, actual_pid)
        {
            return None;
        }
        // Don't read protected content. Still restore the previous snapshot if
        // the selection remains the last write from the expected application.
        return finish_selection_copy(
            unsafe { clipboard_has_privacy_marker() },
            || unsafe { clipboard_bytes(CF_UNICODETEXT.0 as u32) },
            || {
                let unchanged = can_restore(copied, unsafe { GetClipboardSequenceNumber() });
                drop(guard);
                unchanged
            },
            || restore_clipboard(&previous, copied, owner),
        );
    }
    None
}

#[cfg(test)]
mod clipboard_restore_tests {
    use super::*;

    #[test]
    fn protected_selection_restores_without_reading_or_clobbering_a_new_copy() {
        for unchanged in [true, false] {
            let mut restored = false;
            let text = finish_selection_copy(true, || panic!("read protected selection"),
                || unchanged, || restored = true);
            assert_eq!(text, None);
            assert_eq!(restored, unchanged);
        }
        let mut restored = false;
        let text = finish_selection_copy(false, || Some(vec![65, 0, 0, 0]), || true, || restored = true);
        assert_eq!(text.as_deref(), Some("A"));
        assert!(restored);
    }

    #[test]
    fn only_known_global_memory_formats_are_copyable() {
        let registered = [49152, 49153, 49154];
        for format in [1, 7, 8, 13, 15, 16, 17, 49152, 49153, 49154] {
            assert!(copyable_format(format, &registered));
        }
        for format in [2, 3, 14, 49155] {
            assert!(!copyable_format(format, &registered));
        }
    }

    #[test]
    fn snapshot_rejects_privacy_markers_and_unknown_formats() {
        let markers = [50000, 50001, 50002];
        let registered = [49152, 49153, 49154];
        for marker in markers {
            assert_eq!(snapshot_formats(&[13, marker], &markers, &registered), None);
        }
        assert_eq!(snapshot_formats(&[13, 49155], &markers, &registered), None);
        assert_eq!(snapshot_formats(&[2], &markers, &registered), None);
        assert_eq!(snapshot_formats(&[2, 8, 15, 49152], &markers, &registered), Some(vec![8, 15, 49152]));
        assert_eq!(snapshot_formats(&[13], &[0], &registered), None);
    }

    #[test]
    fn unsafe_snapshots_never_trigger_copy() {
        let markers = [50000, 50001, 50002];
        let registered = [49152, 49153, 49154];
        let snapshots = [
            snapshot_formats(&[49155], &markers, &registered),
            snapshot_formats(&[13, 50000], &markers, &registered),
            snapshot_formats(&[13], &markers, &registered).and(None),
        ];
        for snapshot in snapshots {
            let mut sent = false;
            let result = begin_selection_copy(snapshot, true, || sent = true);
            assert!(result.is_none());
            assert!(!sent);
        }
    }

    #[test]
    fn empty_clipboard_is_a_restorable_snapshot() {
        let snapshot = snapshot_formats(&[], &[50000, 50001, 50002], &[49152, 49153, 49154]);
        let mut sent = false;
        assert_eq!(begin_selection_copy(snapshot.clone(), false, || sent = true), None);
        assert!(!sent);
        let result = begin_selection_copy(snapshot, true, || sent = true);
        assert_eq!(result, Some(vec![]));
        assert!(sent);
    }

    #[test]
    fn restore_requires_unchanged_sequence() {
        assert!(can_restore(42, 42));
        assert!(!can_restore(42, 43));
        assert!(!can_restore(0, 0));
        assert!(!can_restore(0, 1));
    }

    #[test]
    fn selection_privacy_markers_prevent_reading() {
        let markers = [50000, 50001, 50002];
        assert!(!privacy_marker_present(&markers, &[13]));
        for marker in markers {
            assert!(privacy_marker_present(&markers, &[13, marker]));
        }
        assert!(privacy_marker_present(&[0, 50001, 50002], &[13]));
    }

    #[test]
    fn selection_requires_known_matching_process() {
        assert!(same_source(123, 123));
        assert!(!same_source(0, 0));
        assert!(!same_source(123, 0));
        assert!(!same_source(123, 124));
    }
}
