//! Clipboard history: watcher, storage (SQLite), thumbnails and write-back.
use crate::{config, db, icons, input, paths};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::{
    borrow::Cow,
    ffi::c_void,
    path::{Path, PathBuf},
    sync::atomic::{AtomicI64, Ordering},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use windows::core::w;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_DIM: usize = 8192;
const MAX_IMAGE_RGBA_BYTES: usize = 64 * 1024 * 1024;
// Cover ~312x96 CSS px list/grid thumbnails cleanly up to ~2.3x HiDPI without upscaling.
const THUMB_TARGET_W: usize = 720;
const THUMB_TARGET_H: usize = 240;
const THUMB_MAX_LONG_SIDE: usize = 2400;
const PREVIEW_CHARS: usize = 5000;

static SUPPRESS_UNTIL: AtomicI64 = AtomicI64::new(0);

/// Temporarily suppresses clipboard history capture (e.g. during snippet auto-expansion).
pub fn suppress_for_ms(ms: i64) {
    SUPPRESS_UNTIL.store(paths::now_ms().saturating_add(ms), Ordering::SeqCst);
}

#[derive(Serialize, Clone, Debug)]
pub struct Clip {
    pub id: i64,
    /// "text" | "image" | "files"
    pub kind: String,
    /// text, PNG path for images, newline separated paths for files
    pub content: String,
    pub source: Option<String>,
    pub created_at: i64,
    pub pinned: bool,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ClipStats {
    pub total: u64,
    pub pinned: u64,
    pub image_count: u64,
    pub disk_bytes: u64,
}

pub fn start_watcher(app: AppHandle) {
    // Periodic cleanup thread: runs once on startup and every hour afterwards.
    let app_clean = app.clone();
    thread::spawn(move || loop {
        if let Ok(removed) = cleanup_now() {
            if removed > 0 {
                let _ = app_clean.emit("clipboard-changed", ());
            }
        }
        thread::sleep(Duration::from_secs(3600));
    });

    thread::spawn(move || {
        let mut last = unsafe { GetClipboardSequenceNumber() };
        let exclude =
            unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
        let can_history =
            unsafe { RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")) };
        loop {
            thread::sleep(Duration::from_millis(350));
            let seq = unsafe { GetClipboardSequenceNumber() };
            if seq == last {
                continue;
            }
            last = seq;
            if paths::now_ms() < SUPPRESS_UNTIL.load(Ordering::SeqCst) {
                continue;
            }
            if !config::get().clipboard_enabled {
                continue;
            }
            thread::sleep(Duration::from_millis(60));
            // Password managers mark sensitive content with these formats.
            if exclude != 0 && unsafe { IsClipboardFormatAvailable(exclude) }.is_ok() {
                continue;
            }
            if can_history != 0 && is_history_disallowed(can_history) {
                continue;
            }
            match capture() {
                Ok(true) => {
                    let _ = app.emit("clipboard-changed", ());
                }
                Ok(false) => {}
                Err(e) => eprintln!("clipboard capture failed: {e}"),
            }
        }
    });
}

fn is_history_disallowed(fmt: u32) -> bool {
    unsafe {
        if IsClipboardFormatAvailable(fmt).is_err() || !open_clipboard() {
            return false;
        }
        let mut disallowed = false;
        if let Ok(h) = GetClipboardData(fmt) {
            let hg = HGLOBAL(h.0);
            if GlobalSize(hg) >= 4 {
                let ptr = GlobalLock(hg) as *const u32;
                if !ptr.is_null() {
                    disallowed = ptr.read_unaligned() == 0;
                    let _ = GlobalUnlock(hg);
                }
            }
        }
        let _ = CloseClipboard();
        disallowed
    }
}

/// Checks Win32 CF_UNICODETEXT byte length before allocating text on the Rust heap.
fn clipboard_unicode_bytes() -> Option<usize> {
    unsafe {
        IsClipboardFormatAvailable(CF_UNICODETEXT).ok()?;
        if !open_clipboard() {
            return None;
        }
        let size = GetClipboardData(CF_UNICODETEXT)
            .ok()
            .map(|h| GlobalSize(HGLOBAL(h.0)));
        let _ = CloseClipboard();
        size
    }
}

/// Safely reads clipboard text only when its size is within `max_utf8_bytes`.
pub fn read_text_bounded(max_utf8_bytes: usize) -> Option<String> {
    if let Some(utf16_bytes) = clipboard_unicode_bytes() {
        // UTF-16LE is ~2 bytes/char; reject obviously oversized buffers before copying.
        if utf16_bytes > max_utf8_bytes.saturating_mul(2) {
            return None;
        }
    }
    let text = arboard::Clipboard::new().ok()?.get_text().ok()?;
    (text.len() <= max_utf8_bytes).then_some(text)
}

fn thumb_path(img_path: &str) -> PathBuf {
    Path::new(img_path).with_extension("thumb2.png")
}

fn remove_image_files(img_path: &str) {
    let _ = std::fs::remove_file(img_path);
    let _ = std::fs::remove_file(thumb_path(img_path));
    // Clean legacy v1 (160px) thumbnails if deleted before startup orphan cleanup runs.
    let _ = std::fs::remove_file(Path::new(img_path).with_extension("thumb.png"));
}

/// Computes target thumbnail dimensions that cover the HiDPI preview box without upscaling.
/// Returns `None` when the original image should be used directly.
fn thumb_dimensions(w: usize, h: usize) -> Option<(usize, usize)> {
    if w == 0 || h == 0 {
        return None;
    }
    let scale_cover = (THUMB_TARGET_W as f64 / w as f64).max(THUMB_TARGET_H as f64 / h as f64);
    let scale_cap = THUMB_MAX_LONG_SIDE as f64 / w.max(h) as f64;
    let scale = scale_cover.min(1.0).min(scale_cap);
    if scale >= 0.9 {
        return None;
    }
    let tw = ((w as f64 * scale).round() as usize).clamp(1, w);
    let th = ((h as f64 * scale).round() as usize).clamp(1, h);
    if tw == w && th == h {
        return None;
    }
    Some((tw, th))
}

fn catmull_rom(x: f32) -> f32 {
    let x = x.abs();
    if x < 1.0 {
        (1.5 * x - 2.5) * x * x + 1.0
    } else if x < 2.0 {
        ((-0.5 * x + 2.5) * x - 4.0) * x + 2.0
    } else {
        0.0
    }
}

struct TapRow {
    start: usize,
    weights: Vec<f32>,
}

fn build_taps(src_len: usize, dst_len: usize) -> Vec<TapRow> {
    let ratio = src_len as f64 / dst_len as f64;
    let scale = ratio.max(1.0);
    let support = 2.0 * scale;
    let mut rows = Vec::with_capacity(dst_len);
    for dst in 0..dst_len {
        let center = (dst as f64 + 0.5) * ratio - 0.5;
        let left = (center - support).floor().max(0.0) as usize;
        let right = (center + support)
            .ceil()
            .min((src_len - 1) as f64)
            .max(left as f64) as usize;
        let mut weights = Vec::with_capacity(right - left + 1);
        let mut sum = 0.0f32;
        for s in left..=right {
            let w = catmull_rom(((s as f64 - center) / scale) as f32);
            weights.push(w);
            sum += w;
        }
        if sum.abs() > 1e-6 {
            for w in &mut weights {
                *w /= sum;
            }
        } else {
            let mid = weights.len() / 2;
            weights.fill(0.0);
            weights[mid] = 1.0;
        }
        rows.push(TapRow { start: left, weights });
    }
    rows
}

/// High-quality separable Catmull-Rom downscaler with premultiplied alpha.
fn downscale_rgba(w: usize, h: usize, rgba: &[u8], tw: usize, th: usize) -> Vec<u8> {
    if w == tw && h == th {
        return rgba.to_vec();
    }
    let x_taps = build_taps(w, tw);
    let y_taps = build_taps(h, th);
    let opaque = rgba.chunks_exact(4).all(|p| p[3] == 255);

    // Pass 1: horizontal (w x h -> tw x h) in premultiplied float space.
    let mut tmp = vec![[0.0f32; 4]; tw * h];
    for y in 0..h {
        let src_row = y * w * 4;
        let dst_row = y * tw;
        for (tx, tap) in x_taps.iter().enumerate() {
            let mut acc = [0.0f32; 4];
            for (i, &wt) in tap.weights.iter().enumerate() {
                if wt == 0.0 {
                    continue;
                }
                let o = src_row + (tap.start + i) * 4;
                if opaque {
                    acc[0] += rgba[o] as f32 * wt;
                    acc[1] += rgba[o + 1] as f32 * wt;
                    acc[2] += rgba[o + 2] as f32 * wt;
                } else {
                    let a = rgba[o + 3] as f32;
                    let af = a * (1.0 / 255.0);
                    acc[0] += rgba[o] as f32 * af * wt;
                    acc[1] += rgba[o + 1] as f32 * af * wt;
                    acc[2] += rgba[o + 2] as f32 * af * wt;
                    acc[3] += a * wt;
                }
            }
            if opaque {
                acc[3] = 255.0;
            }
            tmp[dst_row + tx] = acc;
        }
    }

    // Pass 2: vertical (tw x h -> tw x th).
    let mut out = vec![0u8; tw * th * 4];
    for (ty, tap) in y_taps.iter().enumerate() {
        let dst_row = ty * tw * 4;
        for tx in 0..tw {
            let mut acc = [0.0f32; 4];
            for (i, &wt) in tap.weights.iter().enumerate() {
                if wt == 0.0 {
                    continue;
                }
                let p = tmp[(tap.start + i) * tw + tx];
                acc[0] += p[0] * wt;
                acc[1] += p[1] * wt;
                acc[2] += p[2] * wt;
                if !opaque {
                    acc[3] += p[3] * wt;
                }
            }
            let dst = dst_row + tx * 4;
            if opaque {
                out[dst] = acc[0].clamp(0.0, 255.0).round() as u8;
                out[dst + 1] = acc[1].clamp(0.0, 255.0).round() as u8;
                out[dst + 2] = acc[2].clamp(0.0, 255.0).round() as u8;
                out[dst + 3] = 255;
            } else {
                let a = acc[3].clamp(0.0, 255.0);
                if a <= 0.5 {
                    out[dst..dst + 4].copy_from_slice(&[0, 0, 0, 0]);
                } else {
                    let inv = 255.0 / a;
                    out[dst] = (acc[0] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 1] = (acc[1] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 2] = (acc[2] * inv).clamp(0.0, 255.0).round() as u8;
                    out[dst + 3] = a.round() as u8;
                }
            }
        }
    }
    out
}

fn md5_hex(prefix: &str, s: &str) -> String {
    format!("{prefix}{:x}", md5::compute(s.as_bytes()))
}

fn md5_image_hex(w: usize, h: usize, rgba: &[u8]) -> String {
    let mut ctx = md5::Context::new();
    ctx.consume((w as u64).to_le_bytes());
    ctx.consume((h as u64).to_le_bytes());
    ctx.consume(rgba);
    format!("i{:x}", ctx.compute())
}

fn capture() -> Result<bool, String> {
    let source = input::foreground_process_name();
    if let Some(files) = read_file_list() {
        if !files.is_empty() {
            let content = files.join("\n");
            let hash = md5_hex("f", &content);
            return store("files", &content, &hash, source, None, None);
        }
    }
    if let Some(utf16_bytes) = clipboard_unicode_bytes() {
        if utf16_bytes > MAX_TEXT_BYTES.saturating_mul(2) {
            return Ok(false);
        }
    }
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    if let Ok(text) = cb.get_text() {
        if !text.trim().is_empty() {
            if text.len() > MAX_TEXT_BYTES {
                return Ok(false);
            }
            let hash = md5_hex("t", &text);
            return store("text", &text, &hash, source, None, None);
        }
    }
    if let Ok(img) = cb.get_image() {
        let expected = img
            .width
            .checked_mul(img.height)
            .and_then(|n| n.checked_mul(4));
        let Some(rgba_len) = expected else {
            return Ok(false);
        };
        if img.width == 0
            || img.height == 0
            || img.width > MAX_IMAGE_DIM
            || img.height > MAX_IMAGE_DIM
            || rgba_len > MAX_IMAGE_RGBA_BYTES
            || img.bytes.len() < rgba_len
        {
            return Ok(false);
        }
        let rgba = &img.bytes[..rgba_len];
        let hash = md5_image_hex(img.width, img.height, rgba);
        let path = paths::sub("clips").join(format!("{hash}.png"));
        if !path.exists() {
            let png = icons::encode_png(img.width as u32, img.height as u32, rgba)
                .ok_or("图片编码失败")?;
            std::fs::write(&path, png).map_err(|e| e.to_string())?;
        }
        if let Some((tw, th)) = thumb_dimensions(img.width, img.height) {
            let tp = thumb_path(&path.to_string_lossy());
            if !tp.exists() {
                let t_rgba = downscale_rgba(img.width, img.height, rgba, tw, th);
                if let Some(tpng) = icons::encode_png(tw as u32, th as u32, &t_rgba) {
                    let _ = std::fs::write(&tp, tpng);
                }
            }
        }
        return store(
            "image",
            &path.to_string_lossy(),
            &hash,
            source,
            Some(img.width as i64),
            Some(img.height as i64),
        );
    }
    Ok(false)
}

fn store(
    kind: &str,
    content: &str,
    hash: &str,
    source: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
) -> Result<bool, String> {
    let now = paths::now_ms();
    let cfg = config::get();
    let max = cfg.clipboard_max.clamp(10, 10_000);
    let days = cfg.clipboard_retention_days;
    let deleted_files = db::with(|c| {
        c.execute(
            "INSERT INTO clips(kind, content, hash, source, created_at, width, height)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(hash) DO UPDATE SET created_at = excluded.created_at,
                source = COALESCE(excluded.source, clips.source)",
            params![kind, content, hash, source, now, width, height],
        )?;
        let (_, files) = trim(c, max, days)?;
        Ok(files)
    })?;
    for f in deleted_files {
        remove_image_files(&f);
    }
    Ok(true)
}

fn trim(c: &Connection, max: u32, retention_days: u32) -> rusqlite::Result<(usize, Vec<String>)> {
    let mut removed = 0usize;
    let mut deleted_images = Vec::new();
    let tx = c.unchecked_transaction()?;

    // 1. Delete unpinned items older than retention_days
    if retention_days > 0 {
        let cutoff = paths::now_ms().saturating_sub(retention_days as i64 * 86_400_000);
        let expired: Vec<String> = {
            let mut st = tx.prepare(
                "SELECT content FROM clips WHERE pinned = 0 AND kind = 'image' AND created_at < ?1",
            )?;
            let rows = st.query_map([cutoff], |r| r.get::<_, String>(0))?;
            rows.flatten().collect()
        };
        deleted_images.extend(expired);
        removed += tx.execute(
            "DELETE FROM clips WHERE pinned = 0 AND created_at < ?1",
            [cutoff],
        )?;
    }

    // 2. Delete unpinned items exceeding max count
    let doomed: Vec<(i64, String, String)> = {
        let mut st = tx.prepare(
            "SELECT id, kind, content FROM clips WHERE pinned = 0
             ORDER BY created_at DESC LIMIT -1 OFFSET ?1",
        )?;
        let rows = st.query_map([max], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.flatten().collect()
    };
    if !doomed.is_empty() {
        let mut del = tx.prepare("DELETE FROM clips WHERE id = ?1")?;
        for (id, kind, content) in doomed {
            if kind == "image" {
                deleted_images.push(content);
            }
            del.execute([id])?;
            removed += 1;
        }
    }

    tx.commit()?;
    Ok((removed, deleted_images))
}

/// Enforces both retention days and max count, and removes orphan PNG files in clips/.
pub fn cleanup_now() -> Result<usize, String> {
    let cfg = config::get();
    let max = cfg.clipboard_max.clamp(10, 10_000);
    let days = cfg.clipboard_retention_days;
    let (removed, deleted_images, live_images): (
        usize,
        Vec<String>,
        std::collections::HashSet<String>,
    ) = db::with(|c| {
        let (r, del_imgs) = trim(c, max, days)?;
        let mut st = c.prepare("SELECT content FROM clips WHERE kind = 'image'")?;
        let rows = st.query_map([], |row| row.get::<_, String>(0))?;
        let mut set = std::collections::HashSet::new();
        for p in rows.flatten() {
            set.insert(p.to_lowercase());
            set.insert(thumb_path(&p).to_string_lossy().to_lowercase());
        }
        Ok((r, del_imgs, set))
    })?;

    for f in deleted_images {
        remove_image_files(&f);
    }
    if let Ok(rd) = std::fs::read_dir(paths::sub("clips")) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_file() && !live_images.contains(&p.to_string_lossy().to_lowercase()) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
    Ok(removed)
}

pub fn stats() -> Result<ClipStats, String> {
    let (total, pinned, image_count): (u64, u64, u64) = db::with(|c| {
        c.query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN pinned != 0 THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN kind = 'image' THEN 1 ELSE 0 END), 0)
             FROM clips",
            [],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)),
        )
    })?;
    let mut disk_bytes = std::fs::metadata(paths::data_dir().join("data.db"))
        .map(|m| m.len())
        .unwrap_or(0);
    if let Ok(rd) = std::fs::read_dir(paths::sub("clips")) {
        for e in rd.flatten() {
            disk_bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    Ok(ClipStats {
        total,
        pinned,
        image_count,
        disk_bytes,
    })
}

fn row_to_clip(r: &rusqlite::Row) -> rusqlite::Result<Clip> {
    Ok(Clip {
        id: r.get(0)?,
        kind: r.get(1)?,
        content: r.get(2)?,
        source: r.get(3)?,
        created_at: r.get(4)?,
        pinned: r.get::<_, i64>(5)? != 0,
        width: r.get(6)?,
        height: r.get(7)?,
    })
}

const COLS: &str = "id, kind, content, source, created_at, pinned, width, height";

fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn list(query: &str, limit: u32) -> Result<Vec<Clip>, String> {
    let q = escape_like(query.trim());
    db::with(|c| {
        let mut st = c.prepare(&format!(
            "SELECT {COLS} FROM clips
             WHERE (?1 = '' OR (kind != 'image' AND content LIKE '%' || ?1 || '%' ESCAPE '\\')
                    OR source LIKE '%' || ?1 || '%' ESCAPE '\\')
             ORDER BY created_at DESC LIMIT ?2"
        ))?;
        let rows = st.query_map(params![q, limit], row_to_clip)?;
        Ok(rows
            .flatten()
            .map(|mut clip| {
                if clip.kind == "text" && clip.content.chars().count() > PREVIEW_CHARS {
                    clip.content = clip.content.chars().take(PREVIEW_CHARS).collect();
                }
                clip
            })
            .collect())
    })
}

pub fn get(id: i64) -> Result<Clip, String> {
    db::with(|c| {
        c.query_row(
            &format!("SELECT {COLS} FROM clips WHERE id = ?1"),
            [id],
            row_to_clip,
        )
    })
}

/// Returns a clipboard image as a PNG data URL so previews never depend on assetProtocol scope.
pub fn image_data_url(id: i64) -> Result<String, String> {
    let clip = get(id)?;
    if clip.kind != "image" {
        return Err("不是图片条目".into());
    }
    let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
    Ok(icons::data_url(&bytes))
}

/// Returns a crisp HiDPI thumbnail PNG data URL for list/grid views; lazily generates and caches it.
/// Uses the original PNG directly when the image is already small enough not to need downscaling.
pub fn thumb_data_url(id: i64) -> Result<String, String> {
    let clip = get(id)?;
    if clip.kind != "image" {
        return Err("不是图片条目".into());
    }
    if let (Some(w), Some(h)) = (clip.width, clip.height) {
        if w > 0 && h > 0 && thumb_dimensions(w as usize, h as usize).is_none() {
            let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
            return Ok(icons::data_url(&bytes));
        }
    }
    let tp = thumb_path(&clip.content);
    if let Ok(bytes) = std::fs::read(&tp) {
        return Ok(icons::data_url(&bytes));
    }
    let (w, h, rgba) = decode_png(&clip.content)?;
    let Some((tw, th)) = thumb_dimensions(w, h) else {
        let bytes = std::fs::read(&clip.content).map_err(|e| format!("读取图片失败: {e}"))?;
        return Ok(icons::data_url(&bytes));
    };
    let t_rgba = downscale_rgba(w, h, &rgba, tw, th);
    let png = icons::encode_png(tw as u32, th as u32, &t_rgba).ok_or("缩略图编码失败")?;
    let _ = std::fs::write(&tp, &png);
    Ok(icons::data_url(&png))
}

pub fn delete(id: i64) -> Result<(), String> {
    let clip = get(id)?;
    db::with(|c| c.execute("DELETE FROM clips WHERE id = ?1", [id]).map(|_| ()))?;
    if clip.kind == "image" {
        remove_image_files(&clip.content);
    }
    Ok(())
}

pub fn set_pinned(id: i64, pinned: bool) -> Result<(), String> {
    db::with(|c| {
        c.execute(
            "UPDATE clips SET pinned = ?2 WHERE id = ?1",
            params![id, pinned as i64],
        )
        .map(|_| ())
    })
}

/// Removes all unpinned items.
pub fn clear() -> Result<(), String> {
    let images: Vec<String> = db::with(|c| {
        let mut st = c.prepare("SELECT content FROM clips WHERE pinned = 0 AND kind = 'image'")?;
        let rows = st.query_map([], |r| r.get(0))?;
        let list = rows.flatten().collect();
        c.execute("DELETE FROM clips WHERE pinned = 0", [])?;
        Ok(list)
    })?;
    for p in images {
        remove_image_files(&p);
    }
    Ok(())
}

pub fn set_text(text: &str) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text.to_string()))
        .map_err(|e| format!("写入剪贴板失败: {e}"))
}

/// Puts a history item back on the system clipboard.
pub fn write(clip: &Clip) -> Result<(), String> {
    match clip.kind.as_str() {
        "image" => {
            let (w, h, bytes) = decode_png(&clip.content)?;
            arboard::Clipboard::new()
                .and_then(|mut c| {
                    c.set_image(arboard::ImageData {
                        width: w,
                        height: h,
                        bytes: Cow::Owned(bytes),
                    })
                })
                .map_err(|e| format!("写入剪贴板失败: {e}"))
        }
        "files" => {
            let paths: Vec<&str> = clip.content.lines().filter(|l| !l.is_empty()).collect();
            set_file_list(&paths)
        }
        _ => set_text(&clip.content),
    }
}

fn decode_png(path: &str) -> Result<(usize, usize, Vec<u8>), String> {
    let file = std::fs::File::open(path).map_err(|e| format!("图片不存在: {e}"))?;
    let mut decoder = png::Decoder::new(file);
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let out_size = reader.output_buffer_size();
    if out_size > MAX_IMAGE_RGBA_BYTES {
        return Err("图片尺寸过大，拒绝解码".into());
    }
    let mut buf = vec![0; out_size];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf
            .chunks_exact(3)
            .flat_map(|p| [p[0], p[1], p[2], 255])
            .collect(),
        _ => return Err("不支持的图片格式".into()),
    };
    Ok((info.width as usize, info.height as usize, rgba))
}

fn open_clipboard() -> bool {
    for _ in 0..10 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

fn read_file_list() -> Option<Vec<String>> {
    unsafe {
        IsClipboardFormatAvailable(CF_HDROP).ok()?;
        if !open_clipboard() {
            return None;
        }
        let mut out = vec![];
        if let Ok(h) = GetClipboardData(CF_HDROP) {
            let hdrop = HDROP(h.0);
            let n = DragQueryFileW(hdrop, u32::MAX, None);
            for i in 0..n {
                let len = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                out.push(String::from_utf16_lossy(&buf[..len]));
            }
        }
        let _ = CloseClipboard();
        Some(out)
    }
}

pub fn copy_files(paths: &[&str]) -> Result<(), String> {
    set_file_list(paths)
}

fn set_file_list(paths: &[&str]) -> Result<(), String> {
    let mut wide: Vec<u16> = vec![];
    for p in paths {
        wide.extend(p.encode_utf16());
        wide.push(0);
    }
    wide.push(0);
    // DROPFILES { pFiles: u32, pt: POINT, fNC: BOOL, fWide: BOOL } = 20 bytes
    let header = 20usize;
    let size = header + wide.len() * 2;
    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size).map_err(|e| e.to_string())?;
        let ptr = GlobalLock(hmem) as *mut u8;
        if ptr.is_null() {
            let _ = GlobalFree(Some(hmem));
            return Err("内存分配失败".into());
        }
        (ptr as *mut u32).write_unaligned(header as u32);
        (ptr.add(16) as *mut u32).write_unaligned(1);
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr.add(header), wide.len() * 2);
        let _ = GlobalUnlock(hmem);
        if !open_clipboard() {
            let _ = GlobalFree(Some(hmem));
            return Err("无法打开剪贴板".into());
        }
        let _ = EmptyClipboard();
        let res = SetClipboardData(CF_HDROP, Some(HANDLE(hmem.0 as *mut c_void)));
        let _ = CloseClipboard();
        if res.is_err() {
            // Ownership transfers to Windows only when SetClipboardData succeeds.
            let _ = GlobalFree(Some(hmem));
        }
        res.map(|_| ()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_like_escapes_sql_wildcards() {
        assert_eq!(escape_like("100%_\\test"), "100\\%\\_\\\\test");
    }

    #[test]
    fn thumb_dimensions_cover_hidpi_box_and_keep_small_originals() {
        assert_eq!(thumb_dimensions(2300, 1284), Some((720, 402)));
        assert_eq!(thumb_dimensions(3840, 2160), Some((720, 405)));
        assert_eq!(thumb_dimensions(2560, 739), Some((831, 240)));
        assert_eq!(thumb_dimensions(1080, 3600), Some((720, 2400)));
        assert_eq!(thumb_dimensions(6000, 200), Some((2400, 80)));
        assert_eq!(thumb_dimensions(1452, 165), None);
        assert_eq!(thumb_dimensions(350, 280), None);
        assert_eq!(thumb_dimensions(125, 151), None);
    }

    #[test]
    fn downscale_rgba_preserves_solid_colors_and_premultiplied_alpha() {
        let mut rgba = Vec::with_capacity(640 * 320 * 4);
        for _ in 0..(640 * 320) {
            rgba.extend_from_slice(&[128, 64, 200, 255]);
        }
        let out = downscale_rgba(640, 320, &rgba, 320, 160);
        assert_eq!(out.len(), 320 * 160 * 4);
        assert_eq!(&out[0..4], &[128, 64, 200, 255]);
        assert_eq!(&out[(160 * 320 - 1) * 4..], &[128, 64, 200, 255]);

        // Left half transparent black, right half opaque white: semi-transparent edge stays white.
        let mut split = vec![0u8; 64 * 16 * 4];
        for y in 0..16 {
            for x in 32..64 {
                let o = (y * 64 + x) * 4;
                split[o..o + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        let edge = downscale_rgba(64, 16, &split, 16, 4);
        for px in edge.chunks_exact(4) {
            if px[3] > 0 {
                assert!(px[0] >= 250 && px[1] >= 250 && px[2] >= 250, "got {px:?}");
            }
        }
    }
}
