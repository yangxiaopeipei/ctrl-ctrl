//! Local Windows OCR and explicitly requested vision recognition.
use crate::{config::Config, http, icons};
use base64::Engine;
use serde::Serialize;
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
#[derive(Debug, Serialize)]
pub struct OcrResponse {
    pub engine: String,
    pub lang: String,
    pub full_text: String,
    pub lines: Vec<OcrLine>,
    pub blocks: Vec<OcrBlock>,
    pub has_boxes: bool,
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

fn group_lines(mut lines: Vec<OcrLine>) -> Vec<OcrBlock> {
    lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut blocks: Vec<OcrBlock> = Vec::new();
    // Track previous line rect, text, and block max line width for accurate paragraph breaks.
    let mut last: Vec<(f64, f64, f64, f64, String, f64)> = Vec::new();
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
            last[i] = (l.x, l.y, l.w, l.h, l.text, next_max_w);
        } else {
            last.push((l.x, l.y, l.w, l.h, l.text.clone(), l.w));
            blocks.push(OcrBlock {
                text: l.text,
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
        || h > 16384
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

fn windows_ocr(rgba: &[u8], w: u32, h: u32, lang: &str) -> Result<OcrResponse, String> {
    let _com = WinRtComGuard::new()?;
    let engine = if lang.is_empty() || lang == "auto" { OcrEngine::TryCreateFromUserProfileLanguages() }
        else { let l = Language::CreateLanguage(&HSTRING::from(lang)).map_err(|_| "OCR 语言标签无效".to_string())?; OcrEngine::TryCreateFromLanguage(&l) }
        .map_err(|_| "OCR_LANGUAGE_UNAVAILABLE: Windows OCR 语言不可用，请在 Windows 语言设置中安装识别语言 (ms-settings:regionlanguage)".to_string())?;
    let max = OcrEngine::MaxImageDimension().map_err(win_err)?;
    let (pixels, bw, bh, scale_x, scale_y, pad) = prepare_ocr_bitmap(rgba, w, h, max);
    let pad_f = pad as f64;
    let buffer = CryptographicBuffer::CreateFromByteArray(&pixels).map_err(win_err)?;
    let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &buffer,
        BitmapPixelFormat::Bgra8,
        bw as i32,
        bh as i32,
        BitmapAlphaMode::Premultiplied,
    )
    .map_err(win_err)?;
    let result = engine
        .RecognizeAsync(&bitmap)
        .map_err(win_err)?
        .get()
        .map_err(win_err)?;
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
                y: wy,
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
    let full_text = lines
        .iter()
        .map(|l| l.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let blocks = group_lines(lines.clone());
    Ok(OcrResponse {
        engine: "windows".into(),
        lang: engine
            .RecognizerLanguage()
            .and_then(|l| l.LanguageTag())
            .map_err(win_err)?
            .to_string(),
        full_text,
        lines,
        blocks,
        has_boxes: true,
    })
}

fn vision_endpoint(base: &str) -> Result<String, String> {
    let mut url = reqwest::Url::parse(base.trim()).map_err(|_| "视觉 API 地址无效".to_string())?;
    let local = url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost")
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "视觉 API 地址须使用 HTTPS（本机可使用 HTTP），且不能包含凭据、查询或片段".into(),
        );
    }
    let path = format!("{}/chat/completions", url.path().trim_end_matches('/'));
    url.set_path(&path);
    Ok(url.to_string())
}
async fn vision(
    cfg: &Config,
    rgba: &[u8],
    w: u32,
    h: u32,
    to: Option<&str>,
    test: bool,
) -> Result<String, String> {
    let url = vision_endpoint(&cfg.vision_api_base)?;
    if cfg.vision_api_model.trim().is_empty() || cfg.vision_api_key.trim().is_empty() {
        return Err("请配置视觉 API 模型和密钥".into());
    }
    let png = icons::encode_png(w, h, rgba).ok_or("图片编码失败")?;
    let data = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    );
    let prompt = if test {
        "This is a connectivity test with a blank image. Reply with the single word OK.".into()
    } else if let Some(to) = to.filter(|s| !s.trim().is_empty()) {
        format!("Translate the text in this image into {}. Preserve layout, code and formulas where possible. Return only the translation.", to.trim())
    } else {
        "Transcribe all text in this image accurately, preserving layout, code and formulas where possible. Return only the transcription.".into()
    };
    let resp = http::image_client(30, "CtrlCtrl/0.1")?.post(url).bearer_auth(cfg.vision_api_key.trim()).json(&json!({"model":cfg.vision_api_model.trim(),"messages":[{"role":"user","content":[{"type":"text","text":prompt},{"type":"image_url","image_url":{"url":data}}]}],"max_tokens":4096})).send().await.map_err(|e| if e.is_timeout() { "视觉 API 请求超时" } else { "视觉 API 连接失败" }.to_string())?;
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
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    engine: String,
    lang: String,
    vision_translate_to: Option<String>,
) -> Result<OcrResponse, String> {
    valid_image(&rgba, width, height)?;
    match engine.as_str() {
        "windows" => {
            tauri::async_runtime::spawn_blocking(move || windows_ocr(&rgba, width, height, &lang))
                .await
                .map_err(|_| "OCR 任务失败".to_string())?
        }
        "vision_api" => {
            let text = vision(
                &cfg,
                &rgba,
                width,
                height,
                vision_translate_to.as_deref(),
                false,
            )
            .await?;
            Ok(OcrResponse {
                engine,
                lang,
                full_text: text,
                lines: vec![],
                blocks: vec![],
                has_boxes: false,
            })
        }
        _ => Err("未知 OCR 引擎".into()),
    }
}
pub async fn vision_test(cfg: Config) -> Result<(), String> {
    // A generated one-pixel image; never a user's pin or capture.
    vision(&cfg, &[255, 255, 255, 255], 1, 1, None, true)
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
    fn grouping_columns_and_headings() {
        let b = group_lines(vec![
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
    fn image_and_url_validation() {
        assert!(valid_image(&[0; 4], 1, 1).is_ok());
        assert!(valid_image(&[0; 3], 1, 1).is_err());
        assert!(vision_endpoint("https://example.com/v1")
            .unwrap()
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
        let mut cfg = Config::default();
        cfg.vision_api_base = format!("http://{address}/v1");
        cfg.vision_api_key = "synthetic-test-key".into();
        cfg.vision_api_model = "synthetic-test-model".into();
        let error = tauri::async_runtime::block_on(vision_test(cfg)).unwrap_err();
        assert!(error.contains("302"));
        assert!(!error.contains("synthetic-test-key"));
        server.join().unwrap();
    }
    #[test]
    fn desktop_windows_ocr_synthetic_bitmap() {
        let languages =
            languages().expect("WinRT OCR activation must work in an unpackaged desktop process");
        if let Some(language) = languages.first() {
            let image = vec![255; 64 * 32 * 4];
            let result = windows_ocr(&image, 64, 32, &language.tag)
                .expect("recognize a generated blank bitmap");
            assert_eq!(result.engine, "windows");
            assert!(result.has_boxes);
            assert!(result.full_text.trim().is_empty());
        } else {
            eprintln!("No Windows OCR language installed; recognition test skipped");
        }
    }
}
