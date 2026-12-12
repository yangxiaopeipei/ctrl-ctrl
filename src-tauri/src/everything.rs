//! Minimal client for the Everything (voidtools) IPC interface.
//! Works whenever Everything is running; no SDK DLL required.
use serde::Serialize;
use std::{
    cell::RefCell,
    ffi::c_void,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::Command,
    sync::Once,
    time::{Duration, Instant},
};

#[derive(Serialize, Clone, Debug)]
pub struct EverythingStatus {
    pub running: bool,
    pub installed: bool,
    pub exe_path: Option<String>,
}
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, FindWindowW, PeekMessageW,
    RegisterClassW, SendMessageTimeoutW, HWND_MESSAGE, MSG, PM_REMOVE, SMTO_ABORTIFHUNG,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA, WNDCLASSW,
};

const COPYDATA_QUERYW: usize = 2;
const REPLY_ID: u32 = 0x574C_4E43;
const FOLDER_FLAG: u32 = 1;

thread_local! {
    static REPLY: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

static REGISTER: Once = Once::new();

const MAX_REPLY_BYTES: usize = 32 * 1024 * 1024;
const MAX_PARSED_ITEMS: usize = 10_000;

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_COPYDATA {
        let cds = &*(lp.0 as *const COPYDATASTRUCT);
        if cds.dwData == REPLY_ID as usize {
            let len = cds.cbData as usize;
            if !cds.lpData.is_null() && len > 0 && len <= MAX_REPLY_BYTES {
                let data = std::slice::from_raw_parts(cds.lpData as *const u8, len);
                REPLY.with(|r| *r.borrow_mut() = Some(data.to_vec()));
            }
            return LRESULT(1);
        }
    }
    DefWindowProcW(hwnd, msg, wp, lp)
}

fn everything_window() -> Option<HWND> {
    // Support both Everything 1.4 and Everything 1.5a alpha instance window classes.
    const CLASSES: &[windows::core::PCWSTR] = &[
        w!("EVERYTHING_TASKBAR_NOTIFICATION"),
        w!("EVERYTHING_TASKBAR_NOTIFICATION_(1.5a)"),
    ];
    for &cls in CLASSES {
        if let Some(h) = unsafe { FindWindowW(cls, None).ok() }.filter(|h| !h.0.is_null()) {
            return Some(h);
        }
    }
    None
}

pub fn is_running() -> bool {
    everything_window().is_some()
}

pub fn find_exe() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\Everything\Everything.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Everything\Everything.exe"),
        PathBuf::from(r"C:\Program Files\Everything 1.5a\Everything64.exe"),
    ];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(format!(r"{local}\Everything\Everything.exe")));
        candidates.push(PathBuf::from(format!(r"{local}\Programs\Everything\Everything.exe")));
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(PathBuf::from(format!(r"{pf}\Everything\Everything.exe")));
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub fn status() -> EverythingStatus {
    let running = everything_window().is_some();
    let exe = find_exe();
    EverythingStatus {
        running,
        installed: running || exe.is_some(),
        exe_path: exe.map(|p| p.to_string_lossy().into_owned()),
    }
}

pub fn launch() -> Result<bool, String> {
    if everything_window().is_some() {
        return Ok(true);
    }
    let exe = find_exe().ok_or("未在本机检测到 Everything，请先安装")?;
    Command::new(&exe)
        .arg("-startup")
        .creation_flags(0x0800_0000)
        .spawn()
        .map_err(|e| format!("启动 Everything 失败: {e}"))?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(2500) {
        if everything_window().is_some() {
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    Ok(everything_window().is_some())
}

/// Returns `(full_path, is_dir)` pairs, or None if Everything isn't available.
pub fn query(search: &str, max: u32) -> Option<Vec<(String, bool)>> {
    let ev = everything_window()?;
    unsafe {
        let hinst = GetModuleHandleW(None).ok()?;
        REGISTER.call_once(|| {
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                hInstance: hinst.into(),
                lpszClassName: w!("PipeEverythingReply"),
                ..Default::default()
            };
            RegisterClassW(&wc);
        });
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("PipeEverythingReply"),
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(hinst.into()),
            None,
        )
        .ok()?;

        // EVERYTHING_IPC_QUERYW
        let mut buf: Vec<u8> = Vec::new();
        buf.extend((hwnd.0 as usize as u32).to_le_bytes()); // reply_hwnd
        buf.extend(REPLY_ID.to_le_bytes()); // reply_copydata_message
        buf.extend(0u32.to_le_bytes()); // search_flags
        buf.extend(0u32.to_le_bytes()); // offset
        buf.extend(max.to_le_bytes()); // max_results
        for c in search.encode_utf16().chain(std::iter::once(0)) {
            buf.extend(c.to_le_bytes());
        }
        let cds = COPYDATASTRUCT {
            dwData: COPYDATA_QUERYW,
            cbData: buf.len() as u32,
            lpData: buf.as_mut_ptr() as *mut c_void,
        };
        REPLY.with(|r| *r.borrow_mut() = None);
        let mut result = 0usize;
        let ok = SendMessageTimeoutW(
            ev,
            WM_COPYDATA,
            WPARAM(hwnd.0 as usize),
            LPARAM(&cds as *const _ as isize),
            SMTO_ABORTIFHUNG,
            1500,
            Some(&mut result),
        );
        if ok.0 == 0 || result == 0 {
            let _ = DestroyWindow(hwnd);
            return None;
        }

        let start = Instant::now();
        let mut msg = MSG::default();
        let data = loop {
            if let Some(d) = REPLY.with(|r| r.borrow_mut().take()) {
                break Some(d);
            }
            while PeekMessageW(&mut msg, Some(hwnd), 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&msg);
            }
            if start.elapsed() > Duration::from_millis(1500) {
                break None;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let _ = DestroyWindow(hwnd);
        parse(&data?)
    }
}

fn parse(d: &[u8]) -> Option<Vec<(String, bool)>> {
    let rd = |o: usize| -> Option<u32> {
        d.get(o..o + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let wstr = |o: usize| -> String {
        let mut v = vec![];
        let mut i = o;
        while let Some(b) = d.get(i..i + 2) {
            let c = u16::from_le_bytes([b[0], b[1]]);
            if c == 0 {
                break;
            }
            v.push(c);
            i += 2;
        }
        String::from_utf16_lossy(&v)
    };
    // EVERYTHING_IPC_LISTW: totfolders, totfiles, totitems, numfolders, numfiles, numitems, offset
    let max_possible = d.len().saturating_sub(28) / 12;
    let num = (rd(20)? as usize).min(max_possible).min(MAX_PARSED_ITEMS);
    let mut out = Vec::with_capacity(num);
    for i in 0..num {
        let base = 28 + i * 12;
        let flags = rd(base)?;
        let name = wstr(rd(base + 4)? as usize);
        let path = wstr(rd(base + 8)? as usize);
        let full = if path.is_empty() {
            name
        } else {
            format!("{path}\\{name}")
        };
        out.push((full, flags & FOLDER_FLAG != 0));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rejects_oversized_item_count_without_oom() {
        let mut buf = vec![0u8; 28];
        // Fake numitems = u32::MAX at offset 20
        buf[20..24].copy_from_slice(&u32::MAX.to_le_bytes());
        let res = parse(&buf).unwrap();
        assert!(res.is_empty());
    }
}
