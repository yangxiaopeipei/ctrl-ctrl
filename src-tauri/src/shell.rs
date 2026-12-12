//! Direct Shell Command Execution (supports sh / Git Bash, pwsh, Windows PowerShell, CMD, and WSL).
use crate::{config, paths, window};
use serde::Serialize;
use std::{
    io::Read,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use windows::Win32::Globalization::{MultiByteToWideChar, CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const MAX_OUTPUT_BYTES: usize = 512 * 1024;
const MAX_RUN_DURATION: Duration = Duration::from_secs(60);

struct RunState {
    cancelled: bool,
    accepting_cancel: bool,
}

static RUNNING: Mutex<Option<RunState>> = Mutex::new(None);

struct RunGuard;

impl RunGuard {
    fn acquire() -> Result<Self, String> {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.is_some() {
            return Err("已有命令正在运行，请先等待结束或按 Ctrl+C 终止".into());
        }
        *running = Some(RunState { cancelled: false, accepting_cancel: true });
        Ok(Self)
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        *RUNNING.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct ShellInfo {
    pub id: String,
    pub name: String,
    pub bin: String,
    pub available: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct ShellOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    pub shell: String,
    pub cwd: String,
    pub truncated: bool,
}

fn which_in_path(exe: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let full = dir.join(exe);
        if full.is_file() {
            return Some(full.to_string_lossy().into_owned());
        }
    }
    None
}

fn find_git_sh() -> Option<String> {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let candidates = [
        r"C:\Program Files\Git\bin\bash.exe".to_string(),
        r"C:\Program Files\Git\usr\bin\sh.exe".to_string(),
        r"C:\Program Files (x86)\Git\bin\bash.exe".to_string(),
        format!(r"{local}\Programs\Git\bin\bash.exe"),
        format!(r"{home}\scoop\apps\git\current\bin\bash.exe"),
        format!(r"{home}\scoop\shims\sh.exe"),
    ];
    for c in candidates {
        if !c.is_empty() && Path::new(&c).is_file() {
            return Some(c);
        }
    }
    which_in_path("sh.exe").or_else(|| {
        which_in_path("bash.exe").filter(|p| !p.to_ascii_lowercase().contains(r"\system32\bash.exe"))
    })
}

fn find_pwsh() -> Option<String> {
    let candidates = [
        r"C:\Program Files\PowerShell\7\pwsh.exe",
        r"C:\Program Files\PowerShell\7-preview\pwsh.exe",
    ];
    for c in candidates {
        if Path::new(c).is_file() {
            return Some(c.to_string());
        }
    }
    which_in_path("pwsh.exe")
}

fn find_wsl() -> Option<String> {
    let p = r"C:\Windows\System32\wsl.exe";
    if Path::new(p).is_file() {
        Some(p.to_string())
    } else {
        which_in_path("wsl.exe")
    }
}

pub fn list_shells() -> Vec<ShellInfo> {
    let sh = find_git_sh();
    let pwsh = find_pwsh();
    let wsl = find_wsl();
    vec![
        ShellInfo {
            id: "sh".into(),
            name: "sh / Bash".into(),
            bin: sh.clone().unwrap_or_else(|| "bash.exe".into()),
            available: sh.is_some(),
        },
        ShellInfo {
            id: "powershell".into(),
            name: "PowerShell".into(),
            bin: "powershell.exe".into(),
            available: true,
        },
        ShellInfo {
            id: "pwsh".into(),
            name: "pwsh 7".into(),
            bin: pwsh.clone().unwrap_or_else(|| "pwsh.exe".into()),
            available: pwsh.is_some(),
        },
        ShellInfo {
            id: "cmd".into(),
            name: "CMD".into(),
            bin: "cmd.exe".into(),
            available: true,
        },
        ShellInfo {
            id: "wsl".into(),
            name: "WSL".into(),
            bin: wsl.clone().unwrap_or_else(|| "wsl.exe".into()),
            available: wsl.is_some(),
        },
    ]
}

/// Decodes process output: UTF-8 first, falling back to Windows ANSI/OEM codepage (e.g. GBK/CP936).
fn decode_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return strip_ansi(s);
    }
    unsafe {
        let len = MultiByteToWideChar(CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, None);
        if len > 0 {
            let mut wide = vec![0u16; len as usize];
            let written = MultiByteToWideChar(
                CP_ACP,
                MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0),
                bytes,
                Some(&mut wide),
            );
            if written > 0 {
                return strip_ansi(&String::from_utf16_lossy(&wide[..written as usize]));
            }
        }
    }
    strip_ansi(&String::from_utf8_lossy(bytes))
}

/// Strips ANSI CSI (`\x1b[...`) and OSC (`\x1b]...`) escape sequences so terminal styling doesn't render as raw garbage.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for nc in chars.by_ref() {
                        if ('@'..='~').contains(&nc) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(nc) = chars.next() {
                        if nc == '\x07' {
                            break;
                        }
                        if nc == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out.trim_end().to_string()
}

fn expand_cwd(cwd: &str) -> PathBuf {
    let trimmed = cwd.trim();
    if let Some(rest) = trimmed.strip_prefix('~') {
        PathBuf::from(format!("{}{rest}", std::env::var("USERPROFILE").unwrap_or_default()))
    } else {
        PathBuf::from(trimmed)
    }
}

fn resolve_cwd(cwd: Option<String>) -> Result<PathBuf, String> {
    if let Some(explicit) = cwd.as_deref().filter(|value| !value.trim().is_empty()) {
        let path = expand_cwd(explicit);
        return if path.is_dir() {
            Ok(path)
        } else {
            Err(format!("工作目录不存在或不是目录: {explicit}"))
        };
    }
    for candidate in [config::get().shell_cwd, std::env::var("USERPROFILE").unwrap_or_default()] {
        if !candidate.trim().is_empty() {
            let path = expand_cwd(&candidate);
            if path.is_dir() {
                return Ok(path);
            }
        }
    }
    let fallback = paths::data_dir().to_path_buf();
    if fallback.is_dir() { Ok(fallback) } else { Err("无法找到有效的工作目录".into()) }
}

fn build_inline_cmd(shell: &str, cmd_str: &str) -> Result<(Command, String), String> {
    match shell {
        "sh" => {
            let bin = find_git_sh().ok_or_else(|| "未检测到 Git Bash / sh.exe，请先安装 Git for Windows 或切换其他终端".to_string())?;
            let mut c = Command::new(&bin);
            c.args(["-c", cmd_str]);
            Ok((c, "sh".into()))
        }
        "pwsh" => {
            let bin = find_pwsh().ok_or_else(|| "未检测到 PowerShell 7 (pwsh.exe)".to_string())?;
            let mut c = Command::new(bin);
            c.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; {cmd_str}"),
            ]);
            Ok((c, "pwsh".into()))
        }
        "cmd" => {
            let mut c = Command::new("cmd.exe");
            c.args(["/D", "/C", cmd_str]);
            Ok((c, "cmd".into()))
        }
        "wsl" => {
            let bin = find_wsl().ok_or_else(|| "未检测到 WSL (wsl.exe)".to_string())?;
            let mut c = Command::new(bin);
            c.args(["sh", "-lc", cmd_str]);
            Ok((c, "wsl".into()))
        }
        _ => {
            let mut c = Command::new("powershell.exe");
            c.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; {cmd_str}"),
            ]);
            Ok((c, "powershell".into()))
        }
    }
}

// A descendant may inherit the writer. Drain the available bytes without
// waiting for EOF, even when the shell itself has already exited.
fn drain_pipe(pipe: &mut (impl Read + std::os::windows::io::AsRawHandle), output: &mut Vec<u8>) -> bool {
    use windows::Win32::{Foundation::HANDLE, System::Pipes::PeekNamedPipe};
    let mut available = 0;
    let handle = HANDLE(pipe.as_raw_handle());
    // We own the only reader, so the peeked bytes cannot be consumed elsewhere.
    if unsafe { PeekNamedPipe(handle, None, 0, None, Some(&mut available), None) }.is_err() {
        return false;
    }
    let mut buf = [0; 8192];
    let mut read_any = false;
    while available > 0 {
        let len = buf.len().min(available as usize);
        let Ok(n) = pipe.read(&mut buf[..len]) else { break };
        if n == 0 { break; }
        read_any = true;
        available -= n as u32;
        // Keep draining after truncation so a large write cannot block the command.
        let keep = n.min(MAX_OUTPUT_BYTES + 1 - output.len());
        output.extend_from_slice(&buf[..keep]);
    }
    read_any
}

fn kill_pid_tree(pid: u32) {
    let _ = Command::new("taskkill.exe")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

pub fn run(command: &str, shell: &str, cwd: Option<String>) -> Result<ShellOutput, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("请输入要执行的命令".into());
    }
    let _guard = RunGuard::acquire()?;
    let work_dir = resolve_cwd(cwd)?;
    let (mut cmd, actual_shell) = build_inline_cmd(shell, trimmed)?;
    cmd.current_dir(&work_dir)
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);

    let start = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("启动终端失败: {e}"))?;
    let pid = child.id();

    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    let mut termination_message = None;
    let status = loop {
        let wrote_out = drain_pipe(&mut stdout, &mut stdout_bytes);
        let wrote_err = drain_pipe(&mut stderr, &mut stderr_bytes);
        // Serialize cancellation with observing exit. The child handle stays open
        // until termination completes, so its PID cannot be reused during taskkill.
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        let state = running.as_mut().unwrap();
        match child.try_wait() {
            Ok(Some(st)) => {
                state.accepting_cancel = false;
                drop(running);
                // The last writes can arrive between the first drain and exit.
                drain_pipe(&mut stdout, &mut stdout_bytes);
                drain_pipe(&mut stderr, &mut stderr_bytes);
                break Ok(st);
            }
            Ok(None) => {
                let timed_out = !state.cancelled && start.elapsed() >= MAX_RUN_DURATION;
                if state.cancelled || timed_out {
                    state.accepting_cancel = false;
                    drop(running);
                    kill_pid_tree(pid);
                    // Fall back to killing the root if taskkill failed.
                    let _ = child.kill();
                    let result = child.wait().map_err(|e| format!("等待命令结束失败: {e}"));
                    drain_pipe(&mut stdout, &mut stdout_bytes);
                    drain_pipe(&mut stderr, &mut stderr_bytes);
                    termination_message = Some(if timed_out {
                        "命令执行超过 60 秒已自动终止（长耗时任务请按 Ctrl+Enter 在外部终端运行）"
                    } else {
                        "命令已终止"
                    });
                    break result;
                }
                drop(running);
                if !wrote_out && !wrote_err {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            Err(e) => {
                state.accepting_cancel = false;
                drop(running);
                kill_pid_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("等待命令结束失败: {e}"));
            }
        }
    };
    let status = status?;
    let truncated = stdout_bytes.len() > MAX_OUTPUT_BYTES || stderr_bytes.len() > MAX_OUTPUT_BYTES;
    stdout_bytes.truncate(MAX_OUTPUT_BYTES);
    stderr_bytes.truncate(MAX_OUTPUT_BYTES);

    let mut stderr_text = decode_bytes(&stderr_bytes);
    if let Some(message) = termination_message {
        if !stderr_text.is_empty() {
            stderr_text.push('\n');
        }
        stderr_text.push_str(message);
    }
    Ok(ShellOutput {
        exit_code: if termination_message.is_some() { -1 } else { status.code().unwrap_or(-1) },
        stdout: decode_bytes(&stdout_bytes),
        stderr: stderr_text,
        duration_ms: start.elapsed().as_millis() as u64,
        shell: actual_shell,
        cwd: work_dir.to_string_lossy().into_owned(),
        truncated,
    })
}

pub fn cancel() -> bool {
    let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    match running.as_mut() {
        Some(state) if state.accepting_cancel && !state.cancelled => {
            state.cancelled = true;
            true
        }
        _ => false,
    }
}

pub fn open_in_terminal(
    app: &AppHandle,
    command: &str,
    shell: &str,
    cwd: Option<String>,
) -> Result<(), String> {
    let work_dir = resolve_cwd(cwd)?;
    let trimmed = command.trim();
    let mut c = match shell {
        "sh" => {
            let bin = find_git_sh().ok_or_else(|| "未检测到 Git Bash / sh.exe".to_string())?;
            let mut cmd = Command::new(bin);
            if trimmed.is_empty() {
                cmd.arg("--login");
            } else {
                cmd.args(["--login", "-i", "-c", &format!("{trimmed}\nexec bash")]);
            }
            cmd
        }
        "pwsh" => {
            let bin = find_pwsh().ok_or_else(|| "未检测到 pwsh.exe".to_string())?;
            let mut cmd = Command::new(bin);
            if !trimmed.is_empty() {
                cmd.args(["-NoExit", "-Command", trimmed]);
            }
            cmd
        }
        "cmd" => {
            let mut cmd = Command::new("cmd.exe");
            if !trimmed.is_empty() {
                cmd.args(["/K", trimmed]);
            }
            cmd
        }
        "wsl" => {
            let bin = find_wsl().ok_or_else(|| "未检测到 wsl.exe".to_string())?;
            let mut cmd = Command::new(bin);
            if !trimmed.is_empty() {
                cmd.args(["sh", "-ic", &format!("{trimmed}\nexec sh")]);
            }
            cmd
        }
        _ => {
            let mut cmd = Command::new("powershell.exe");
            if !trimmed.is_empty() {
                cmd.args(["-NoExit", "-Command", trimmed]);
            }
            cmd
        }
    };
    window::hide(app);
    c.current_dir(&work_dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map_err(|e| format!("打开外部终端失败: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drain_does_not_wait_for_inherited_writer_or_overfill_output() {
        use std::io::Write;
        let (mut reader, mut writer) = std::io::pipe().unwrap();
        let mut output = vec![0; MAX_OUTPUT_BYTES - 1];
        writer.write_all(b"abcd").unwrap();
        assert!(drain_pipe(&mut reader, &mut output));
        assert_eq!(&output[MAX_OUTPUT_BYTES - 1..], b"ab");
        assert!(!drain_pipe(&mut reader, &mut output));
        drop(writer);
    }

    #[test]
    fn inline_command_captures_both_streams() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let result = run("echo hello & echo error 1>&2", "cmd", Some(cwd)).unwrap();
        assert_eq!(result.stdout, "hello");
        assert_eq!(result.stderr, "error");

        let guard = RunGuard::acquire().unwrap();
        assert!(RunGuard::acquire().is_err());
        assert!(cancel());
        assert!(!cancel());
        assert!(RunGuard::acquire().is_err());
        drop(guard);
        assert!(!cancel());
        assert!(RunGuard::acquire().is_ok());
    }

    #[test]
    fn explicit_invalid_cwd_is_rejected() {
        let path = std::env::temp_dir().join(format!("pipe-missing-cwd-{}", std::process::id())).join("missing");
        assert!(resolve_cwd(Some(path.to_string_lossy().into_owned())).is_err());
    }

    #[test]
    fn strip_ansi_removes_csi_and_osc_sequences() {
        let s = "\x1b[32mhello\x1b[0m \x1b]8;;https://example.com\x07link\x1b]8;;\x1b\\";
        assert_eq!(strip_ansi(s), "hello link");
    }
}
