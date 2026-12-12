//! System operations: open window switcher, running processes, and Windows system commands.
use crate::{icons, input, matcher, tray, window};
use serde::Serialize;
use std::{
    ffi::c_void,
    os::windows::process::CommandExt,
    path::Path,
    process::Command,
    thread,
    time::Duration,
};
use tauri::AppHandle;
use windows::core::{w, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, TRUE, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    EnumFontFamiliesExW, GetDC, ReleaseDC, DEFAULT_CHARSET, FIXED_PITCH, LOGFONTW, TEXTMETRICW,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Power::SetSuspendState;
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Registry::{
    RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_VOLUME_DOWN, VK_VOLUME_MUTE, VK_VOLUME_UP,
};
use windows::Win32::UI::Shell::{
    SHEmptyRecycleBinW, SHFileOperationW, ShellExecuteW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION,
    FOF_NOERRORUI, FOF_SILENT, FO_DELETE, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI, SHERB_NOSOUND,
    SHFILEOPSTRUCTW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    IsWindowVisible, PostMessageW, SendMessageTimeoutW, GWL_EXSTYLE, HWND_BROADCAST,
    SC_MONITORPOWER, SMTO_ABORTIFHUNG, SW_SHOWNORMAL, WM_CLOSE, WM_SETTINGCHANGE, WM_SYSCOMMAND,
    WS_EX_TOOLWINDOW,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Serialize, Clone)]
pub struct OpenWindow {
    pub hwnd: isize,
    pub title: String,
    pub process: String,
    pub exe: Option<String>,
    pub icon: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct ProcItem {
    pub pid: u32,
    pub name: String,
    pub mem_mb: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct FontInfo {
    pub name: String,
    pub mono: bool,
}

/// Enumerates installed Windows font families via Win32 GDI `EnumFontFamiliesExW`.
pub fn list_system_fonts() -> Vec<FontInfo> {
    use std::collections::BTreeMap;

    unsafe extern "system" fn enum_cb(
        lpelfe: *const LOGFONTW,
        _lpntme: *const TEXTMETRICW,
        _font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if lpelfe.is_null() || lparam.0 == 0 {
            return 1;
        }
        let lf = &*lpelfe;
        let end = lf
            .lfFaceName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(lf.lfFaceName.len());
        if end == 0 {
            return 1;
        }
        let name = String::from_utf16_lossy(&lf.lfFaceName[..end]);
        let name = name.trim();
        // Skip vertical CJK (@-prefixed) and empty font names
        if name.is_empty() || name.starts_with('@') {
            return 1;
        }
        let is_mono = (lf.lfPitchAndFamily & 0x03) == FIXED_PITCH.0;
        let map = &mut *(lparam.0 as *mut BTreeMap<String, bool>);
        let entry = map.entry(name.to_string()).or_insert(false);
        if is_mono {
            *entry = true;
        }
        1
    }

    let mut map: BTreeMap<String, bool> = BTreeMap::new();
    unsafe {
        let hdc = GetDC(None);
        if !hdc.is_invalid() {
            let lf = LOGFONTW {
                lfCharSet: DEFAULT_CHARSET,
                ..Default::default()
            };
            EnumFontFamiliesExW(
                hdc,
                &lf,
                Some(enum_cb),
                LPARAM(&mut map as *mut BTreeMap<String, bool> as isize),
                0,
            );
            ReleaseDC(None, hdc);
        }
    }

    let mut list: Vec<FontInfo> = map
        .into_iter()
        .map(|(name, mono)| FontInfo { name, mono })
        .collect();
    list.sort_by_cached_key(|font| font.name.to_lowercase());
    list
}

fn process_exe(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        r.ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

pub fn list_windows(query: &str, own_hwnd: isize) -> Vec<OpenWindow> {
    struct Ctx {
        own: isize,
        out: Vec<(isize, String, u32)>,
    }
    unsafe extern "system" fn enum_cb(hwnd: HWND, lp: LPARAM) -> BOOL {
        let ctx = &mut *(lp.0 as *mut Ctx);
        if hwnd.0 as isize == ctx.own || !IsWindowVisible(hwnd).as_bool() {
            return TRUE;
        }
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex & WS_EX_TOOLWINDOW.0) != 0 {
            return TRUE;
        }
        // Skip cloaked UWP/virtual-desktop hidden windows
        let mut cloaked: u32 = 0;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return TRUE;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return TRUE;
        }
        let mut buf = vec![0u16; len as usize + 1];
        let n = GetWindowTextW(hwnd, &mut buf);
        if n <= 0 {
            return TRUE;
        }
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        if title == "Program Manager" || title == "Windows Input Experience" {
            return TRUE;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != 0 {
            ctx.out.push((hwnd.0 as isize, title, pid));
        }
        TRUE
    }

    let mut ctx = Ctx {
        own: own_hwnd,
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut Ctx as isize));
    }

    let q = query.trim().to_lowercase();
    let mut hits: Vec<(i32, OpenWindow)> = ctx
        .out
        .into_iter()
        .filter_map(|(hwnd, title, pid)| {
            let exe = process_exe(pid);
            let proc_name = exe
                .as_deref()
                .and_then(|p| Path::new(p).file_stem())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let s = if q.is_empty() {
                0
            } else {
                let k1 = matcher::keys(&title);
                let k2 = matcher::keys(&proc_name);
                matcher::score(&q, &k1)
                    .into_iter()
                    .chain(matcher::score(&q, &k2))
                    .max()?
            };
            Some((
                s,
                OpenWindow {
                    hwnd,
                    title,
                    process: proc_name,
                    exe,
                    icon: None,
                },
            ))
        })
        .collect();
    if !q.is_empty() {
        hits.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    }
    hits.into_iter()
        .take(24)
        .map(|(_, mut w)| {
            w.icon = w.exe.as_deref().and_then(|p| icons::file_icon(p, false));
            w
        })
        .collect()
}

pub fn focus_window(app: &AppHandle, hwnd: isize) {
    window::hide(app);
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(40));
        input::force_foreground(hwnd);
    });
}

/// Requests a window to close. Success means the message was queued, not that the window closed.
pub fn close_window(hwnd: isize) -> Result<(), String> {
    if hwnd == 0 || hwnd == HWND_BROADCAST.0 as isize {
        return Err("无效的窗口句柄".into());
    }
    unsafe { PostMessageW(Some(HWND(hwnd as *mut c_void)), WM_CLOSE, WPARAM(0), LPARAM(0)) }
        .map_err(|e| format!("发送关闭窗口请求失败: {e}"))
}

pub fn run_as_admin(app: &AppHandle, target: &str) -> Result<(), String> {
    let norm = target.replace('/', "\\");
    if !Path::new(&norm).exists() {
        return Err("找不到目标可执行文件".into());
    }
    window::hide(app);
    let h_file = HSTRING::from(&norm);
    let res = unsafe { ShellExecuteW(None, w!("runas"), &h_file, None, None, SW_SHOWNORMAL) };
    if (res.0 as isize) <= 32 {
        return Err(format!("以管理员身份启动失败 (code {})", res.0 as isize));
    }
    Ok(())
}

pub fn open_with_dialog(app: &AppHandle, path: &str) -> Result<(), String> {
    let norm = path.replace('/', "\\");
    if !Path::new(&norm).exists() {
        return Err("文件不存在".into());
    }
    window::hide(app);
    Command::new("rundll32.exe")
        .args(["shell32.dll,OpenAs_RunDLL", &norm])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("调起打开方式失败: {e}"))
}

pub fn move_to_trash(path: &str) -> Result<(), String> {
    let norm = path.replace('/', "\\");
    let p = Path::new(&norm);
    if !p.exists() {
        return Err("文件或目录不存在".into());
    }
    // SHFileOperationW expects a double-null-terminated UTF-16 path list.
    let mut wide: Vec<u16> = norm.encode_utf16().collect();
    wide.push(0);
    wide.push(0);
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: PCWSTR(wide.as_ptr()),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI).0 as u16,
        ..Default::default()
    };
    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.fAnyOperationsAborted.as_bool() {
        return Err(format!("移至回收站失败 (code {code})"));
    }
    Ok(())
}

pub fn list_processes(query: &str) -> Vec<ProcItem> {
    let q = query.trim().to_lowercase();
    let mut out = Vec::new();
    let my_pid = std::process::id();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                if pid > 4 && pid != my_pid {
                    let end = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                    if q.is_empty() || name.to_lowercase().contains(&q) || pid.to_string().contains(&q) {
                        let mem_mb = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                            .ok()
                            .map(|h| {
                                let mut pmc = PROCESS_MEMORY_COUNTERS::default();
                                let ok = GetProcessMemoryInfo(
                                    h,
                                    &mut pmc,
                                    std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                                );
                                let _ = CloseHandle(h);
                                if ok.is_ok() {
                                    (pmc.WorkingSetSize / (1024 * 1024)) as u64
                                } else {
                                    0
                                }
                            })
                            .unwrap_or(0);
                        out.push(ProcItem { pid, name, mem_mb });
                    }
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    out.sort_by(|a, b| b.mem_mb.cmp(&a.mem_mb).then(a.name.cmp(&b.name)));
    out.truncate(40);
    out
}

pub fn kill_process(pid: u32) -> Result<(), String> {
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, false, pid)
            .map_err(|e| format!("无法打开进程 {pid}（可能需要管理员权限）: {e}"))?;
        let res = TerminateProcess(h, 1);
        let _ = CloseHandle(h);
        res.map_err(|e| format!("结束进程失败: {e}"))
    }
}

fn tap_vk(vk: VIRTUAL_KEY) {
    let mk = |up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let inputs = [mk(false), mk(true)];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn toggle_system_theme(app: &AppHandle) -> Result<String, String> {
    let currently_dark = window::system_apps_is_dark();
    let new_light: u32 = if currently_dark { 1 } else { 0 };
    let key = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    unsafe {
        for val in [w!("AppsUseLightTheme"), w!("SystemUsesLightTheme")] {
            let status = RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key,
                val,
                REG_DWORD.0,
                Some(&new_light as *const u32 as *const c_void),
                std::mem::size_of::<u32>() as u32,
            );
            if status.0 != 0 {
                return Err(format!("写入系统主题失败 (code {})", status.0));
            }
        }
        let param = w!("ImmersiveColorSet");
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(PCWSTR(param.as_ptr()).0 as isize),
            SMTO_ABORTIFHUNG,
            1000,
            None,
        );
    }
    tray::update_icon(app, !currently_dark);
    Ok(if currently_dark {
        "已切换为系统浅色模式".into()
    } else {
        "已切换为系统深色模式".into()
    })
}

fn run_power_command(command: &mut Command, label: &str) -> Result<(), String> {
    let output = command.creation_flags(CREATE_NO_WINDOW).output()
        .map_err(|e| format!("{label}失败: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let detail = String::from_utf8_lossy(&output.stderr);
        let detail = detail.trim();
        if detail.is_empty() {
            Err(format!("{label}失败 ({})", output.status))
        } else {
            Err(format!("{label}失败 ({}): {detail}", output.status))
        }
    }
}

pub fn run_action(app: &AppHandle, action: &str) -> Result<String, String> {
    match action {
        "lock" => {
            window::hide(app);
            Command::new("rundll32.exe")
                .args(["user32.dll,LockWorkStation"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("锁屏失败: {e}"))?;
            Ok("已锁定屏幕".into())
        }
        "sleep" | "hibernate" => {
            window::hide(app);
            thread::sleep(Duration::from_millis(250));
            let hibernate = action == "hibernate";
            let label = if hibernate { "休眠" } else { "睡眠" };
            if !unsafe { SetSuspendState(hibernate, false, false) } {
                return Err(format!("进入{label}失败: {}", std::io::Error::last_os_error()));
            }
            // SetSuspendState returns after the system resumes.
            Ok(format!("已从{label}恢复"))
        }
        "shutdown" | "restart" | "signout" => {
            window::hide(app);
            let (args, label, message): (&[&str], &str, &str) = match action {
                "shutdown" => (&["/s", "/t", "0"], "关机指令", "正在关机…"),
                "restart" => (&["/r", "/t", "0"], "重启指令", "正在重启…"),
                _ => (&["/l"], "注销", "正在注销…"),
            };
            run_power_command(Command::new("shutdown.exe").args(args), label)?;
            Ok(message.into())
        }
        "screenoff" => {
            window::hide(app);
            thread::sleep(Duration::from_millis(350));
            unsafe {
                PostMessageW(
                    Some(HWND_BROADCAST),
                    WM_SYSCOMMAND,
                    WPARAM(SC_MONITORPOWER as usize),
                    LPARAM(2),
                )
            }.map_err(|e| format!("发送关闭显示器请求失败: {e}"))?;
            Ok("已发送关闭显示器请求".into())
        }
        "empty_trash" => {
            let r = unsafe {
                SHEmptyRecycleBinW(
                    None,
                    None,
                    SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND,
                )
            };
            // E_UNEXPECTED (0x8000FFFF) is returned when Recycle Bin is already empty.
            if r.is_ok() || r.err().map(|e| e.code().0 as u32) == Some(0x8000FFFF) {
                Ok("回收站已清空".into())
            } else {
                Err("清空回收站失败".into())
            }
        }
        "toggle_theme" => toggle_system_theme(app),
        "mute" => {
            tap_vk(VK_VOLUME_MUTE);
            Ok("已切换系统静音".into())
        }
        "vol_up" => {
            tap_vk(VK_VOLUME_UP);
            Ok("音量 +".into())
        }
        "vol_down" => {
            tap_vk(VK_VOLUME_DOWN);
            Ok("音量 -".into())
        }
        "taskmgr" => {
            window::hide(app);
            Command::new("cmd.exe")
                .args(["/C", "start", "", "taskmgr"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("打开任务管理器失败: {e}"))?;
            Ok("已打开任务管理器".into())
        }
        "restart_explorer" => {
            window::hide(app);
            Command::new("cmd.exe")
                .args(["/C", "taskkill /F /IM explorer.exe & start explorer.exe"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("重启资源管理器失败: {e}"))?;
            Ok("正在重启资源管理器…".into())
        }
        _ => Err(format!("未知系统命令: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_window_rejects_invalid_targets() {
        assert!(close_window(0).is_err());
        assert!(close_window(HWND_BROADCAST.0 as isize).is_err());
    }

    #[test]
    fn power_command_checks_exit_status_and_spawn_errors() {
        assert!(run_power_command(Command::new("cmd.exe").args(["/C", "exit 0"]), "测试").is_ok());
        assert!(run_power_command(Command::new("cmd.exe").args(["/C", "exit 7"]), "测试").is_err());
        assert!(run_power_command(&mut Command::new("nonexistent-pipe-power-command.exe"), "测试").is_err());
    }

    #[test]
    fn enumerates_system_fonts_without_vertical_faces() {
        let fonts = list_system_fonts();
        assert!(!fonts.is_empty(), "should detect installed Windows fonts");
        assert!(
            fonts.iter().all(|f| !f.name.starts_with('@') && !f.name.is_empty()),
            "should filter out vertical @-prefixed fonts"
        );
        assert!(
            fonts.iter().any(|f| f.mono),
            "should detect at least one monospace font"
        );
    }
}
