//! Win32 helpers: foreground window handling and synthetic keyboard input.
use std::{
    ffi::c_void,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
    KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN,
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
    let Ok(raw) = win.hwnd() else {
        return;
    };
    let raw_hwnd = raw.0 as isize;
    if raw_hwnd == 0 {
        return;
    }
    let on_owner_thread = unsafe {
        GetCurrentThreadId() == GetWindowThreadProcessId(HWND(raw_hwnd as *mut c_void), None)
    };
    if on_owner_thread {
        f(raw_hwnd);
    } else {
        let _ = win.app_handle().run_on_main_thread(move || f(raw_hwnd));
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

/// Sends `count` Backspace keystrokes (used by global snippet keyword expansion).
pub fn send_backspaces(count: usize) {
    if count == 0 {
        return;
    }
    let mut inputs = Vec::with_capacity(count * 2);
    for _ in 0..count {
        inputs.push(key_input(0x08, false)); // VK_BACK
        inputs.push(key_input(0x08, true));
    }
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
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

/// Copies the current selection of the foreground app (via Ctrl+C) and returns it as text.
pub fn copy_selection() -> Option<String> {
    wait_modifiers_released(Duration::from_millis(800));
    let before = unsafe { GetClipboardSequenceNumber() };
    send_ctrl_combo(0x43);
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(450) {
        thread::sleep(Duration::from_millis(15));
        if unsafe { GetClipboardSequenceNumber() } != before {
            thread::sleep(Duration::from_millis(30));
            return arboard::Clipboard::new()
                .ok()?
                .get_text()
                .ok()
                .filter(|t| !t.trim().is_empty());
        }
    }
    None
}
