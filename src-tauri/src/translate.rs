//! Translation providers: Google (free web endpoint), DeepL, Baidu, Youdao.
use crate::{config::Config, http, paths};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[derive(Serialize, Debug)]
pub struct TranslateResult {
    pub provider: String,
    pub text: String,
    pub detected: Option<String>,
    pub phonetic: Option<String>,
    pub dict: Vec<String>,
}

pub(crate) fn automatic_target(s: &str) -> &'static str {
    if s.chars().any(|c| matches!(c, '\u{3040}'..='\u{30ff}' | '\u{ac00}'..='\u{d7af}' | '\u{1100}'..='\u{11ff}')) {
        "zh"
    } else if s.chars().any(|c| matches!(c, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{3134f}')) {
        "en"
    } else {
        "zh"
    }
}

// Bound the UTF-8 request size, preferring a whitespace boundary where possible.
fn split_text(mut text: &str, max_bytes: usize) -> Vec<&str> {
    let mut parts = Vec::new();
    while text.len() > max_bytes {
        let mut end = max_bytes;
        while !text.is_char_boundary(end) { end -= 1; }
        if let Some((i, c)) = text[..end].char_indices().rev().find(|(_, c)| c.is_whitespace()) {
            let boundary = i + c.len_utf8();
            if boundary >= max_bytes / 2 { end = boundary; }
        }
        parts.push(&text[..end]);
        text = &text[end..];
    }
    if !text.is_empty() { parts.push(text); }
    parts
}

fn google_base(cfg: &Config) -> Result<(String, bool), String> {
    let base = if cfg.google_base.trim().is_empty() { "https://translate.googleapis.com" } else { cfg.google_base.trim().trim_end_matches('/') };
    let url = reqwest::Url::parse(base).map_err(|_| "Google 代理地址无效".to_string())?;
    let local = url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost") || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || url.host().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some() {
        return Err("Google 代理地址必须使用 HTTPS（本地地址除外），且不能包含凭据、查询或片段".into());
    }
    Ok((base.to_owned(), local))
}

pub async fn translate(
    cfg: &Config,
    text: String,
    provider: String,
    to: String,
) -> Result<TranslateResult, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("文本为空".into());
    }
    let to = if to.is_empty() || to == "auto" { automatic_target(text).to_string() } else { to };
    let local = if provider == "google" { google_base(cfg)?.1 } else { false };
    // Translation text and API credentials must not follow redirects to another host.
    let client = http::ai_client(10, local)?;
    let mut combined: Option<TranslateResult> = None;
    for part in split_text(text, 4000) {
        let content = part.trim_end_matches(char::is_whitespace);
        let separator = &part[content.len()..];
        if content.is_empty() {
            if let Some(ref mut existing) = combined { existing.text.push_str(separator); }
            continue;
        }
        let part = content;
        let mut attempts = 0;
        let result = loop {
            let result = match provider.as_str() {
                "google" => google(&client, cfg, part, &to).await,
                "deepl" => deepl(&client, cfg, part, &to).await,
                "baidu" => baidu(&client, cfg, part, &to).await,
                "youdao" => youdao(&client, cfg, part, &to).await,
                _ => Err(format!("未知翻译服务: {provider}")),
            };
            match result {
                Err(ref e) if attempts < 2 && retryable_error(e) => {
                    attempts += 1;
                    tokio::time::sleep(std::time::Duration::from_millis(200 * (1 << (attempts - 1)))).await;
                }
                other => break other?,
            }
        };
        let mut result = result;
        result.text.push_str(separator);
        if let Some(ref mut existing) = combined {
            existing.text.push_str(&result.text);
            // Dictionary and pronunciation are meaningful only for a single segment.
            existing.phonetic = None;
            existing.dict.clear();
            if existing.detected != result.detected { existing.detected = None; }
        } else {
            combined = Some(result);
        }
    }
    let mut result = combined.ok_or("文本为空")?;
    result.provider = provider;
    Ok(result)
}

// Shared per-provider limit across all windows and concurrent batch requests.
struct ProviderLimit {
    state: std::sync::Mutex<(usize, Vec<std::task::Waker>)>,
}
impl ProviderLimit {
    fn new() -> Self { Self { state: std::sync::Mutex::new((0, Vec::new())) } }
    async fn acquire(&'static self) -> ProviderPermit {
        std::future::poll_fn(|cx| {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.0 < 4 {
                state.0 += 1;
                std::task::Poll::Ready(ProviderPermit(self))
            } else {
                if !state.1.iter().any(|w| w.will_wake(cx.waker())) { state.1.push(cx.waker().clone()); }
                std::task::Poll::Pending
            }
        }).await
    }
}
struct ProviderPermit(&'static ProviderLimit);
impl Drop for ProviderPermit {
    fn drop(&mut self) {
        let waiters = {
            let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
            state.0 -= 1;
            std::mem::take(&mut state.1)
        };
        for w in waiters { w.wake(); }
    }
}
fn provider_limit(provider: &str) -> Result<&'static ProviderLimit, String> {
    static GOOGLE: std::sync::LazyLock<ProviderLimit> = std::sync::LazyLock::new(ProviderLimit::new);
    static DEEPL: std::sync::LazyLock<ProviderLimit> = std::sync::LazyLock::new(ProviderLimit::new);
    static BAIDU: std::sync::LazyLock<ProviderLimit> = std::sync::LazyLock::new(ProviderLimit::new);
    static YOUDAO: std::sync::LazyLock<ProviderLimit> = std::sync::LazyLock::new(ProviderLimit::new);
    match provider { "google" => Ok(&GOOGLE), "deepl" => Ok(&DEEPL), "baidu" => Ok(&BAIDU), "youdao" => Ok(&YOUDAO), _ => Err("未知翻译服务".into()) }
}

struct Cancellation {
    flag: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}
impl Cancellation {
    fn new() -> Self { Self { flag: std::sync::atomic::AtomicBool::new(false), notify: tokio::sync::Notify::new() } }
    fn cancel(&self) {
        self.flag.store(true, std::sync::atomic::Ordering::Release);
        self.notify.notify_one();
    }
    fn is_cancelled(&self) -> bool { self.flag.load(std::sync::atomic::Ordering::Acquire) }
}
type CancelFlag = std::sync::Arc<Cancellation>;
#[derive(Default)]
struct BatchState {
    active: std::collections::HashMap<String, (String, CancelFlag)>,
    cancelled: std::collections::VecDeque<(String, String)>,
}
static BATCHES: std::sync::LazyLock<std::sync::Mutex<BatchState>> = std::sync::LazyLock::new(|| std::sync::Mutex::new(BatchState::default()));

pub fn cancel_blocks(window: &str, request_id: &str) {
    if request_id.is_empty() || request_id.len() > 128 { return; }
    let mut state = BATCHES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((id, flag)) = state.active.get(window) {
        if id == request_id { flag.cancel(); return; }
    }
    // A cancel may arrive before the corresponding async command starts.
    if state.cancelled.len() >= 512 { state.cancelled.pop_front(); }
    state.cancelled.push_back((window.to_string(), request_id.to_string()));
}
struct BatchGuard { window: String, flag: CancelFlag }
impl Drop for BatchGuard {
    fn drop(&mut self) {
        let mut state = BATCHES.lock().unwrap_or_else(|e| e.into_inner());
        if state.active.get(&self.window).is_some_and(|(_, f)| std::sync::Arc::ptr_eq(f, &self.flag)) {
            state.active.remove(&self.window);
        }
    }
}
fn begin_batch(window: String, request_id: String) -> Result<BatchGuard, String> {
    if request_id.is_empty() || request_id.len() > 128 { return Err("翻译请求 ID 无效".into()); }
    let mut state = BATCHES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(i) = state.cancelled.iter().position(|(w,id)| w == &window && id == &request_id) {
        state.cancelled.remove(i);
        return Err("翻译已取消".into());
    }
    let flag = std::sync::Arc::new(Cancellation::new());
    if let Some((_, old)) = state.active.insert(window.clone(), (request_id, flag.clone())) {
        old.cancel();
    }
    Ok(BatchGuard { window, flag })
}

pub async fn translate_single(cfg: Config, text: String, provider: String, to: String, scope: String, request_id: String) -> Result<TranslateResult, String> {
    let limit = provider_limit(&provider)?;
    let request = begin_batch(scope, request_id)?;
    tokio::select! {
        biased;
        _ = request.flag.notify.notified() => Err("翻译已取消".into()),
        result = async {
            let _permit = limit.acquire().await;
            translate(&cfg, text, provider, to).await
        } => result,
    }
}

/// Translate independently, preserving order and bounding concurrency across requests.
pub async fn translate_blocks(cfg: Config, blocks: Vec<String>, provider: String, to: String, window: String, request_id: String) -> Result<Vec<String>, String> {
    let limit = provider_limit(&provider)?;
    let batch = begin_batch(window, request_id)?;
    if blocks.len() > 128 || blocks.iter().map(String::len).sum::<usize>() > 256 * 1024 {
        return Err("翻译文本过多".into());
    }
    let cfg = std::sync::Arc::new(cfg);
    let work = async {
        let mut output = Vec::with_capacity(blocks.len());
        for chunk in blocks.chunks(4) {
            let mut tasks = tokio::task::JoinSet::new();
            for (index, text) in chunk.iter().enumerate() {
                let (cfg, text, provider, to) = (cfg.clone(), text.clone(), provider.clone(), to.clone());
                tasks.spawn(async move {
                    if text.trim().is_empty() { return (index, Ok(String::new())); }
                    let _permit = limit.acquire().await;
                    (index, translate(&cfg, text, provider, to).await.map(|r| r.text))
                });
            }
            let mut results = vec![None; chunk.len()];
            while let Some(result) = tasks.join_next().await {
                let (index, text) = result.map_err(|_| "翻译任务失败".to_string())?;
                results[index] = Some(text?);
            }
            output.extend(results.into_iter().map(|text| text.expect("each task returned")));
        }
        Ok(output)
    };
    if batch.flag.is_cancelled() { return Err("翻译已取消".into()); }
    tokio::select! {
        biased;
        _ = batch.flag.notify.notified() => Err("翻译已取消".into()),
        result = work => {
            if batch.flag.is_cancelled() { Err("翻译已取消".into()) } else { result }
        },
    }
}

fn retryable_error(error: &str) -> bool {
    error.contains("HTTP 429") || error.starts_with("HTTP 500 ") || error.starts_with("HTTP 502 ")
        || error.starts_with("HTTP 503 ") || error.starts_with("HTTP 504 ")
        || error.starts_with("请求超时") || error.starts_with("无法连接服务器")
        || error.starts_with("网络读取失败")
}

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时，请检查网络或代理设置".into()
    } else if e.is_connect() {
        "无法连接服务器，请检查网络或代理设置".into()
    } else {
        "网络错误，请检查翻译服务设置".into()
    }
}

async fn read_json(resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("翻译请求过于频繁，请稍后重试（HTTP 429）".into());
    }
    if !status.is_success() {
        return Err(format!("HTTP {status} 请求失败"));
    }
    let body = http::read_text_limited(resp, http::MAX_API_BODY_BYTES).await?;
    serde_json::from_str(&body).map_err(|e| format!("响应解析失败: {e}"))
}

fn empty(text: String) -> TranslateResult {
    TranslateResult {
        provider: String::new(),
        text,
        detected: None,
        phonetic: None,
        dict: vec![],
    }
}

async fn google(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let (base, _) = google_base(cfg)?;
    let tl = match to {
        "zh" => "zh-CN",
        x => x,
    };
    let resp = c
        .get(format!("{base}/translate_a/single"))
        .query(&[
            ("client", "gtx"),
            ("sl", "auto"),
            ("tl", tl),
            ("dt", "t"),
            ("dt", "bd"),
            ("dt", "rm"),
            ("dj", "1"),
            ("q", text),
        ])
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    let mut out = String::new();
    let mut phonetic = None;
    if let Some(arr) = v["sentences"].as_array() {
        for s in arr {
            if let Some(t) = s["trans"].as_str() {
                out.push_str(t);
            }
            if let Some(p) = s["src_translit"].as_str().filter(|p| !p.is_empty()) {
                phonetic = Some(p.to_string());
            }
        }
    }
    let mut dict = vec![];
    if let Some(ds) = v["dict"].as_array() {
        for d in ds {
            let pos = d["pos"].as_str().unwrap_or("");
            let terms: Vec<&str> = d["terms"]
                .as_array()
                .map(|a| a.iter().filter_map(|t| t.as_str()).take(8).collect())
                .unwrap_or_default();
            if !terms.is_empty() {
                dict.push(if pos.is_empty() {
                    terms.join("; ")
                } else {
                    format!("{pos}. {}", terms.join("; "))
                });
            }
        }
    }
    if out.is_empty() {
        return Err("Google 未返回结果".into());
    }
    let mut r = empty(out);
    r.detected = v["src"].as_str().map(String::from);
    r.phonetic = phonetic;
    r.dict = dict;
    Ok(r)
}

async fn deepl(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let key = cfg.deepl_key.trim();
    if key.is_empty() {
        return Err("未配置 DeepL API Key".into());
    }
    let host = if key.ends_with(":fx") {
        "https://api-free.deepl.com"
    } else {
        "https://api.deepl.com"
    };
    let tl = match to {
        "en" => "EN-US".to_string(),
        "zh" => "ZH".to_string(),
        x => x.to_uppercase(),
    };
    let resp = c
        .post(format!("{host}/v2/translate"))
        .header("Authorization", format!("DeepL-Auth-Key {key}"))
        .json(&json!({ "text": [text], "target_lang": tl }))
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    let t = &v["translations"][0];
    let out = t["text"].as_str().filter(|s| !s.trim().is_empty()).ok_or("DeepL 未返回结果")?.to_string();
    let mut r = empty(out);
    r.detected = t["detected_source_language"]
        .as_str()
        .map(|s| s.to_lowercase());
    Ok(r)
}

async fn baidu(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let (appid, key) = (cfg.baidu_appid.trim(), cfg.baidu_key.trim());
    if appid.is_empty() || key.is_empty() {
        return Err("未配置百度翻译 AppID / 密钥".into());
    }
    let tl = match to {
        "ja" => "jp",
        "ko" => "kor",
        "fr" => "fra",
        "es" => "spa",
        x => x,
    };
    let salt = paths::now_ms().to_string();
    let sign = format!("{:x}", md5::compute(format!("{appid}{text}{salt}{key}")));
    let resp = c
        .post("https://fanyi-api.baidu.com/api/trans/vip/translate")
        .form(&[
            ("q", text),
            ("from", "auto"),
            ("to", tl),
            ("appid", appid),
            ("salt", salt.as_str()),
            ("sign", sign.as_str()),
        ])
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    if let Some(code) = v.get("error_code") {
        return Err(format!(
            "百度翻译错误 {}: {}",
            code.as_str().map(String::from).unwrap_or_else(|| code.to_string()),
            v["error_msg"].as_str().unwrap_or("")
        ));
    }
    let out = v["trans_result"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x["dst"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    if out.is_empty() {
        return Err("百度翻译未返回结果".into());
    }
    let mut r = empty(out);
    r.detected = v["from"].as_str().map(String::from);
    Ok(r)
}

fn youdao_input(q: &str) -> String {
    let chars: Vec<char> = q.chars().collect();
    if chars.len() <= 20 {
        q.to_string()
    } else {
        let head: String = chars[..10].iter().collect();
        let tail: String = chars[chars.len() - 10..].iter().collect();
        format!("{head}{}{tail}", chars.len())
    }
}

async fn youdao(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let (app_key, secret) = (cfg.youdao_key.trim(), cfg.youdao_secret.trim());
    if app_key.is_empty() || secret.is_empty() {
        return Err("未配置有道翻译应用 ID / 密钥".into());
    }
    let tl = match to {
        "zh" => "zh-CHS",
        x => x,
    };
    let salt = paths::now_ms().to_string();
    let curtime = (paths::now_ms() / 1000).to_string();
    let sign = hex::encode(Sha256::digest(
        format!("{app_key}{}{salt}{curtime}{secret}", youdao_input(text)).as_bytes(),
    ));
    let resp = c
        .post("https://openapi.youdao.com/api")
        .form(&[
            ("q", text),
            ("from", "auto"),
            ("to", tl),
            ("appKey", app_key),
            ("salt", salt.as_str()),
            ("sign", sign.as_str()),
            ("signType", "v3"),
            ("curtime", curtime.as_str()),
        ])
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    let code = v["errorCode"].as_str().unwrap_or("");
    if code != "0" {
        return Err(format!("有道翻译错误码 {code}"));
    }
    let out = v["translation"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    if out.trim().is_empty() { return Err("有道翻译未返回结果".into()); }
    let mut r = empty(out);
    let basic = &v["basic"];
    r.phonetic = basic["us-phonetic"]
        .as_str()
        .or(basic["phonetic"].as_str())
        .filter(|s| !s.is_empty())
        .map(|s| format!("/{s}/"));
    r.dict = basic["explains"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    r.detected = v["l"]
        .as_str()
        .and_then(|l| l.split('2').next())
        .map(String::from);
    Ok(r)
}

#[cfg(test)]
mod block_tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::{Arc, atomic::{AtomicUsize, Ordering}}, time::Duration};

    #[test]
    #[ignore = "contacts the public Google translation endpoint with a fixed test phrase"]
    fn live_google_translation() {
        let cfg = Config::default();
        let translated = tauri::async_runtime::block_on(translate_single(
            cfg, "Hello, world!".into(), "google".into(), "zh".into(),
            "smoke:google".into(), "test-google-zh".into(),
        )).expect("Google translation");
        assert_eq!(translated.provider, "google");
        assert!(translated.text.contains("世界"));
        println!("{}", translated.text);
    }

    #[test]
    fn automatic_target_handles_east_asian_scripts() {
        assert_eq!(automatic_target("hello"), "zh");
        assert_eq!(automatic_target("中文"), "en");
        assert_eq!(automatic_target("日本語の文章"), "zh");
        assert_eq!(automatic_target("한국어 漢字"), "zh");
    }

    #[test]
    fn splitting_preserves_unicode_and_all_input() {
        let text = format!("{} {}", "中".repeat(2000), "abc ".repeat(1200));
        let parts = split_text(&text, 4000);
        assert!(parts.len() > 1);
        assert!(parts.iter().all(|part| part.len() <= 4000));
        assert_eq!(parts.concat(), text);
    }

    #[test]
    fn google_proxy_requires_https_or_loopback() {
        let mut cfg = Config::default();
        for base in ["http://example.com", "https://user:pass@example.com", "https://example.com/?q=secret"] {
            cfg.google_base = base.into();
            assert!(google_base(&cfg).is_err(), "{base}");
        }
        for base in ["https://example.com/proxy", "http://127.0.0.1:8000", "http://[::1]:8000"] {
            cfg.google_base = base.into();
            assert!(google_base(&cfg).is_ok(), "{base}");
        }
    }

    #[test]
    fn cancellation_is_keyed_and_handles_early_cancel() {
        cancel_blocks("test-cancel-window", "early");
        assert!(begin_batch("test-cancel-window".into(), "early".into()).is_err());
        let first = begin_batch("test-cancel-window".into(), "first".into()).unwrap();
        let second = begin_batch("test-cancel-window".into(), "second".into()).unwrap();
        assert!(first.flag.is_cancelled());
        cancel_blocks("test-cancel-window", "first");
        assert!(!second.flag.is_cancelled());
        cancel_blocks("test-cancel-window", "second");
        assert!(second.flag.is_cancelled());
    }
    #[test]
    fn retries_transient_server_failure() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for attempt in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                assert!(stream.read(&mut request).unwrap() > 0);
                let (status, body) = if attempt == 0 { ("503 Service Unavailable", "unavailable") } else { ("200 OK", "{\"sentences\":[{\"trans\":\"ok\"}]}") };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let cfg = Config { google_base: format!("http://{addr}"), ..Config::default() };
        let result = tauri::async_runtime::block_on(translate(&cfg, "hello".into(), "google".into(), "zh".into())).unwrap();
        server.join().unwrap();
        assert_eq!(result.text, "ok");
    }

    #[test]
    fn cancellation_interrupts_an_in_flight_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).unwrap() > 0);
            started_tx.send(()).unwrap();
            let _ = release_rx.recv_timeout(Duration::from_secs(5));
        });
        let canceller = std::thread::spawn(move || {
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            cancel_blocks("test-inflight", "request");
        });
        let cfg = Config { google_base: format!("http://{addr}"), ..Config::default() };
        let started = std::time::Instant::now();
        let result = tauri::async_runtime::block_on(translate_blocks(cfg, vec!["hello".into()], "google".into(), "zh".into(), "test-inflight".into(), "request".into()));
        release_tx.send(()).unwrap();
        canceller.join().unwrap();
        server.join().unwrap();
        assert_eq!(result.unwrap_err(), "翻译已取消");
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn single_translation_cancellation_is_scoped_to_the_provider() {
        cancel_blocks("popup:google", "pending");
        let other = begin_batch("popup:deepl".into(), "pending".into()).unwrap();
        let result = tauri::async_runtime::block_on(translate_single(
            Config::default(), "sample".into(), "google".into(), "zh".into(),
            "popup:google".into(), "pending".into(),
        ));
        assert_eq!(result.unwrap_err(), "翻译已取消");
        assert!(!other.flag.is_cancelled());
    }

    #[test]
    fn rate_limit_returns_message_instead_of_html() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let n = stream.read(&mut request).unwrap();
            assert!(n > 0);
            let body = "<html><title>Too Many Requests</title></html>";
            write!(
                stream,
                "HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        tauri::async_runtime::block_on(async {
            let client = Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
            let response = client.get(format!("http://{addr}")).send().await.unwrap();
            assert_eq!(read_json(response).await.unwrap_err(), "翻译请求过于频繁，请稍后重试（HTTP 429）");
        });
        server.join().unwrap();
    }

    #[test]
    fn batches_share_provider_limit_and_keep_order() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let a = active.clone(); let p = peak.clone();
        let server = std::thread::spawn(move || {
            let mut workers = Vec::new();
            for stream in listener.incoming().take(8) {
                let mut stream = stream.unwrap(); let a = a.clone(); let p = p.clone();
                workers.push(std::thread::spawn(move || {
                    let now = a.fetch_add(1, Ordering::SeqCst) + 1;
                    p.fetch_max(now, Ordering::SeqCst);
                    let mut buf = [0u8;4096]; let n = stream.read(&mut buf).unwrap();
                    let request = String::from_utf8_lossy(&buf[..n]);
                    let q = request.split("q=").nth(1).unwrap().split(['&',' ']).next().unwrap();
                    std::thread::sleep(Duration::from_millis(75));
                    let body = format!("{{\"sentences\":[{{\"trans\":\"{q}\"}}]}}");
                    a.fetch_sub(1, Ordering::SeqCst);
                    write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
                }));
            }
            for worker in workers { worker.join().unwrap(); }
        });
        let cfg = Config { google_base: format!("http://{addr}"), ..Config::default() };
        tauri::async_runtime::block_on(async {
            let first = tauri::async_runtime::spawn(translate_blocks(cfg.clone(), ["a","b","c","d"].into_iter().map(String::from).collect(), "google".into(), "en".into(), "test-window-1".into(), "request-1".into()));
            let second = tauri::async_runtime::spawn(translate_blocks(cfg, ["e","f","g","h"].into_iter().map(String::from).collect(), "google".into(), "en".into(), "test-window-2".into(), "request-2".into()));
            assert_eq!(first.await.unwrap().unwrap(), ["a","b","c","d"]);
            assert_eq!(second.await.unwrap().unwrap(), ["e","f","g","h"]);
        });
        server.join().unwrap();
        assert!(peak.load(Ordering::SeqCst) <= 4);
    }
}
