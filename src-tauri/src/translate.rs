//! Translation providers: Google (free web endpoint), DeepL, Baidu, Youdao.
use crate::{config::Config, http, paths};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

#[derive(Serialize, Debug)]
pub struct TranslateResult {
    pub provider: String,
    pub text: String,
    pub detected: Option<String>,
    pub phonetic: Option<String>,
    pub dict: Vec<String>,
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

pub async fn translate(
    cfg: Config,
    text: String,
    provider: String,
    to: String,
) -> Result<TranslateResult, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("文本为空".into());
    }
    let to = if to.is_empty() || to == "auto" {
        if has_cjk(&text) { "en" } else { "zh" }.to_string()
    } else {
        to
    };
    let client = http::client(true, 10, CHROME_UA)?;
    let mut r = match provider.as_str() {
        "google" => google(&client, &cfg, &text, &to).await,
        "deepl" => deepl(&client, &cfg, &text, &to).await,
        "baidu" => baidu(&client, &cfg, &text, &to).await,
        "youdao" => youdao(&client, &cfg, &text, &to).await,
        _ => Err(format!("未知翻译服务: {provider}")),
    }?;
    r.provider = provider;
    Ok(r)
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

type CancelFlag = std::sync::Arc<std::sync::atomic::AtomicBool>;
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
        if id == request_id { flag.store(true, std::sync::atomic::Ordering::Release); return; }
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
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Some((_, old)) = state.active.insert(window.clone(), (request_id, flag.clone())) {
        old.store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(BatchGuard { window, flag })
}

/// Translate independently, preserving order and bounding concurrency across requests.
pub async fn translate_blocks(cfg: Config, blocks: Vec<String>, provider: String, to: String, window: String, request_id: String) -> Result<Vec<String>, String> {
    let limit = provider_limit(&provider)?;
    let batch = begin_batch(window, request_id)?;
    if blocks.len() > 128 || blocks.iter().map(String::len).sum::<usize>() > 256 * 1024 {
        return Err("翻译文本过多".into());
    }
    let mut output = Vec::with_capacity(blocks.len());
    for chunk in blocks.chunks(4) {
        if batch.flag.load(std::sync::atomic::Ordering::Acquire) { return Err("翻译已取消".into()); }
        let mut tasks = Vec::with_capacity(chunk.len());
        for text in chunk {
            let (cfg, text, provider, to, cancelled) = (cfg.clone(), text.clone(), provider.clone(), to.clone(), batch.flag.clone());
            tasks.push(tauri::async_runtime::spawn(async move {
                if cancelled.load(std::sync::atomic::Ordering::Acquire) { return Err("翻译已取消".into()); }
                if text.trim().is_empty() { return Ok(String::new()); }
                let _permit = limit.acquire().await;
                if cancelled.load(std::sync::atomic::Ordering::Acquire) { return Err("翻译已取消".into()); }
                translate(cfg, text, provider, to).await.map(|r| r.text)
            }));
        }
        let mut error = None;
        for task in tasks {
            match task.await {
                Ok(Ok(text)) => output.push(text),
                Ok(Err(e)) => { if error.is_none() { error = Some(e); } },
                Err(_) => { if error.is_none() { error = Some("翻译任务失败".into()); } },
            }
        }
        if batch.flag.load(std::sync::atomic::Ordering::Acquire) { return Err("翻译已取消".into()); }
        if let Some(e) = error { return Err(e); }
    }
    Ok(output)
}

#[cfg(test)]
mod block_tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::{Arc, atomic::{AtomicUsize, Ordering}}, time::Duration};

    #[test]
    fn cancellation_is_keyed_and_handles_early_cancel() {
        cancel_blocks("test-cancel-window", "early");
        assert!(begin_batch("test-cancel-window".into(), "early".into()).is_err());
        let first = begin_batch("test-cancel-window".into(), "first".into()).unwrap();
        let second = begin_batch("test-cancel-window".into(), "second".into()).unwrap();
        assert!(first.flag.load(Ordering::Acquire));
        cancel_blocks("test-cancel-window", "first");
        assert!(!second.flag.load(Ordering::Acquire));
        cancel_blocks("test-cancel-window", "second");
        assert!(second.flag.load(Ordering::Acquire));
    }
    #[test]
    fn rate_limit_returns_message_instead_of_html() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.read(&mut [0; 4096]).unwrap();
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
        let mut cfg = Config::default(); cfg.google_base = format!("http://{addr}");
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

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时，请检查网络或代理设置".into()
    } else if e.is_connect() {
        "无法连接服务器，请检查网络或代理设置".into()
    } else {
        format!("网络错误: {e}")
    }
}

async fn read_json(resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("翻译请求过于频繁，请稍后重试（HTTP 429）".into());
    }
    let body = http::read_text_limited(resp, http::MAX_API_BODY_BYTES).await?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", body.chars().take(200).collect::<String>()));
    }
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
    let base = match cfg.google_base.trim() {
        "" => "https://translate.googleapis.com",
        b => b.trim_end_matches('/'),
    };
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
    let out = t["text"].as_str().ok_or("DeepL 未返回结果")?.to_string();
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
