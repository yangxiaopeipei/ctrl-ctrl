//! Low-level keyboard hook that detects double-tapping a modifier key (e.g. Ctrl, Ctrl)
//! and optionally expands global snippet keywords (e.g. `;mail`).
use crate::{clipboard, config, input, snippets};
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicU8, Ordering},
        mpsc, OnceLock,
    },
    thread,
    time::Duration,
};
use tauri::AppHandle;
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage,
    KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN,
};

/// 0 = disabled, 1 = Ctrl, 2 = Alt, 3 = Shift
static MODE: AtomicU8 = AtomicU8::new(0);
static TX: OnceLock<mpsc::Sender<HookEvent>> = OnceLock::new();

enum HookEvent {
    Toggle,
    CancelLive,
    Expand(usize, String),
}

const MAX_PRESS_MS: u32 = 350;
const MAX_GAP_MS: u32 = 400;
const SNIPPET_RESET_MS: u32 = 3000;

#[derive(Default)]
struct Tap {
    down: bool,
    other: bool,
    down_at: u32,
    last_tap: u32,
    buf: String,
    last_char_at: u32,
}

thread_local! {
    static TAP: RefCell<Tap> = RefCell::new(Tap::default());
}

pub fn set_mode(m: u8) {
    MODE.store(m, Ordering::SeqCst);
}

pub fn start(app: AppHandle) {
    let (tx, rx) = mpsc::channel::<HookEvent>();
    let _ = TX.set(tx);
    thread::spawn(move || {
        for ev in rx {
            match ev {
                HookEvent::Toggle => crate::window::toggle(&app, "search"),
                HookEvent::CancelLive => {
                    crate::capture_live::cancel_ready_or_scroll(&app);
                    crate::screenshot::handle_global_escape(&app);
                }
                HookEvent::Expand(len, template) => {
                    // Don't auto-expand while typing inside Pipe's own windows.
                    if crate::window::is_own_hwnd(&app, input::foreground_hwnd())
                        || !config::get().snippet_expand_enabled
                    {
                        continue;
                    }
                    let expanded = snippets::expand(&template);
                    let prev_text = clipboard::read_text_bounded(256 * 1024);
                    clipboard::suppress_for_ms(1200);
                    if clipboard::set_text(&expanded).is_ok() {
                        thread::sleep(Duration::from_millis(25));
                        input::send_backspaces(len);
                        thread::sleep(Duration::from_millis(35));
                        input::send_ctrl_combo(0x56);
                        if let Some(prev) = prev_text {
                            thread::sleep(Duration::from_millis(180));
                            clipboard::suppress_for_ms(600);
                            let _ = clipboard::set_text(&prev);
                        }
                    }
                }
            }
        }
    });
    thread::spawn(|| unsafe {
        let hmod = GetModuleHandleW(None).ok();
        let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), hmod.map(|m| m.into()), 0);
        if let Err(e) = hook {
            eprintln!("failed to install keyboard hook: {e}");
            return;
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        if (kb.flags.0 & LLKHF_INJECTED.0) == 0 {
            on_key(kb.vkCode, wparam.0 as u32, kb.time);
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn vk_to_ascii(vk: u32, shift: bool) -> Option<char> {
    match vk {
        0x41..=0x5A => Some((b'a' + (vk - 0x41) as u8) as char),
        0x30..=0x39 => {
            if !shift {
                Some((b'0' + (vk - 0x30) as u8) as char)
            } else {
                match vk {
                    0x30 => Some(')'),
                    0x31 => Some('!'),
                    0x32 => Some('@'),
                    0x33 => Some('#'),
                    0x34 => Some('$'),
                    0x35 => Some('%'),
                    0x36 => Some('^'),
                    0x37 => Some('&'),
                    0x38 => Some('*'),
                    0x39 => Some('('),
                    _ => None,
                }
            }
        }
        0xBA => Some(if shift { ':' } else { ';' }),
        0xBB => Some(if shift { '+' } else { '=' }),
        0xBC => Some(if shift { '<' } else { ',' }),
        0xBD => Some(if shift { '_' } else { '-' }),
        0xBE => Some(if shift { '>' } else { '.' }),
        0xBF => Some(if shift { '?' } else { '/' }),
        0xC0 => Some(if shift { '~' } else { '`' }),
        0xDB => Some(if shift { '{' } else { '[' }),
        0xDC => Some(if shift { '|' } else { '\\' }),
        0xDD => Some(if shift { '}' } else { ']' }),
        0xDE => Some(if shift { '"' } else { '\'' }),
        _ => None,
    }
}

fn on_key(vk: u32, msg: u32, time: u32) {
    let down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
    if down && vk == 0x1B {
        if let Some(tx) = TX.get() {
            let _ = tx.send(HookEvent::CancelLive);
        }
    }
    let mode = MODE.load(Ordering::Relaxed);
    let target = match mode {
        1 => matches!(vk, 0x11 | 0xA2 | 0xA3),
        2 => matches!(vk, 0x12 | 0xA4 | 0xA5),
        3 => matches!(vk, 0x10 | 0xA0 | 0xA1),
        _ => false,
    };
    let is_mod = matches!(vk, 0x10 | 0x11 | 0x12 | 0xA0..=0xA5 | 0x5B | 0x5C);

    let event = TAP.with(|t| {
        let mut t = t.borrow_mut();

        // 1. Double-tap modifier detection
        let mut out: Option<HookEvent> = None;
        if mode != 0 {
            if target {
                if down {
                    if !t.down {
                        t.down = true;
                        t.other = false;
                        t.down_at = time;
                    }
                } else {
                    let clean = t.down && !t.other && time.wrapping_sub(t.down_at) < MAX_PRESS_MS;
                    t.down = false;
                    if !clean {
                        t.last_tap = 0;
                    } else if t.last_tap != 0 && time.wrapping_sub(t.last_tap) < MAX_GAP_MS {
                        t.last_tap = 0;
                        out = Some(HookEvent::Toggle);
                    } else {
                        t.last_tap = time;
                    }
                }
            } else if down {
                t.other = true;
                t.last_tap = 0;
            }
        }

        // 2. Rolling ASCII buffer for snippet keyword auto-expansion
        if out.is_none() && down && !is_mod {
            let ctrl_or_alt = unsafe {
                (GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000 != 0)
                    || (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000 != 0)
            };
            if ctrl_or_alt {
                t.buf.clear();
            } else if vk == 0x08 {
                t.buf.pop();
            } else {
                let shift = unsafe { (GetAsyncKeyState(VK_SHIFT.0 as i32) as u16) & 0x8000 != 0 };
                if let Some(ch) = vk_to_ascii(vk, shift) {
                    if time.wrapping_sub(t.last_char_at) > SNIPPET_RESET_MS {
                        t.buf.clear();
                    }
                    t.last_char_at = time;
                    t.buf.push(ch);
                    if t.buf.len() > 32 {
                        t.buf.remove(0);
                    }
                    if let Some((len, content)) = snippets::match_suffix(&t.buf) {
                        t.buf.clear();
                        out = Some(HookEvent::Expand(len, content));
                    }
                } else {
                    t.buf.clear();
                }
            }
        }
        out
    });

    if let Some(ev) = event {
        if let Some(tx) = TX.get() {
            let _ = tx.send(ev);
        }
    }
}
