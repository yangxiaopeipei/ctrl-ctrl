//! Local Windows OCR and explicitly requested vision recognition.
use crate::{config::Config, http, icons};
use serde::Serialize;
use std::sync::Arc;
use serde_json::json;
use windows::{
    core::HSTRING,
    Globalization::Language,
    Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine,
    Security::Cryptography::CryptographicBuffer,
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{CoIncrementMTAUsage, CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED},
    },
};

#[derive(Clone, Debug, Serialize)]
pub struct OcrWord {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}
#[derive(Clone, Debug, Serialize)]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub words: Vec<OcrWord>,
}
#[derive(Clone, Debug, Serialize)]
pub struct OcrBlock {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub line_count: usize,
    pub avg_line_h: f64,
}
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct OcrQrCode {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}
#[derive(Debug, Serialize)]
pub struct OcrResponse {
    pub engine: String,
    pub lang: String,
    pub full_text: String,
    pub lines: Vec<OcrLine>,
    pub blocks: Vec<OcrBlock>,
    pub qr_codes: Vec<OcrQrCode>,
    pub has_boxes: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_tip: Option<String>,
}
#[derive(Debug, Serialize)]
pub struct OcrLangInfo {
    pub tag: String,
    pub name: String,
}

fn cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af | 0x3040..=0x30ff | 0xac00..=0xd7af
    )
}
fn cjk_punct(c: char) -> bool {
    matches!(
        c as u32,
        0x3001..=0x303f | 0xff01..=0xff60 | 0x2014 | 0x2018 | 0x2019 | 0x201c | 0x201d | 0x2026
    )
}
fn drop_cjk_space(prev: char, next: char) -> bool {
    (cjk(prev) && cjk(next)) || cjk_punct(prev) || cjk_punct(next)
}
fn clean_text(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    for (i, &ch) in chars.iter().enumerate() {
        if ch == ' ' && i > 0 {
            let prev = chars[..i].iter().rev().find(|c| **c != ' ').copied();
            let next = chars[i + 1..].iter().find(|c| **c != ' ').copied();
            if let (Some(p), Some(n)) = (prev, next) {
                if drop_cjk_space(p, n) {
                    continue;
                }
            }
        }
        out.push(ch);
    }
    out
}
fn join_text(a: &str, b: &str) -> String {
    let sep = match (a.chars().last(), b.chars().next()) {
        (Some(p), Some(n)) if drop_cjk_space(p, n) => "",
        _ => " ",
    };
    format!("{a}{sep}{b}")
}
fn looks_like_list_item(s: &str) -> bool {
    let t = s.trim_start();
    if t.starts_with("- ")
        || t.starts_with("* ")
        || t.starts_with("•")
        || t.starts_with("·")
        || t.starts_with("●")
        || t.starts_with("▪")
        || t.starts_with("▸")
    {
        return true;
    }
    let bytes = t.as_bytes();
    let mut digits = 0;
    while digits < bytes.len() && bytes[digits].is_ascii_digit() {
        digits += 1;
    }
    if digits > 0 && digits <= 3 {
        let rest = &t[digits..];
        if rest.starts_with(". ") || rest.starts_with(") ") || rest.starts_with('、') || rest.starts_with('）') {
            return true;
        }
    }
    false
}

fn ends_sentence(s: &str) -> bool {
    s.trim_end()
        .chars()
        .last()
        .is_some_and(|c| matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | ':' | '：' | ';' | '；'))
}

fn group_lines(lines: &[OcrLine]) -> Vec<OcrBlock> {
    let mut lines: Vec<_> = lines.iter().collect();
    lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut blocks: Vec<OcrBlock> = Vec::new();
    // Track previous line rect, text, and block max line width for accurate paragraph breaks.
    let mut last: Vec<(f64, f64, f64, f64, &str, f64)> = Vec::new();
    for l in lines
        .into_iter()
        .filter(|l| l.w > 0.0 && l.h > 0.0 && !l.text.is_empty())
    {
        let mut best: Option<(usize, f64)> = None;
        let is_list = looks_like_list_item(&l.text);
        for (i, (x, y, w, h, prev_text, max_w)) in last.iter().enumerate() {
            let gap = l.y - (*y + *h);
            let avg = (*h + l.h) / 2.0;
            let overlap = (*x + *w).min(l.x + l.w) - x.max(l.x);
            let indented = l.x - blocks[i].x >= avg * 1.15;
            let prev_ended_para = ends_sentence(prev_text) && *w < *max_w * 0.78;
            if !is_list
                && !indented
                && !prev_ended_para
                && gap >= -avg * 0.25
                && gap <= avg * 0.55
                && (overlap > 0.0 || (*x - l.x).abs() <= avg * 2.0)
                && h.max(l.h) / h.min(l.h) <= 1.35
            {
                let score = (*x - l.x).abs() + gap.max(0.0);
                if best.is_none_or(|(_, s)| score < s) {
                    best = Some((i, score));
                }
            }
        }
        if let Some((i, _)) = best {
            let b = &mut blocks[i];
            let right = (b.x + b.w).max(l.x + l.w);
            let bottom = (b.y + b.h).max(l.y + l.h);
            b.x = b.x.min(l.x);
            b.y = b.y.min(l.y);
            b.w = right - b.x;
            b.h = bottom - b.y;
            b.text = join_text(&b.text, &l.text);
            b.avg_line_h = (b.avg_line_h * b.line_count as f64 + l.h) / (b.line_count + 1) as f64;
            b.line_count += 1;
            let next_max_w = last[i].5.max(l.w);
            last[i] = (l.x, l.y, l.w, l.h, &l.text, next_max_w);
        } else {
            last.push((l.x, l.y, l.w, l.h, &l.text, l.w));
            blocks.push(OcrBlock {
                text: l.text.clone(),
                x: l.x,
                y: l.y,
                w: l.w,
                h: l.h,
                line_count: 1,
                avg_line_h: l.h,
            });
        }
    }
    blocks
}

fn valid_image(rgba: &[u8], w: u32, h: u32) -> Result<(), String> {
    let len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(4));
    if w == 0
        || h == 0
        || w > 16384
        || h > 20000
        || len != Some(rgba.len())
        || rgba.len() > 128 * 1024 * 1024
    {
        return Err("图片尺寸或像素数据无效".into());
    }
    Ok(())
}

fn win_err(e: windows::core::Error) -> String {
    format!("Windows OCR 不可用: {e}")
}
pub struct WinRtComGuard(bool);
impl WinRtComGuard {
    pub fn new() -> Result<Self, String> {
        // windows-rs caches agile WinRT factory pointers process-wide. Keep the MTA
        // alive for the process lifetime so those factories survive worker teardown.
        static MTA: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
        MTA.get_or_init(|| unsafe { CoIncrementMTAUsage().map(|_| ()).map_err(win_err) })
            .clone()?;
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result == RPC_E_CHANGED_MODE {
            return Ok(Self(false));
        }
        if result.is_err() {
            return Err(format!("无法初始化 Windows WinRT 运行时: {result:?}"));
        }
        Ok(Self(true))
    }
}
impl Drop for WinRtComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() }
        }
    }
}

pub fn languages() -> Result<Vec<OcrLangInfo>, String> {
    let _com = WinRtComGuard::new()?;
    let langs = OcrEngine::AvailableRecognizerLanguages().map_err(win_err)?;
    let mut result = Vec::new();
    for i in 0..langs.Size().map_err(win_err)? {
        let l = langs.GetAt(i).map_err(win_err)?;
        result.push(OcrLangInfo {
            tag: l.LanguageTag().map_err(win_err)?.to_string(),
            name: l.DisplayName().map_err(win_err)?.to_string(),
        });
    }
    Ok(result)
}

// Premultiplied BGRA bitmap preparation for Windows OCR:
// - proportionally downscales images exceeding `max_dim` (so 4K & long screenshots never fail)
// - upscales small/thin text crops 2x for sharper recognition
// - adds an edge-replicated margin so text touching tight crop borders is not dropped
fn prepare_ocr_bitmap(
    rgba: &[u8],
    w: u32,
    h: u32,
    max_dim: u32,
) -> (Vec<u8>, u32, u32, f64, f64, u32) {
    let (dw, dh, pad) = if w > max_dim || h > max_dim {
        let ratio = max_dim as f64 / w.max(h) as f64;
        let dw = ((w as f64 * ratio).floor() as u32).clamp(1, max_dim);
        let dh = ((h as f64 * ratio).floor() as u32).clamp(1, max_dim);
        (dw, dh, 0u32)
    } else if (h < 64 || w < 120) && w * 2 + 24 <= max_dim && h * 2 + 24 <= max_dim {
        (w * 2, h * 2, 12u32)
    } else if w + 16 <= max_dim && h + 16 <= max_dim {
        (w, h, 8u32)
    } else {
        (w, h, 0u32)
    };
    let bw = dw + pad * 2;
    let bh = dh + pad * 2;
    let scale_x = dw as f64 / w as f64;
    let scale_y = dh as f64 / h as f64;
    let mut out = vec![0u8; (bw as usize) * (bh as usize) * 4];
    for by in 0..bh {
        let dy = by.saturating_sub(pad).min(dh - 1);
        let fy = ((dy as f64 + 0.5) / scale_y - 0.5).clamp(0.0, (h - 1) as f64);
        let y0 = fy.floor() as u32;
        let y1 = (y0 + 1).min(h - 1);
        let ty = fy - y0 as f64;
        let wy0 = 1.0 - ty;
        for bx in 0..bw {
            let dx = bx.saturating_sub(pad).min(dw - 1);
            let fx = ((dx as f64 + 0.5) / scale_x - 0.5).clamp(0.0, (w - 1) as f64);
            let x0 = fx.floor() as u32;
            let x1 = (x0 + 1).min(w - 1);
            let tx = fx - x0 as f64;
            let wx0 = 1.0 - tx;
            let mut v = [0.0f64; 4];
            for (sx, sy, weight) in [
                (x0, y0, wx0 * wy0),
                (x1, y0, tx * wy0),
                (x0, y1, wx0 * ty),
                (x1, y1, tx * ty),
            ] {
                let i = ((sy * w + sx) * 4) as usize;
                let alpha = rgba[i + 3] as f64;
                let af = alpha / 255.0 * weight;
                v[0] += rgba[i] as f64 * af;
                v[1] += rgba[i + 1] as f64 * af;
                v[2] += rgba[i + 2] as f64 * af;
                v[3] += alpha * weight;
            }
            let oi = ((by * bw + bx) * 4) as usize;
            out[oi] = v[2].round().clamp(0.0, 255.0) as u8;
            out[oi + 1] = v[1].round().clamp(0.0, 255.0) as u8;
            out[oi + 2] = v[0].round().clamp(0.0, 255.0) as u8;
            out[oi + 3] = v[3].round().clamp(0.0, 255.0) as u8;
        }
    }
    (out, bw, bh, scale_x, scale_y, pad)
}

// Overlap allows lines near a tile boundary to be recognized in full.
fn tile_ranges(height: u32, max: u32) -> Vec<(u32, u32)> {
    if height <= max || max < 2 {
        return vec![(0, height)];
    }
    let overlap = (max / 10).clamp(1, 256).min(max - 1);
    let mut ranges = Vec::new();
    let mut start = 0u32;
    loop {
        let end = start.saturating_add(max).min(height);
        ranges.push((start, end));
        if end == height { break; }
        start = end - overlap;
    }
    ranges
}

fn duplicate_line(a: &OcrLine, b: &OcrLine) -> bool {
    let intersection = (a.x + a.w).min(b.x + b.w) - a.x.max(b.x);
    let vertical = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    intersection > 0.0 && vertical > 0.0
        && intersection * vertical >= (a.w * a.h).min(b.w * b.h) * 0.6
        && a.text.split_whitespace().collect::<String>() == b.text.split_whitespace().collect::<String>()
}

fn detected_script(text: &str) -> Option<String> {
    let mut scripts = [false; 5];
    for c in text.chars() {
        match c as u32 {
            0x3040..=0x30ff => scripts[1] = true,
            0xac00..=0xd7af | 0x1100..=0x11ff => scripts[2] = true,
            0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af => scripts[0] = true,
            0x0041..=0x005a | 0x0061..=0x007a => scripts[3] = true,
            0x0400..=0x052f => scripts[4] = true,
            _ => {}
        }
    }
    // Han is normal in Japanese and Korean; do not label it as an extra script.
    if scripts[1] || scripts[2] { scripts[0] = false; }
    let names = ["Han", "Japanese", "Korean", "Latin", "Cyrillic"];
    let found: Vec<_> = names.into_iter().zip(scripts).filter_map(|(name, yes)| yes.then_some(name)).collect();
    (!found.is_empty()).then(|| found.join(", "))
}

fn recognize_tile(engine: &OcrEngine, rgba: &[u8], w: u32, h: u32, max: u32, offset_y: u32) -> Result<Vec<OcrLine>, String> {
    let (pixels, bw, bh, scale_x, scale_y, pad) = prepare_ocr_bitmap(rgba, w, h, max);
    let pad_f = pad as f64;
    let buffer = CryptographicBuffer::CreateFromByteArray(&pixels).map_err(win_err)?;
    drop(pixels);
    let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &buffer,
        BitmapPixelFormat::Bgra8,
        bw as i32,
        bh as i32,
        BitmapAlphaMode::Premultiplied,
    )
    .map_err(win_err)?;
    drop(buffer);
    let result = engine
        .RecognizeAsync(&bitmap)
        .map_err(win_err)?
        .get()
        .map_err(win_err)?;
    drop(bitmap);
    let raw_lines = result.Lines().map_err(win_err)?;
    let mut lines = Vec::new();
    for i in 0..raw_lines.Size().map_err(win_err)? {
        let l = raw_lines.GetAt(i).map_err(win_err)?;
        let raw_words = l.Words().map_err(win_err)?;
        let mut words = Vec::new();
        for j in 0..raw_words.Size().map_err(win_err)? {
            let word = raw_words.GetAt(j).map_err(win_err)?;
            let r = word.BoundingRect().map_err(win_err)?;
            let wx = ((r.X as f64 - pad_f) / scale_x).clamp(0.0, w as f64);
            let wy = ((r.Y as f64 - pad_f) / scale_y).clamp(0.0, h as f64);
            let wr = (((r.X as f64 + r.Width as f64) - pad_f) / scale_x).clamp(wx, w as f64);
            let wb = (((r.Y as f64 + r.Height as f64) - pad_f) / scale_y).clamp(wy, h as f64);
            words.push(OcrWord {
                text: word.Text().map_err(win_err)?.to_string(),
                x: wx,
                y: wy + offset_y as f64,
                w: (wr - wx).max(1.0),
                h: (wb - wy).max(1.0),
            });
        }
        if words.is_empty() {
            continue;
        }
        let x = words.iter().map(|v| v.x).fold(f64::INFINITY, f64::min);
        let y = words.iter().map(|v| v.y).fold(f64::INFINITY, f64::min);
        let right = words.iter().map(|v| v.x + v.w).fold(0.0, f64::max);
        let bottom = words.iter().map(|v| v.y + v.h).fold(0.0, f64::max);
        lines.push(OcrLine {
            text: clean_text(&l.Text().map_err(win_err)?.to_string()),
            x,
            y,
            w: right - x,
            h: bottom - y,
            words,
        });
    }
    Ok(lines)
}

const MAX_QR_DIM: u32 = 3840;

fn rgba_luma(rgba: &[u8], idx: usize, invert: bool) -> u8 {
    let a = rgba[idx + 3] as u32;
    let (r, g, b) = if invert {
        // Composite over black before inverting so both light-on-dark and light-on-transparent become dark-on-light.
        (
            rgba[idx] as u32 * a / 255,
            rgba[idx + 1] as u32 * a / 255,
            rgba[idx + 2] as u32 * a / 255,
        )
    } else {
        // Composite over white so dark-on-transparent PNG QR codes keep crisp contrast.
        let bg = 255 * (255 - a);
        (
            (rgba[idx] as u32 * a + bg) / 255,
            (rgba[idx + 1] as u32 * a + bg) / 255,
            (rgba[idx + 2] as u32 * a + bg) / 255,
        )
    };
    let luma = ((r * 299 + g * 587 + b * 114) / 1000) as u8;
    if invert { 255 - luma } else { luma }
}

pub(crate) fn duplicate_qr(a: &OcrQrCode, b: &OcrQrCode) -> bool {
    if a.text != b.text {
        return false;
    }
    let ix = (a.x + a.w).min(b.x + b.w) - a.x.max(b.x);
    let iy = (a.y + a.h).min(b.y + b.h) - a.y.max(b.y);
    if ix > 0.0 && iy > 0.0 {
        let min_area = (a.w * a.h).min(b.w * b.h).max(1.0);
        if ix * iy >= min_area * 0.35 {
            return true;
        }
    }
    let cx_a = a.x + a.w * 0.5;
    let cy_a = a.y + a.h * 0.5;
    let cx_b = b.x + b.w * 0.5;
    let cy_b = b.y + b.h * 0.5;
    let tol = a.w.max(a.h).max(b.w).max(b.h) * 0.35;
    (cx_a - cx_b).abs() <= tol && (cy_a - cy_b).abs() <= tol
}

fn decode_qr_pass(
    rgba: &[u8],
    w: u32,
    h: u32,
    offset_y: u32,
    scale: f64,
    pad: usize,
    invert: bool,
    out: &mut Vec<OcrQrCode>,
) {
    let dw = ((w as f64 * scale).round() as usize).max(1);
    let dh = ((h as f64 * scale).round() as usize).max(1);
    let bw = dw + pad * 2;
    let bh = dh + pad * 2;
    let scale_x = dw as f64 / w as f64;
    let scale_y = dh as f64 / h as f64;
    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(bw, bh, |x, y| {
        if x < pad || y < pad || x >= pad + dw || y >= pad + dh {
            return 255;
        }
        let sx = (((x - pad) as f64) / scale_x).floor() as u32;
        let sy = (((y - pad) as f64) / scale_y).floor() as u32;
        let idx = ((sy.min(h - 1) * w + sx.min(w - 1)) * 4) as usize;
        rgba_luma(rgba, idx, invert)
    });
    for grid in prepared.detect_grids() {
        let Ok((_, text)) = grid.decode() else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = 0.0f64;
        let mut max_y = 0.0f64;
        for pt in grid.bounds {
            let ox = ((pt.x as f64 - pad as f64) / scale_x).clamp(0.0, w as f64);
            let oy = ((pt.y as f64 - pad as f64) / scale_y).clamp(0.0, h as f64);
            min_x = min_x.min(ox);
            min_y = min_y.min(oy);
            max_x = max_x.max(ox);
            max_y = max_y.max(oy);
        }
        let qr = OcrQrCode {
            text,
            x: min_x,
            y: min_y + offset_y as f64,
            w: (max_x - min_x).max(1.0),
            h: (max_y - min_y).max(1.0),
        };
        if !out.iter().any(|existing| duplicate_qr(existing, &qr)) {
            out.push(qr);
        }
    }
}

/// Detect and decode QR codes offline from an RGBA image buffer.
/// Handles tightly cropped codes (quiet-zone padding), dark-mode/inverted codes,
/// alpha transparency, small codes (2x upscale fallback), and very tall images (tiling).
pub fn detect_qr_codes(rgba: &[u8], w: u32, h: u32) -> Vec<OcrQrCode> {
    if valid_image(rgba, w, h).is_err() {
        return Vec::new();
    }
    let mut found = Vec::new();
    let stride = w as usize * 4;
    for (start, end) in tile_ranges(h, MAX_QR_DIM) {
        let th = end - start;
        let tile = &rgba[start as usize * stride..end as usize * stride];
        let base_scale = if w > MAX_QR_DIM {
            MAX_QR_DIM as f64 / w as f64
        } else {
            1.0
        };
        let before = found.len();
        decode_qr_pass(tile, w, th, start, base_scale, 16, false, &mut found);
        decode_qr_pass(tile, w, th, start, base_scale, 16, true, &mut found);
        // Upscale fallback helps small or dense screen-captured QR codes.
        if found.len() == before && w.max(th) <= 1000 {
            decode_qr_pass(tile, w, th, start, 2.0, 24, false, &mut found);
            if found.len() == before {
                decode_qr_pass(tile, w, th, start, 2.0, 24, true, &mut found);
            }
        }
    }
    found.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    found
}

pub(crate) fn merge_qr_text(base: &str, qr_codes: &[OcrQrCode]) -> String {
    let mut out = base.to_string();
    let mut seen: Vec<&str> = Vec::new();
    for qr in qr_codes {
        let trimmed = qr.text.trim();
        if trimmed.is_empty() || seen.contains(&trimmed) || out.contains(trimmed) {
            continue;
        }
        seen.push(trimmed);
        if !out.trim().is_empty() {
            out.push('\n');
        }
        out.push_str(trimmed);
    }
    out
}

pub fn safe_http_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let url = reqwest::Url::parse(trimmed).ok()?;
    if matches!(url.scheme(), "http" | "https") && url.has_host() {
        Some(url.to_string())
    } else {
        None
    }
}

pub fn first_safe_qr_url(qr_codes: &[OcrQrCode]) -> Option<String> {
    qr_codes.iter().find_map(|qr| safe_http_url(&qr.text))
}

fn windows_ocr(rgba: Arc<Vec<u8>>, w: u32, h: u32, lang: &str) -> Result<OcrResponse, String> {
    let qr_codes = detect_qr_codes(&rgba, w, h);
    let win_res = (|| -> Result<(String, Vec<OcrLine>), String> {
        let _com = WinRtComGuard::new()?;
        let engine = if lang.is_empty() || lang == "auto" {
            OcrEngine::TryCreateFromUserProfileLanguages()
        } else {
            let l = Language::CreateLanguage(&HSTRING::from(lang))
                .map_err(|_| "OCR 语言标签无效".to_string())?;
            OcrEngine::TryCreateFromLanguage(&l)
        }
        .map_err(|_| "OCR_LANGUAGE_UNAVAILABLE: Windows OCR 语言不可用，请在 Windows 设置 → 时间和语言 → 语言和区域中安装对应语言的光学字符识别功能 (ms-settings:regionlanguage)".to_string())?;
        let max = OcrEngine::MaxImageDimension().map_err(win_err)?;
        let mut lines: Vec<OcrLine> = Vec::new();
        for (start, end) in tile_ranges(h, max) {
            let stride = w as usize * 4;
            let tile = &rgba[start as usize * stride..end as usize * stride];
            for line in recognize_tile(&engine, tile, w, end - start, max, start)? {
                if !lines.iter().any(|existing| duplicate_line(existing, &line)) {
                    lines.push(line);
                }
            }
        }
        lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
        let tag = engine
            .RecognizerLanguage()
            .and_then(|l| l.LanguageTag())
            .map_err(win_err)?
            .to_string();
        Ok((tag, lines))
    })();

    let (engine_name, lang_tag, lines) = match win_res {
        Ok((tag, lines)) => ("windows".to_string(), tag, lines),
        Err(_) if !qr_codes.is_empty() => ("qr".to_string(), String::new(), Vec::new()),
        Err(err) => return Err(err),
    };

    let ocr_text = lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let full_text = merge_qr_text(&ocr_text, &qr_codes);
    let blocks = group_lines(&lines);
    let detected_script = detected_script(&full_text);
    let language_tip = if full_text.trim().is_empty() && qr_codes.is_empty() {
        Some("未识别到文字或二维码。请检查图片清晰度及所选 OCR 语言；可在 Windows 设置 → 时间和语言 → 语言和区域中安装对应语言的光学字符识别功能 (ms-settings:regionlanguage)".into())
    } else {
        None
    };
    Ok(OcrResponse {
        engine: engine_name,
        lang: lang_tag,
        full_text,
        lines,
        blocks,
        qr_codes,
        has_boxes: true,
        detected_script,
        language_tip,
    })
}

fn vision_endpoint(base: &str) -> Result<(String, bool), String> {
    let url = crate::ai::endpoint(base, "chat/completions")?;
    Ok((url.to_string(), crate::ai::is_loopback(&url)))
}

fn vision_settings(cfg: &Config, test: bool) -> Result<(String, bool, &str, &str), String> {
    let (base, key) = if test || cfg.ocr_ai_provider.is_empty() {
        (&cfg.vision_api_base, &cfg.vision_api_key)
    } else {
        let service = cfg
            .ai_providers
            .iter()
            .find(|p| p.id == cfg.ocr_ai_provider)
            .ok_or("所选视觉 AI 服务已移除，请重新配置")?;
        (&service.base_url, &service.api_key)
    };
    let (url, local) = vision_endpoint(base)?;
    let model = cfg.vision_api_model.trim();
    if model.is_empty() {
        return Err("请配置视觉 API 模型".into());
    }
    Ok((url, local, key.trim(), model))
}

pub fn vision_ready(cfg: &Config) -> bool {
    vision_settings(cfg, false).is_ok()
}

async fn vision(
    cfg: &Config,
    rgba: Arc<Vec<u8>>,
    w: u32,
    h: u32,
    to: Option<&str>,
    test: bool,
) -> Result<String, String> {
    let (url, local, key, model) = vision_settings(cfg, test)?;
    let data = tauri::async_runtime::spawn_blocking(move || {
        let png = icons::encode_png(w, h, &rgba).ok_or("图片编码失败")?;
        drop(rgba);
        Ok::<_, &str>(icons::data_url(&png))
    }).await.map_err(|_| "图片编码失败")??;
    let prompt = if test {
        "This is a connectivity test with a blank image. Reply with the single word OK.".into()
    } else if let Some(to) = to.filter(|s| !s.trim().is_empty()) {
        let language = if to == "auto" {
            "English if the image contains Chinese, Japanese or Korean text, otherwise Simplified Chinese"
        } else {
            to.trim()
        };
        format!("Translate the text in this image into {language}. Preserve layout, code and formulas where possible. Return only the translation.")
    } else {
        "Transcribe all text in this image accurately, preserving layout, code and formulas where possible. Return only the transcription.".into()
    };
    let mut request = http::ai_client(30, local)?.post(url);
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let mut payload = json!({
        "model": model,
        "messages": [{"role":"user", "content":[
            {"type":"text", "text":prompt}, {"type":"image_url", "image_url":{"url":null}}
        ]}],
        "max_tokens": 4096
    });
    payload["messages"][0]["content"][1]["image_url"]["url"] = serde_json::Value::String(data);
    let request = request.json(&payload);
    drop(payload);
    let resp = request.send().await.map_err(|e| if e.is_timeout() { "视觉 API 请求超时" } else { "视觉 API 连接失败" }.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("视觉 API 返回 HTTP {status}"));
    }
    let body = http::read_text_limited(resp, http::MAX_API_BODY_BYTES).await?;
    vision_response(&body)
}
fn vision_response(body: &str) -> Result<String, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "视觉 API 响应无效".to_string())?;
    if v["choices"][0]["finish_reason"].as_str() == Some("length") {
        return Err("视觉 API 返回内容被截断，请重试或使用更小的图片".into());
    }
    v["choices"][0]["message"]["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "视觉 API 未返回文字".into())
}

pub async fn recognize(
    cfg: Config,
    rgba: Arc<Vec<u8>>,
    width: u32,
    height: u32,
    engine: String,
    lang: String,
    vision_translate_to: Option<String>,
) -> Result<OcrResponse, String> {
    valid_image(&rgba, width, height)?;
    match engine.as_str() {
        "windows" => {
            tauri::async_runtime::spawn_blocking(move || windows_ocr(rgba, width, height, &lang))
                .await
                .map_err(|_| "OCR 任务失败".to_string())?
        }
        "vision_api" => {
            let qr_task = if vision_translate_to.is_none() {
                let qr_rgba = Arc::clone(&rgba);
                Some(tauri::async_runtime::spawn_blocking(move || {
                    detect_qr_codes(&qr_rgba, width, height)
                }))
            } else {
                None
            };
            let vision_res = vision(
                &cfg,
                rgba,
                width,
                height,
                vision_translate_to.as_deref(),
                false,
            )
            .await;
            let qr_codes = match qr_task {
                Some(handle) => handle.await.unwrap_or_default(),
                None => Vec::new(),
            };
            match vision_res {
                Ok(text) => {
                    let full_text = if vision_translate_to.is_none() {
                        merge_qr_text(&text, &qr_codes)
                    } else {
                        text
                    };
                    Ok(OcrResponse {
                        detected_script: detected_script(&full_text),
                        language_tip: None,
                        engine,
                        lang,
                        full_text,
                        lines: vec![],
                        blocks: vec![],
                        qr_codes,
                        has_boxes: false,
                    })
                }
                Err(_) if !qr_codes.is_empty() => {
                    let full_text = merge_qr_text("", &qr_codes);
                    Ok(OcrResponse {
                        detected_script: detected_script(&full_text),
                        language_tip: None,
                        engine: "qr".into(),
                        lang,
                        full_text,
                        lines: vec![],
                        blocks: vec![],
                        qr_codes,
                        has_boxes: false,
                    })
                }
                Err(err) => Err(err),
            }
        }
        _ => Err("未知 OCR 引擎".into()),
    }
}
pub async fn vision_test(cfg: Config) -> Result<(), String> {
    // A generated one-pixel image; never a user's pin or capture.
    vision(&cfg, Arc::new(vec![255; 4]), 1, 1, None, true)
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(text: &str, x: f64, y: f64, w: f64, h: f64) -> OcrLine {
        OcrLine {
            text: text.into(),
            x,
            y,
            w,
            h,
            words: vec![],
        }
    }
    #[test]
    fn tiles_cover_long_image_and_deduplicate_overlapping_lines() {
        let ranges = tile_ranges(5200, 2600);
        assert_eq!(ranges.first(), Some(&(0, 2600)));
        assert_eq!(ranges.last().unwrap().1, 5200);
        assert!(ranges.windows(2).all(|pair| pair[0].1 > pair[1].0));
        assert!(ranges.iter().all(|(start, end)| end - start <= 2600));
        assert!(duplicate_line(&line("hello world", 5., 2400., 80., 20.), &line("hello  world", 6., 2401., 80., 20.)));
        assert!(!duplicate_line(&line("hello", 5., 2400., 80., 20.), &line("hello", 5., 2430., 80., 20.)));
        assert!(!duplicate_line(&line("hello", 5., 2400., 80., 20.), &line("other", 5., 2400., 80., 20.)));
    }

    #[test]
    fn script_detection_handles_mixed_text() {
        assert_eq!(detected_script("中文 and English"), Some("Han, Latin".into()));
        assert_eq!(detected_script("日本語かな"), Some("Japanese".into()));
        assert_eq!(detected_script("한국어 test"), Some("Korean, Latin".into()));
        assert_eq!(detected_script("123 !"), None);
    }

    #[test]
    fn grouping_columns_and_headings() {
        let b = group_lines(&[
            line("Title", 0., 0., 90., 25.),
            line("First", 0., 40., 70., 10.),
            line("Other", 150., 40., 70., 10.),
            line("line", 0., 52., 70., 10.),
            line("column", 150., 52., 70., 10.),
        ]);
        assert_eq!(b.len(), 3);
        assert_eq!(b[1].text, "First line");
        assert_eq!(b[2].text, "Other column");
    }
    #[test]
    fn chinese_spaces_and_join() {
        assert_eq!(clean_text("中  文 hello world"), "中文 hello world");
        assert_eq!(clean_text("你 好 ， 世 界 ！"), "你好，世界！");
        assert_eq!(clean_text("使 用 API ， 很 方 便 （ 测 试 ）"), "使用 API，很方便（测试）");
        assert_eq!(join_text("中文", "翻译"), "中文翻译");
        assert_eq!(join_text("你好，", "world"), "你好，world");
    }
    #[test]
    fn shared_vision_uses_selected_service_and_separate_model() {
        let mut cfg = Config {
            vision_api_model: "vision".into(),
            vision_api_base: "https://example.com/v1".into(),
            vision_api_key: "independent".into(),
            ocr_ai_provider: "local".into(),
            ..Default::default()
        };
        assert!(!vision_ready(&cfg));
        cfg.ai_providers.push(crate::config::AiProvider {
            id: "local".into(), base_url: "http://127.0.0.1:3425/v1".into(), ..Default::default()
        });
        assert!(vision_ready(&cfg));
        let (url, local, key, model) = vision_settings(&cfg, false).unwrap();
        assert!(local && key.is_empty() && model == "vision");
        assert_eq!(url, "http://127.0.0.1:3425/v1/chat/completions");
        assert_eq!(vision_settings(&cfg, true).unwrap().2, "independent");
        cfg.vision_api_model.clear();
        assert!(!vision_ready(&cfg));
    }

    #[test]
    fn anonymous_https_vision_is_ready_but_unsafe_urls_are_rejected() {
        let mut cfg = Config {
            vision_api_model: "vision".into(),
            vision_api_base: "https://example.com/v1".into(),
            vision_api_key: String::new(),
            ..Default::default()
        };
        assert!(vision_ready(&cfg));
        assert_eq!(vision_settings(&cfg, false).unwrap().2, "");
        cfg.vision_api_base = "http://example.com/v1".into();
        assert!(!vision_ready(&cfg));
        cfg.vision_api_base = "https://user@example.com/v1".into();
        assert!(!vision_ready(&cfg));
    }

    #[test]
    fn image_and_url_validation() {
        assert!(valid_image(&[0; 4], 1, 1).is_ok());
        assert!(valid_image(&[0; 3], 1, 1).is_err());
        assert!(vision_endpoint("https://example.com/v1")
            .unwrap().0
            .ends_with("/v1/chat/completions"));
        assert!(vision_endpoint("http://127.0.0.1:1234/v1").is_ok());
        assert!(vision_endpoint("http://example.com/v1").is_err());
        assert!(vision_endpoint("https://key@example.com").is_err());
    }
    #[test]
    fn vision_rejects_truncated_response() {
        assert!(vision_response(
            r#"{"choices":[{"finish_reason":"length","message":{"content":"partial"}}]}"#
        )
        .is_err());
        assert_eq!(
            vision_response(r#"{"choices":[{"finish_reason":"stop","message":{"content":"OK"}}]}"#)
                .unwrap(),
            "OK"
        );
    }
    #[test]
    fn pixel_conversion_and_scale() {
        // Verify premultiplied alpha + BGRA channel conversion with no padding (max_dim = 1).
        let (px, bw, bh, sx, sy, pad) = prepare_ocr_bitmap(&[100, 50, 200, 128], 1, 1, 1);
        assert_eq!((bw, bh, sx, sy, pad), (1, 1, 1.0, 1.0, 0));
        assert_eq!(px, vec![100, 25, 50, 128]);

        // Oversized long screenshot (e.g. 5200px tall > 2600px max) must downscale within bounds.
        let tall = vec![200u8; 400 * 5200 * 4];
        let (buf, bw, bh, sx, sy, pad) = prepare_ocr_bitmap(&tall, 400, 5200, 2600);
        assert_eq!((bw, bh, pad), (200, 2600, 0));
        assert_eq!(buf.len(), (bw * bh * 4) as usize);
        assert!((sx - 0.5).abs() < 1e-6 && (sy - 0.5).abs() < 1e-6);

        // Small tight crop must upscale 2x with 12px edge-replicated border.
        let small = vec![10u8; 80 * 30 * 4];
        let (sbuf, sbw, sbh, ssx, ssy, spad) = prepare_ocr_bitmap(&small, 80, 30, 2600);
        assert_eq!((sbw, sbh, spad), (80 * 2 + 24, 30 * 2 + 24, 12));
        assert_eq!(sbuf.len(), (sbw * sbh * 4) as usize);
        assert_eq!((ssx, ssy), (2.0, 2.0));
    }
    #[test]
    fn vision_test_uses_synthetic_image_and_rejects_redirect() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
                if let Some(pos) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let header = String::from_utf8_lossy(&request[..pos]);
                    let len = header
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .and_then(|v| v.parse::<usize>().ok())
                        })
                        .unwrap();
                    if request.len() >= pos + 4 + len {
                        break;
                    }
                }
            }
            let text = String::from_utf8(request).unwrap();
            assert!(text.contains("data:image/png;base64,"));
            write!(stream, "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let cfg = Config {
            vision_api_base: format!("http://{address}/v1"),
            vision_api_key: "synthetic-test-key".into(),
            vision_api_model: "synthetic-test-model".into(),
            ..Default::default()
        };
        let error = tauri::async_runtime::block_on(vision_test(cfg)).unwrap_err();
        assert!(error.contains("302"));
        assert!(!error.contains("synthetic-test-key"));
        server.join().unwrap();
    }
    fn render_qr_rgba(
        content: &str,
        module_px: u32,
        margin_modules: u32,
        dark: [u8; 4],
        light: [u8; 4],
    ) -> (Vec<u8>, u32, u32) {
        let code = qrcode::QrCode::new(content.as_bytes()).unwrap();
        let side = code.width() as u32;
        let total = (side + margin_modules * 2) * module_px;
        let mut rgba = vec![0u8; (total * total * 4) as usize];
        for y in 0..total {
            for x in 0..total {
                let mx = x / module_px;
                let my = y / module_px;
                let is_dark = mx >= margin_modules
                    && my >= margin_modules
                    && mx < margin_modules + side
                    && my < margin_modules + side
                    && code[((mx - margin_modules) as usize, (my - margin_modules) as usize)]
                        == qrcode::Color::Dark;
                let color = if is_dark { dark } else { light };
                let i = ((y * total + x) * 4) as usize;
                rgba[i..i + 4].copy_from_slice(&color);
            }
        }
        (rgba, total, total)
    }

    #[test]
    fn qr_detection_handles_standard_tight_inverted_transparent_and_utf8() {
        let cases = [
            ("https://example.com/pipe?q=1", 4, 2, [0, 0, 0, 255], [255, 255, 255, 255]),
            // Tightly cropped (no quiet zone)
            ("https://tight.example.org/qr", 4, 0, [0, 0, 0, 255], [255, 255, 255, 255]),
            // Dark-mode inverted QR code (light modules on dark background)
            ("dark-mode-qr-payload", 4, 2, [245, 245, 245, 255], [20, 20, 24, 255]),
            // Dark modules on transparent PNG background
            ("transparent-png-qr", 4, 2, [0, 0, 0, 255], [0, 0, 0, 0]),
            // Light modules on transparent PNG background
            ("white-on-transparent-qr", 4, 2, [255, 255, 255, 255], [0, 0, 0, 0]),
            // Chinese UTF-8 content
            ("你好，二维码 OCR 测试！", 4, 2, [10, 10, 10, 255], [250, 250, 250, 255]),
            // Small module size (triggers 2x upscale fallback if needed)
            ("https://small.example.com", 2, 1, [0, 0, 0, 255], [255, 255, 255, 255]),
        ];
        for (payload, module_px, margin, dark, light) in cases {
            let (rgba, w, h) = render_qr_rgba(payload, module_px, margin, dark, light);
            let found = detect_qr_codes(&rgba, w, h);
            assert_eq!(
                found.len(),
                1,
                "expected 1 QR for payload={payload:?} (module={module_px}, margin={margin}), got {found:?}"
            );
            assert_eq!(found[0].text, payload);
            assert!(found[0].w > 10.0 && found[0].h > 10.0);
            assert!(found[0].x >= 0.0 && found[0].y >= 0.0);
            assert!(found[0].x + found[0].w <= w as f64 + 0.5);
            assert!(found[0].y + found[0].h <= h as f64 + 0.5);
        }
    }

    #[test]
    fn qr_detection_finds_multiple_codes_and_validates_urls() {
        let (a, aw, ah) = render_qr_rgba("https://first.example.com", 4, 3, [0, 0, 0, 255], [255, 255, 255, 255]);
        let (b, bw, bh) = render_qr_rgba("plain-code-2", 4, 3, [0, 0, 0, 255], [255, 255, 255, 255]);
        let gap = 24u32;
        let w = aw + gap + bw;
        let h = ah.max(bh);
        let mut canvas = vec![255u8; (w * h * 4) as usize];
        for y in 0..ah {
            for x in 0..aw {
                let s = ((y * aw + x) * 4) as usize;
                let d = ((y * w + x) * 4) as usize;
                canvas[d..d + 4].copy_from_slice(&a[s..s + 4]);
            }
        }
        for y in 0..bh {
            for x in 0..bw {
                let s = ((y * bw + x) * 4) as usize;
                let d = ((y * w + (aw + gap + x)) * 4) as usize;
                canvas[d..d + 4].copy_from_slice(&b[s..s + 4]);
            }
        }
        let found = detect_qr_codes(&canvas, w, h);
        let texts: Vec<&str> = found.iter().map(|q| q.text.as_str()).collect();
        assert_eq!(texts, vec!["https://first.example.com", "plain-code-2"]);
        assert_eq!(first_safe_qr_url(&found).as_deref(), Some("https://first.example.com/"));
        assert_eq!(safe_http_url("http://example.com/a").as_deref(), Some("http://example.com/a"));
        assert_eq!(safe_http_url("file:///C:/Windows/cmd.exe"), None);
        assert_eq!(safe_http_url("javascript:alert(1)"), None);
        assert_eq!(safe_http_url("not a url"), None);
        assert_eq!(
            merge_qr_text("扫码访问", &found),
            "扫码访问\nhttps://first.example.com\nplain-code-2"
        );
        // Existing content is not duplicated.
        assert_eq!(
            merge_qr_text("https://first.example.com", &found),
            "https://first.example.com\nplain-code-2"
        );
    }

    #[test]
    fn desktop_windows_ocr_synthetic_bitmap() {
        let languages =
            languages().expect("WinRT OCR activation must work in an unpackaged desktop process");
        if let Some(language) = languages.first() {
            let image = vec![255; 64 * 32 * 4];
            let result = windows_ocr(Arc::new(image), 64, 32, &language.tag)
                .expect("recognize a generated blank bitmap");
            assert_eq!(result.engine, "windows");
            assert!(result.has_boxes);
            assert!(result.full_text.trim().is_empty());
            assert!(result.qr_codes.is_empty());

            // Verify windows_ocr also decodes a QR code even when there is no text.
            let (qr_img, qw, qh) = render_qr_rgba(
                "https://pipe.example.com/qr-ocr",
                4,
                3,
                [0, 0, 0, 255],
                [255, 255, 255, 255],
            );
            let qr_res = windows_ocr(Arc::new(qr_img), qw, qh, &language.tag)
                .expect("recognize a generated QR bitmap");
            assert_eq!(qr_res.qr_codes.len(), 1);
            assert_eq!(qr_res.qr_codes[0].text, "https://pipe.example.com/qr-ocr");
            assert!(qr_res.full_text.contains("https://pipe.example.com/qr-ocr"));
            assert!(qr_res.language_tip.is_none());
        } else {
            eprintln!("No Windows OCR language installed; recognition test skipped");
        }
    }
}
