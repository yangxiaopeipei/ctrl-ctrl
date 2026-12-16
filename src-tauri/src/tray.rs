use crate::window;
use parking_lot::Mutex;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Wry,
};

static UPDATE_MENU_ITEM: Mutex<Option<MenuItem<Wry>>> = Mutex::new(None);

pub fn set_update_label(text: &str) {
    if let Some(item) = UPDATE_MENU_ITEM.lock().as_ref() {
        let _ = item.set_text(text);
    }
}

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

fn blend_pixel(rgba: &mut [u8], size: u32, x: i32, y: i32, src: [u8; 4]) {
    if x < 0 || y < 0 || x >= size as i32 || y >= size as i32 || src[3] == 0 {
        return;
    }
    let idx = ((y as u32 * size + x as u32) * 4) as usize;
    let sa = src[3] as f32 / 255.0;
    let da = rgba[idx + 3] as f32 / 255.0;
    let oa = sa + da * (1.0 - sa);
    if oa <= 1e-6 {
        return;
    }
    for c in 0..3 {
        let out = (src[c] as f32 * sa + rgba[idx + c] as f32 * da * (1.0 - sa)) / oa;
        rgba[idx + c] = out.round().clamp(0.0, 255.0) as u8;
    }
    rgba[idx + 3] = (oa * 255.0).round().clamp(0.0, 255.0) as u8;
}

fn draw_rounded_rect_stroke(
    rgba: &mut [u8],
    size: u32,
    pad: f32,
    radius: f32,
    stroke: f32,
    color: [u8; 4],
) {
    let s = size as f32;
    let cx = s * 0.5;
    let cy = s * 0.5;
    let hx = (s * 0.5 - pad).max(0.0);
    let hy = hx;
    let ihx = (hx - stroke).max(0.0);
    let ihy = (hy - stroke).max(0.0);
    let ir = (radius - stroke).max(0.0);

    const SS: usize = 4;
    let inv = 1.0_f32 / ((SS * SS) as f32);

    for y in 0..size {
        for x in 0..size {
            let mut cov = 0.0_f32;
            for sy in 0..SS {
                let py = (y as f32) + (sy as f32 + 0.5) / (SS as f32);
                for sx in 0..SS {
                    let px = (x as f32) + (sx as f32 + 0.5) / (SS as f32);
                    let d_out = sdf_rounded_rect(px, py, cx, cy, hx, hy, radius);
                    let d_in = sdf_rounded_rect(px, py, cx, cy, ihx, ihy, ir);
                    if d_out <= 0.0 && d_in > 0.0 {
                        cov += inv;
                    }
                }
            }
            if cov > 0.0 {
                let a = (color[3] as f32 * cov).round().clamp(0.0, 255.0) as u8;
                blend_pixel(rgba, size, x as i32, y as i32, [color[0], color[1], color[2], a]);
            }
        }
    }
}

const GLYPH_C_16: &[&str] = &[
    ".XXX....",
    "XX..X...",
    "XX......",
    "XX..X.RR",
    ".XXX..RR",
];

const GLYPH_C_20: &[&str] = &[
    ".XXXX....",
    "XX..XX...",
    "XX.......",
    "XX.......",
    "XX.......",
    "XX..XX.RR",
    ".XXXX..RR",
];

const GLYPH_C_24: &[&str] = &[
    "..XXXX......",
    ".XX..XX.....",
    "XX....XX....",
    "XX..........",
    "XX..........",
    "XX....XX.RRR",
    ".XX..XX..RRR",
    "..XXXX...RRR",
];

const GLYPH_C_28: &[&str] = &[
    "..XXXXXX.......",
    ".XXXXXXXX......",
    "XX......XX.....",
    "XX.............",
    "XX.............",
    "XX.............",
    "XX.............",
    "XX......XX..RRR",
    ".XXXXXXXX...RRR",
    "..XXXXXX....RRR",
];

const GLYPH_C_32: &[&str] = &[
    "..XXXXXXX........",
    ".XXXXXXXXX.......",
    "XXX.....XXX......",
    "XXX.....XXX......",
    "XXX..............",
    "XXX..............",
    "XXX..............",
    "XXX..............",
    "XXX.....XXX..RRRR",
    "XXX.....XXX..RRRR",
    ".XXXXXXXXX...RRRR",
    "..XXXXXXX....RRRR",
];

fn select_glyph(size: u32) -> (&'static [&'static str], u32) {
    match size {
        0..=17 => (GLYPH_C_16, 1),
        18..=21 => (GLYPH_C_20, 1),
        22..=26 => (GLYPH_C_24, 1),
        27..=30 => (GLYPH_C_28, 1),
        31..=38 => (GLYPH_C_32, 1),
        39..=47 => (GLYPH_C_20, 2),
        48..=59 => (GLYPH_C_24, 2),
        _ => (GLYPH_C_32, (size / 32).max(2)),
    }
}

/// Renders a crisp Windows 11 native-style outline keycap tray icon (`C.`) with
/// a subtle bottom skirt seam and the signature signal-vermilion pixel dot.
fn render_icon_rgba(size: u32, dark_taskbar: bool) -> Vec<u8> {
    let s = size as f32;
    let fg: [u8; 4] = if dark_taskbar {
        [244, 241, 236, 255]
    } else {
        [28, 26, 23, 255]
    };
    let fg_skirt: [u8; 4] = [fg[0], fg[1], fg[2], 115];
    let vermilion: [u8; 4] = if dark_taskbar {
        [232, 90, 44, 255]
    } else {
        [210, 74, 34, 255]
    };

    let (pad, stroke, r_out, ledge_y, ledge_h, inset_x) = match size {
        0..=17 => (1.0_f32, 1.0_f32, 3.0_f32, size.saturating_sub(3), 1_u32, 3_u32),
        18..=21 => (1.0, 1.0, 4.0, size.saturating_sub(4), 1, 3),
        22..=26 => (1.0, 1.5, 4.5, size.saturating_sub(5), 1, 3),
        27..=30 => (1.0, 2.0, 5.5, size.saturating_sub(6), 1, 4),
        31..=38 => (1.0, 2.0, 6.0, size.saturating_sub(7), 1, 4),
        _ => {
            let pad = (s * 0.035).round().max(1.0);
            let stroke = (s * 0.0625).round().max(2.0);
            let r_out = (s * 0.19).round();
            let ledge_y = size.saturating_sub((s * 0.22).round() as u32);
            let ledge_h = (size / 32).max(1);
            let inset_x = (pad + stroke + 1.0).ceil() as u32;
            (pad, stroke, r_out, ledge_y, ledge_h, inset_x)
        }
    };

    let mut rgba = vec![0u8; (size * size * 4) as usize];
    draw_rounded_rect_stroke(&mut rgba, size, pad, r_out, stroke, fg);

    // Subtle horizontal seam inside the bottom rim so the silhouette reads as a sculpted keycap.
    let x_end = size.saturating_sub(inset_x);
    for dy in 0..ledge_h {
        let y = (ledge_y + dy) as i32;
        for x in inset_x..x_end {
            blend_pixel(&mut rgba, size, x as i32, y, fg_skirt);
        }
    }

    // Center the pixel-aligned `C.` glyph inside the upper keycap face.
    let (bitmap, scale) = select_glyph(size);
    let gw = bitmap[0].len() as u32 * scale;
    let gh = bitmap.len() as u32 * scale;
    let face_center_x = s * 0.5;
    let face_center_y = (pad + stroke + ledge_y as f32) * 0.5;
    let ox = (face_center_x - gw as f32 * 0.5).round() as i32;
    let oy = (face_center_y - gh as f32 * 0.5).round() as i32;

    for (row_idx, row) in bitmap.iter().enumerate() {
        for (col_idx, ch) in row.bytes().enumerate() {
            let color = match ch {
                b'X' => fg,
                b'R' => vermilion,
                _ => continue,
            };
            for sy in 0..scale {
                for sx in 0..scale {
                    let px = ox + (col_idx as u32 * scale + sx) as i32;
                    let py = oy + (row_idx as u32 * scale + sy) as i32;
                    blend_pixel(&mut rgba, size, px, py, color);
                }
            }
        }
    }

    rgba
}

fn build_icon(dark_taskbar: bool) -> Image<'static> {
    let size = tray_icon_size();
    Image::new_owned(render_icon_rgba(size, dark_taskbar), size, size)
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
    let check_update = MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    *UPDATE_MENU_ITEM.lock() = Some(check_update.clone());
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
    let show_pins = MenuItem::with_id(app, "pin-show", "显示全部贴图", true, None::<&str>)?;
    let hide_pins = MenuItem::with_id(app, "pin-hide", "隐藏全部贴图", true, None::<&str>)?;
    let unpass = MenuItem::with_id(app, "pin-unpass", "关闭全部贴图的鼠标穿透", true, None::<&str>)?;
    let capture_sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[
        &show, &clip, &tr, &capture_sep, &capture, &ocr, &image_tr, &scroll, &gif, &color_pick,
        &pin, &restore, &hide_pins, &show_pins, &unpass, &sep, &check_update, &settings, &quit,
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
            action @ ("pin-hide" | "pin-show") => {
                if let Err(error) = crate::pin::pin_set_all_hidden(app.clone(), action == "pin-hide") {
                    std::thread::spawn(move || show_capture_error(&error));
                }
            }
            "pin-unpass" => {
                if let Err(error) = crate::pin::disable_all_click_through(app) {
                    std::thread::spawn(move || show_capture_error(&error));
                }
            }
            "check-update" => {
                window::spawn_settings_tab(app, "about");
                let phase = crate::updater::get_state().phase;
                if matches!(
                    phase,
                    crate::updater::UpdatePhase::Idle
                        | crate::updater::UpdatePhase::UpToDate
                        | crate::updater::UpdatePhase::Error
                ) {
                    crate::updater::spawn_manual_check(app.clone());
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glyph_bitmaps_are_rectangular_and_separate_c_from_dot() {
        for glyph in [GLYPH_C_16, GLYPH_C_20, GLYPH_C_24, GLYPH_C_28, GLYPH_C_32] {
            let width = glyph[0].len();
            assert!(width > 0);
            for row in glyph {
                assert_eq!(row.len(), width);
                assert!(!row.contains("XR") && !row.contains("RX"));
            }
        }
    }

    #[test]
    fn render_icon_handles_all_standard_dpi_sizes_and_themes() {
        for size in [16_u32, 20, 24, 28, 32, 40, 48, 64] {
            for dark in [true, false] {
                let rgba = render_icon_rgba(size, dark);
                assert_eq!(rgba.len(), (size * size * 4) as usize);
                // Top-left corner stays transparent outside the rounded keycap outline.
                assert_eq!(rgba[3], 0);
                let expected_fg = if dark { [244, 241, 236, 255] } else { [28, 26, 23, 255] };
                let expected_red = if dark { [232, 90, 44, 255] } else { [210, 74, 34, 255] };
                let (pixels, remainder) = rgba.as_chunks::<4>();
                assert!(remainder.is_empty());
                let has_fg = pixels.contains(&expected_fg);
                let has_red = pixels.contains(&expected_red);
                assert!(has_fg, "missing fg pixels for size={size}, dark={dark}");
                assert!(has_red, "missing vermilion dot pixels for size={size}, dark={dark}");
            }
        }
    }
}
