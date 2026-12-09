use crate::window;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle,
};

fn tray_icon_size() -> u32 {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};
    let px = unsafe { GetSystemMetrics(SM_CXSMICON) };
    if (16..=128).contains(&px) { px as u32 } else { 32 }
}

fn sdf_rounded_rect(px: f32, py: f32, cx: f32, cy: f32, hx: f32, hy: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (hx - r);
    let qy = (py - cy).abs() - (hy - r);
    qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
}

/// Renders a crisp minimalist keycap tray glyph with the signature signal-vermilion pixel dot.
fn build_icon(dark_taskbar: bool) -> Image<'static> {
    let size = tray_icon_size();
    let s = size as f32;
    let cx = s * 0.5;
    let cy = s * 0.5;

    let outer_h = s * 0.42;
    let outer_r = (s * 0.14).max(2.0);
    let inner_hx = s * 0.29;
    let inner_hy = s * 0.235;
    let inner_cy = cy - s * 0.055;
    let inner_r = (s * 0.075).max(1.0);

    let dot_half = (s * 0.092).max(1.5);
    let dot_cx = cx + s * 0.10;
    let dot_cy = inner_cy + s * 0.045;

    let bar_hx = (s * 0.105).max(1.6);
    let bar_hy = (s * 0.06).max(1.1);
    let bar_cx = cx - s * 0.095;
    let bar_cy = dot_cy;

    let fg: [f32; 3] = if dark_taskbar {
        [244.0, 241.0, 236.0]
    } else {
        [28.0, 26.0, 23.0]
    };
    let vermilion: [f32; 3] = [207.0, 82.0, 41.0];

    let mut rgba = vec![0u8; (size * size * 4) as usize];
    const SS: usize = 4;
    let inv = 1.0_f32 / ((SS * SS) as f32);

    for y in 0..size {
        for x in 0..size {
            let mut fg_cov = 0.0_f32;
            let mut red_cov = 0.0_f32;
            for sy in 0..SS {
                let py = (y as f32) + (sy as f32 + 0.5) / (SS as f32);
                for sx in 0..SS {
                    let px = (x as f32) + (sx as f32 + 0.5) / (SS as f32);
                    let d_dot = sdf_rounded_rect(px, py, dot_cx, dot_cy, dot_half, dot_half, 0.0);
                    if d_dot <= 0.0 {
                        red_cov += inv;
                        continue;
                    }
                    let d_outer = sdf_rounded_rect(px, py, cx, cy, outer_h, outer_h, outer_r);
                    let d_inner = sdf_rounded_rect(px, py, cx, inner_cy, inner_hx, inner_hy, inner_r);
                    let d_bar = sdf_rounded_rect(px, py, bar_cx, bar_cy, bar_hx, bar_hy, 0.0);
                    if (d_outer <= 0.0 && d_inner > 0.0) || d_bar <= 0.0 {
                        fg_cov += inv;
                    }
                }
            }
            let total = (fg_cov + red_cov).min(1.0);
            if total > 0.0 {
                let idx = ((y * size + x) * 4) as usize;
                let r = (fg[0] * fg_cov + vermilion[0] * red_cov) / total;
                let g = (fg[1] * fg_cov + vermilion[1] * red_cov) / total;
                let b = (fg[2] * fg_cov + vermilion[2] * red_cov) / total;
                rgba[idx] = r.round().clamp(0.0, 255.0) as u8;
                rgba[idx + 1] = g.round().clamp(0.0, 255.0) as u8;
                rgba[idx + 2] = b.round().clamp(0.0, 255.0) as u8;
                rgba[idx + 3] = (total * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Image::new_owned(rgba, size, size)
}

pub fn update_icon(app: &AppHandle, dark_taskbar: bool) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_icon(Some(build_icon(dark_taskbar)));
    }
}

pub fn show_capture_error(error: &str) {
    use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK}};
    let error = HSTRING::from(error);
    unsafe { MessageBoxW(None, &error, w!("Ctrl Ctrl 截图与贴图"), MB_OK | MB_ICONWARNING) };
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "打开启动器", true, None::<&str>)?;
    let clip = MenuItem::with_id(app, "clipboard", "剪贴板历史", true, None::<&str>)?;
    let tr = MenuItem::with_id(app, "translate", "翻译", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "capture", "截图", true, None::<&str>)?;
    let ocr = MenuItem::with_id(app, "ocr", "截图 OCR", true, None::<&str>)?;
    let image_tr = MenuItem::with_id(app, "capture-translate", "截图翻译", true, None::<&str>)?;
    let scroll = MenuItem::with_id(app, "capture-scroll", "长截图（滚动拼接）", true, None::<&str>)?;
    let gif = MenuItem::with_id(app, "capture-gif", "录制 GIF", true, None::<&str>)?;
    let color_pick = MenuItem::with_id(app, "capture-color", "屏幕取色器", true, None::<&str>)?;
    let pin = MenuItem::with_id(app, "pin-clipboard", "剪贴板贴图", true, None::<&str>)?;
    let restore = MenuItem::with_id(app, "pin-restore", "恢复上次关闭的贴图", true, None::<&str>)?;
    let unpass = MenuItem::with_id(app, "pin-unpass", "关闭全部贴图的鼠标穿透", true, None::<&str>)?;
    let capture_sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[
        &show, &clip, &tr, &capture_sep, &capture, &ocr, &image_tr, &scroll, &gif, &color_pick,
        &pin, &restore, &unpass, &sep, &settings, &quit,
    ])?;

    let img = build_icon(window::system_taskbar_is_dark());
    TrayIconBuilder::with_id("main")
        .tooltip("Ctrl Ctrl")
        .icon(img)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => window::show(app, "search", None),
            "clipboard" => window::show(app, "clipboard", None),
            "translate" => window::show(app, "translate", None),
            action @ (
                "capture"
                | "ocr"
                | "capture-translate"
                | "capture-scroll"
                | "capture-gif"
                | "capture-color"
                | "pin-clipboard"
                | "pin-restore"
            ) => {
                crate::hotkeys::dispatch(app, action);
            }
            "pin-unpass" => {
                if let Err(error) = crate::pin::disable_all_click_through(app) {
                    std::thread::spawn(move || show_capture_error(&error));
                }
            }
            "settings" => window::spawn_settings(app),
            "quit" => crate::exit::request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                window::show(tray.app_handle(), "search", None);
            }
        })
        .build(app)?;
    Ok(())
}
