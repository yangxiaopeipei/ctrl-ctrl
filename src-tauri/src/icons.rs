//! Extracts shell icons (apps, files, folders) as PNG data URLs.
use base64::Engine;
use parking_lot::RwLock;
use std::{collections::HashMap, ffi::c_void, path::Path, sync::LazyLock};
use windows::core::HSTRING;
use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HBITMAP,
};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::Shell::{
    IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
};

thread_local! {
    static COM: () = unsafe { let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED); };
}

static FILE_CACHE: LazyLock<RwLock<HashMap<String, Option<String>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

pub fn data_url(png: &[u8]) -> String {
    let prefix = "data:image/png;base64,";
    let mut data = String::with_capacity(prefix.len() + png.len().div_ceil(3) * 4);
    data.push_str(prefix);
    base64::engine::general_purpose::STANDARD.encode_string(png, &mut data);
    data
}

pub fn encode_png(w: u32, h: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().ok()?;
        wr.write_image_data(rgba).ok()?;
    }
    Some(out)
}

/// Fast-compression PNG encoder for interactive previews (e.g. tall stitched scroll captures).
pub fn encode_png_fast(w: u32, h: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.set_filter(png::Filter::Sub);
        let mut wr = enc.write_header().ok()?;
        wr.write_image_data(rgba).ok()?;
    }
    Some(out)
}

/// Icon for a shell parsing name, e.g. a path or `shell:AppsFolder\<AppID>`.
pub fn shell_icon_png(parsing: &str, size: i32) -> Option<Vec<u8>> {
    COM.with(|_| {});
    unsafe {
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(&HSTRING::from(parsing), None).ok()?;
        let hbmp = factory
            .GetImage(
                SIZE { cx: size, cy: size },
                SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
            )
            .ok()?;
        let res = bitmap_to_png(hbmp);
        let _ = DeleteObject(hbmp.into());
        res
    }
}

unsafe fn bitmap_to_png(hbmp: HBITMAP) -> Option<Vec<u8>> {
    let mut bmp = BITMAP::default();
    if GetObjectW(
        hbmp.into(),
        std::mem::size_of::<BITMAP>() as i32,
        Some(&mut bmp as *mut _ as *mut c_void),
    ) == 0
    {
        return None;
    }
    let (w, h) = (bmp.bmWidth, bmp.bmHeight.abs());
    if w <= 0 || h <= 0 || w > 1024 || h > 1024 {
        return None;
    }
    let buf_len = (w as usize).checked_mul(h as usize)?.checked_mul(4)?;
    let mut bi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; buf_len];
    let hdc = GetDC(None);
    let lines = GetDIBits(
        hdc,
        hbmp,
        0,
        h as u32,
        Some(buf.as_mut_ptr() as *mut c_void),
        &mut bi,
        DIB_RGB_COLORS,
    );
    ReleaseDC(None, hdc);
    if lines == 0 {
        return None;
    }
    let (pixels, _) = buf.as_chunks_mut::<4>();
    let has_alpha = pixels.iter().any(|p| p[3] != 0);
    for p in pixels {
        let (b, g, r, a) = (p[0], p[1], p[2], p[3]);
        if !has_alpha {
            p[0] = r;
            p[2] = b;
            p[3] = 255;
            continue;
        }
        if a == 0 {
            p.copy_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        // BGRA premultiplied -> RGBA straight
        let un = |c: u8| ((c as u32 * 255 + a as u32 / 2) / a as u32).min(255) as u8;
        p[0] = un(r);
        p[1] = un(g);
        p[2] = un(b);
    }
    encode_png(w as u32, h as u32, &buf)
}

const MAX_FILE_ICON_CACHE: usize = 256;

/// Icon for a file system entry; cached per extension where possible and bounded in memory.
pub fn file_icon(path: &str, is_dir: bool) -> Option<String> {
    let ext = Path::new(path)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let key = if is_dir {
        "<dir>".to_string()
    } else if ext.is_empty()
        || matches!(ext.as_str(), "exe" | "lnk" | "ico" | "url" | "appref-ms" | "msc")
    {
        path.to_string()
    } else {
        format!(".{ext}")
    };
    if let Some(v) = FILE_CACHE.read().get(&key) {
        return v.clone();
    }
    let v = shell_icon_png(path, 48).map(|p| data_url(&p));
    let mut cache = FILE_CACHE.write();
    if cache.len() >= MAX_FILE_ICON_CACHE {
        // Evict per-file full-path entries first while keeping hot extension/dir icons.
        cache.retain(|k, _| k.starts_with('.') || k == "<dir>");
        if cache.len() >= MAX_FILE_ICON_CACHE {
            cache.clear();
        }
    }
    cache.insert(key, v.clone());
    v
}
