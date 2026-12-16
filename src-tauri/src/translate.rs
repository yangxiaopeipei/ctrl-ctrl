//! Translation providers: Google, Bing (Microsoft Edge), Volcengine, DeepL, DeepLX, Baidu, Youdao.
use crate::{config::Config, http, paths};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use std::{
    collections::{HashMap, VecDeque},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Serialize, Debug, Clone)]
pub struct TranslateResult {
    pub provider: String,
    pub text: String,
    pub detected: Option<String>,
    pub phonetic: Option<String>,
    pub dict: Vec<String>,
}

const CACHE_MAX_ENTRIES: usize = 256;
const CACHE_TTL: Duration = Duration::from_secs(600);
const GOOGLE_MIN_INTERVAL: Duration = Duration::from_millis(150);
const GOOGLE_COOLDOWN_DURATION: Duration = Duration::from_secs(60);
const GOOGLE_BATCH_MAX_BLOCKS: usize = 16;
const GOOGLE_BATCH_MAX_BYTES: usize = 3000;

type CacheKey = (String, String, String, String);

struct TranslateCache {
    entries: HashMap<CacheKey, (TranslateResult, Instant)>,
    order: VecDeque<CacheKey>,
}

impl TranslateCache {
    fn new() -> Self {
        Self { entries: HashMap::new(), order: VecDeque::new() }
    }

    fn get(&mut self, key: &CacheKey) -> Option<TranslateResult> {
        let now = Instant::now();
        if let Some((result, expires)) = self.entries.get(key) {
            if *expires > now {
                return Some(result.clone());
            }
            self.entries.remove(key);
        }
        None
    }

    fn insert(&mut self, key: CacheKey, result: TranslateResult) {
        let now = Instant::now();
        let expires = now + CACHE_TTL;
        if !self.entries.contains_key(&key) {
            while self.entries.len() >= CACHE_MAX_ENTRIES {
                if let Some(oldest) = self.order.pop_front() {
                    self.entries.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(key.clone());
        }
        self.entries.insert(key, (result, expires));
    }
}

static TRANSLATE_CACHE: LazyLock<Mutex<TranslateCache>> =
    LazyLock::new(|| Mutex::new(TranslateCache::new()));
static GOOGLE_NEXT_AT: LazyLock<Mutex<Option<Instant>>> = LazyLock::new(|| Mutex::new(None));
static GOOGLE_COOLDOWN: LazyLock<Mutex<HashMap<&'static str, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cache_key(provider: &str, to: &str, text: &str, cfg: &Config) -> CacheKey {
    let base = match provider {
        "google" => cfg.google_base.trim().to_string(),
        "deeplx" => cfg.deeplx_url.trim().to_string(),
        _ => String::new(),
    };
    (provider.to_string(), to.to_string(), text.to_string(), base)
}

fn cache_get(provider: &str, to: &str, text: &str, cfg: &Config) -> Option<TranslateResult> {
    let key = cache_key(provider, to, text, cfg);
    let mut cache = TRANSLATE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.get(&key)
}

fn cache_put(provider: &str, to: &str, text: &str, cfg: &Config, result: &TranslateResult) {
    let key = cache_key(provider, to, text, cfg);
    let mut cache = TRANSLATE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.insert(key, result.clone());
}

async fn pace_google(local: bool) {
    if local {
        return;
    }
    let wait_until = {
        let mut guard = GOOGLE_NEXT_AT.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let scheduled = match *guard {
            Some(next) if next > now => next,
            _ => now,
        };
        *guard = Some(scheduled + GOOGLE_MIN_INTERVAL);
        scheduled
    };
    let now = Instant::now();
    if wait_until > now {
        tokio::time::sleep(wait_until - now).await;
    }
}

fn mark_google_cooldown(endpoint_id: &'static str) {
    let mut guard = GOOGLE_COOLDOWN.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(endpoint_id, Instant::now() + GOOGLE_COOLDOWN_DURATION);
}

fn clear_google_cooldown(endpoint_id: &'static str) {
    let mut guard = GOOGLE_COOLDOWN.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(endpoint_id);
}

fn google_cooldown_remaining(endpoint_id: &'static str) -> Option<Duration> {
    let mut guard = GOOGLE_COOLDOWN.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    match guard.get(endpoint_id).copied() {
        Some(until) if until > now => Some(until - now),
        Some(_) => {
            guard.remove(endpoint_id);
            None
        }
        None => None,
    }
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

fn deeplx_endpoint(cfg: &Config) -> Result<(String, bool), String> {
    let raw = cfg.deeplx_url.trim();
    if raw.is_empty() {
        return Err("未配置 DeepLX 接口地址".into());
    }
    let mut url = reqwest::Url::parse(raw).map_err(|_| "DeepLX 接口地址无效".to_string())?;
    let local = url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost") || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || url.host().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.fragment().is_some() {
        return Err("DeepLX 接口地址必须使用 HTTPS（本地地址除外），且不能包含凭据或片段".into());
    }
    if url.path().is_empty() || url.path() == "/" {
        url.set_path("/translate");
    }
    Ok((url.to_string(), local))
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
    if let Some(cached) = cache_get(&provider, &to, text, cfg) {
        return Ok(cached);
    }
    let local = match provider.as_str() {
        "google" => google_base(cfg)?.1,
        "deeplx" => deeplx_endpoint(cfg)?.1,
        _ => false,
    };
    let default_google = provider == "google" && cfg.google_base.trim().is_empty();
    // Translation text and API credentials must not follow redirects to another host.
    let client = match provider.as_str() {
        "google" | "bing" => http::no_redirect_client(10, local, http::BROWSER_USER_AGENT)?,
        _ => http::ai_client(10, local)?,
    };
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
                "google" => google(&client, cfg, part, &to, local).await,
                "bing" => bing(&client, part, &to).await,
                "volcengine" => volcengine(&client, cfg, part, &to).await,
                "deepl" => deepl(&client, cfg, part, &to).await,
                "deeplx" => deeplx(&client, cfg, part, &to).await,
                "baidu" => baidu(&client, cfg, part, &to).await,
                "youdao" => youdao(&client, cfg, part, &to).await,
                _ => Err(format!("未知翻译服务: {provider}")),
            };
            match result {
                Err(ref e) if attempts < 2 && transient_error(e) => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(200 * (1 << (attempts - 1)))).await;
                }
                Err(ref e) if !default_google && attempts < 1 && is_rate_limit(e) => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(1200)).await;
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
    result.provider = provider.clone();
    cache_put(&provider, &to, text, cfg, &result);
    Ok(result)
}

// Shared per-provider limit across all windows and concurrent batch requests.
struct ProviderLimit {
    max_concurrent: usize,
    state: Mutex<(usize, Vec<std::task::Waker>)>,
}
impl ProviderLimit {
    fn new(max_concurrent: usize) -> Self {
        Self { max_concurrent, state: Mutex::new((0, Vec::new())) }
    }
    async fn acquire(&'static self) -> ProviderPermit {
        std::future::poll_fn(|cx| {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.0 < self.max_concurrent {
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
    // Google's free endpoints rate-limit parallel bursts aggressively; serialize Google calls.
    static GOOGLE: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(1));
    static BING: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(2));
    static VOLCENGINE: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(4));
    static DEEPL: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(4));
    static DEEPLX: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(2));
    static BAIDU: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(4));
    static YOUDAO: LazyLock<ProviderLimit> = LazyLock::new(|| ProviderLimit::new(4));
    match provider {
        "google" => Ok(&GOOGLE),
        "bing" => Ok(&BING),
        "volcengine" => Ok(&VOLCENGINE),
        "deepl" => Ok(&DEEPL),
        "deeplx" => Ok(&DEEPLX),
        "baidu" => Ok(&BAIDU),
        "youdao" => Ok(&YOUDAO),
        _ => Err("未知翻译服务".into()),
    }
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
        let mut output: Vec<Option<String>> = vec![None; blocks.len()];
        let mut pending: Vec<(usize, String, String)> = Vec::new();
        for (index, raw) in blocks.iter().enumerate() {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                output[index] = Some(String::new());
                continue;
            }
            let effective_to = if to.is_empty() || to == "auto" {
                automatic_target(trimmed).to_string()
            } else {
                to.clone()
            };
            if let Some(cached) = cache_get(&provider, &effective_to, trimmed, &cfg) {
                output[index] = Some(cached.text);
                continue;
            }
            pending.push((index, trimmed.to_string(), effective_to));
        }

        // Pack multi-block screenshot translations into native batch requests where supported.
        let use_native_batch = pending.len() > 1
            && matches!(provider.as_str(), "bing" | "volcengine")
            || (provider == "google" && cfg.google_base.trim().is_empty() && pending.len() > 1);
        if use_native_batch {
            let client = match provider.as_str() {
                "google" | "bing" => http::no_redirect_client(10, false, http::BROWSER_USER_AGENT)?,
                _ => http::ai_client(10, false)?,
            };
            let max_bytes = match provider.as_str() {
                "bing" => 4000,
                "volcengine" => 3500,
                _ => GOOGLE_BATCH_MAX_BYTES,
            };
            let mut cursor = 0;
            let mut fallback_items: Vec<(usize, String, String)> = Vec::new();
            while cursor < pending.len() {
                let target_lang = pending[cursor].2.clone();
                let mut group = Vec::new();
                let mut bytes = 0usize;
                while cursor < pending.len()
                    && pending[cursor].2 == target_lang
                    && group.len() < GOOGLE_BATCH_MAX_BLOCKS
                {
                    let len = pending[cursor].1.len();
                    if !group.is_empty() && bytes + len > max_bytes {
                        break;
                    }
                    bytes += len;
                    group.push(pending[cursor].clone());
                    cursor += 1;
                }
                if group.len() == 1 || (provider == "google" && google_cooldown_remaining(GOOGLE_BATCH_T_ID).is_some()) {
                    fallback_items.extend(group);
                    continue;
                }
                let texts: Vec<&str> = group.iter().map(|(_, t, _)| t.as_str()).collect();
                let batch_res = {
                    let _permit = limit.acquire().await;
                    match provider.as_str() {
                        "google" => {
                            pace_google(false).await;
                            google_batch_t(&client, "https://clients5.google.com", "dict-chrome-ex", &texts, &target_lang).await
                        }
                        "bing" => bing_batch(&client, BING_TRANSLATE_URL, &texts, &target_lang).await,
                        "volcengine" => volcengine_batch(&client, &cfg, &texts, &target_lang).await,
                        _ => Err("不支持批量".into()),
                    }
                };
                match batch_res {
                    Ok(items) => {
                        if provider == "google" {
                            clear_google_cooldown(GOOGLE_BATCH_T_ID);
                        }
                        for ((idx, src, lang), (trans, detected)) in group.into_iter().zip(items.into_iter()) {
                            let mut cached_res = empty(trans.clone());
                            cached_res.provider = provider.clone();
                            cached_res.detected = detected;
                            cache_put(&provider, &lang, &src, &cfg, &cached_res);
                            output[idx] = Some(trans);
                        }
                    }
                    Err(err) => {
                        if provider == "google" && is_rate_limit(&err) {
                            mark_google_cooldown(GOOGLE_BATCH_T_ID);
                        }
                        fallback_items.extend(group);
                    }
                }
            }
            pending = fallback_items;
        }

        let chunk_size = limit.max_concurrent.max(1);
        for chunk in pending.chunks(chunk_size) {
            let mut tasks = tokio::task::JoinSet::new();
            for (index, text, effective_to) in chunk {
                let (cfg, text, provider, to, index) =
                    (cfg.clone(), text.clone(), provider.clone(), effective_to.clone(), *index);
                tasks.spawn(async move {
                    let _permit = limit.acquire().await;
                    (index, translate(&cfg, text, provider, to).await.map(|r| r.text))
                });
            }
            while let Some(result) = tasks.join_next().await {
                let (index, text) = result.map_err(|_| "翻译任务失败".to_string())?;
                output[index] = Some(text?);
            }
        }
        Ok(output.into_iter().map(|text| text.expect("each block translated")).collect())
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

fn is_rate_limit(error: &str) -> bool {
    error.contains("HTTP 429")
}

fn transient_error(error: &str) -> bool {
    error.starts_with("HTTP 500 ") || error.starts_with("HTTP 502 ")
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

#[derive(Clone, Copy)]
enum GoogleEndpointKind {
    Single,
    BatchT,
}

#[derive(Clone, Copy)]
struct GoogleEndpoint {
    id: &'static str,
    base: &'static str,
    client: &'static str,
    kind: GoogleEndpointKind,
}

const GOOGLE_BATCH_T_ID: &str = "clients5-t";

const GOOGLE_ENDPOINTS: &[GoogleEndpoint] = &[
    GoogleEndpoint {
        id: "clients5-single",
        base: "https://clients5.google.com",
        client: "dict-chrome-ex",
        kind: GoogleEndpointKind::Single,
    },
    GoogleEndpoint {
        id: "googleapis-dict",
        base: "https://translate.googleapis.com",
        client: "dict-chrome-ex",
        kind: GoogleEndpointKind::Single,
    },
    GoogleEndpoint {
        id: GOOGLE_BATCH_T_ID,
        base: "https://clients5.google.com",
        client: "dict-chrome-ex",
        kind: GoogleEndpointKind::BatchT,
    },
    GoogleEndpoint {
        id: "googleapis-gtx",
        base: "https://translate.googleapis.com",
        client: "gtx",
        kind: GoogleEndpointKind::Single,
    },
];

fn google_target_lang(to: &str) -> &str {
    match to {
        "zh" => "zh-CN",
        x => x,
    }
}

fn parse_google_single(v: &Value) -> Result<TranslateResult, String> {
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

fn parse_google_batch_t(v: &Value, expected: usize) -> Result<Vec<(String, Option<String>)>, String> {
    let arr = v.as_array().ok_or("Google 批量响应格式无效")?;
    if arr.len() != expected {
        return Err("Google 批量结果数量不匹配".into());
    }
    let mut out = Vec::with_capacity(expected);
    for item in arr {
        if let Some(s) = item.as_str() {
            if s.is_empty() {
                return Err("Google 未返回结果".into());
            }
            out.push((s.to_string(), None));
        } else if let Some(pair) = item.as_array() {
            let text = pair
                .first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("Google 未返回结果")?;
            let detected = pair.get(1).and_then(Value::as_str).map(String::from);
            out.push((text.to_string(), detected));
        } else {
            return Err("Google 批量响应格式无效".into());
        }
    }
    Ok(out)
}

async fn google_single_request(
    c: &Client,
    base: &str,
    client_param: &str,
    text: &str,
    to: &str,
) -> Result<TranslateResult, String> {
    let tl = google_target_lang(to);
    let url = format!("{base}/translate_a/single");
    let query = [
        ("client", client_param),
        ("sl", "auto"),
        ("tl", tl),
        ("dt", "t"),
        ("dt", "bd"),
        ("dt", "rm"),
        ("dj", "1"),
    ];
    let req = if text.len() <= 1400 {
        c.get(&url).query(&query).query(&[("q", text)])
    } else {
        c.post(&url).query(&query).form(&[("q", text)])
    };
    let resp = req.send().await.map_err(net_err)?;
    let v = read_json(resp).await?;
    parse_google_single(&v)
}

async fn google_batch_t(
    c: &Client,
    base: &str,
    client_param: &str,
    texts: &[&str],
    to: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let tl = google_target_lang(to);
    let url = format!("{base}/translate_a/t");
    let form: Vec<(&str, &str)> = texts.iter().map(|t| ("q", *t)).collect();
    let resp = c
        .post(&url)
        .query(&[("client", client_param), ("sl", "auto"), ("tl", tl)])
        .form(&form)
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    parse_google_batch_t(&v, texts.len())
}

async fn google(
    c: &Client,
    cfg: &Config,
    text: &str,
    to: &str,
    local: bool,
) -> Result<TranslateResult, String> {
    if !cfg.google_base.trim().is_empty() {
        let (base, _) = google_base(cfg)?;
        pace_google(local).await;
        return google_single_request(c, &base, "gtx", text, to).await;
    }

    let mut ready = Vec::new();
    let mut cooled = Vec::new();
    for ep in GOOGLE_ENDPOINTS {
        match google_cooldown_remaining(ep.id) {
            None => ready.push(*ep),
            Some(rem) => cooled.push((rem, *ep)),
        }
    }
    let candidates: Vec<GoogleEndpoint> = if !ready.is_empty() {
        ready
    } else {
        cooled.sort_by_key(|(rem, _)| *rem);
        cooled.into_iter().take(1).map(|(_, ep)| ep).collect()
    };

    let mut last_err = "Google 未返回结果".to_string();
    for ep in candidates {
        pace_google(false).await;
        let res = match ep.kind {
            GoogleEndpointKind::Single => google_single_request(c, ep.base, ep.client, text, to).await,
            GoogleEndpointKind::BatchT => google_batch_t(c, ep.base, ep.client, &[text], to).await.map(|mut items| {
                let (translated, detected) = items.remove(0);
                let mut r = empty(translated);
                r.detected = detected;
                r
            }),
        };
        match res {
            Ok(r) => {
                clear_google_cooldown(ep.id);
                return Ok(r);
            }
            Err(e) => {
                if is_rate_limit(&e) {
                    mark_google_cooldown(ep.id);
                }
                last_err = e;
            }
        }
    }
    Err(last_err)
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

const BING_TRANSLATE_URL: &str = "https://edge.microsoft.com/translate/translatetext";
const VOLCENGINE_HOST: &str = "translate.volcengineapi.com";
const VOLCENGINE_REGION: &str = "cn-north-1";
const VOLCENGINE_SERVICE: &str = "translate";

/// RFC 2104 HMAC-SHA256 using the existing `sha2` crate.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k_block = [0u8; BLOCK];
    if key.len() > BLOCK {
        let digest = Sha256::digest(key);
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

/// Converts a Unix timestamp (seconds since 1970-01-01T00:00:00Z) to UTC (year, month, day, hour, minute, second).
fn unix_to_utc_ymd_hms(secs: u64) -> (i32, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = (rem / 3600) as u32;
    let min = ((rem % 3600) / 60) as u32;
    let sec = (rem % 60) as u32;

    // Howard Hinnant's civil-from-days algorithm (exact proleptic Gregorian).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m as u32, d as u32, hour, min, sec)
}

fn bing_target_lang(to: &str) -> &str {
    match to {
        "zh" => "zh-Hans",
        x => x,
    }
}

fn parse_bing_response(v: &Value, expected: usize) -> Result<Vec<(String, Option<String>)>, String> {
    let arr = v.as_array().ok_or("微软翻译响应格式无效")?;
    if arr.len() != expected {
        return Err("微软翻译结果数量不匹配".into());
    }
    let mut out = Vec::with_capacity(expected);
    for item in arr {
        let text = item["translations"][0]["text"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("微软翻译未返回结果")?;
        let detected = item["detectedLanguage"]["language"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| if s.eq_ignore_ascii_case("zh-hans") { "zh".to_string() } else { s.to_lowercase() });
        out.push((text.to_string(), detected));
    }
    Ok(out)
}

async fn bing_batch(
    c: &Client,
    url: &str,
    texts: &[&str],
    to: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let tl = bing_target_lang(to);
    let resp = c
        .post(url)
        .query(&[("from", ""), ("to", tl)])
        .json(texts)
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    parse_bing_response(&v, texts.len())
}

async fn bing(c: &Client, text: &str, to: &str) -> Result<TranslateResult, String> {
    let mut items = bing_batch(c, BING_TRANSLATE_URL, &[text], to).await?;
    let (translated, detected) = items.remove(0);
    let mut r = empty(translated);
    r.detected = detected;
    Ok(r)
}

fn volcengine_sign(
    access_key: &str,
    secret_key: &str,
    host: &str,
    timestamp: u64,
    payload: &str,
) -> (String, String, String) {
    let (y, m, d, hh, mm, ss) = unix_to_utc_ymd_hms(timestamp);
    let short_date = format!("{y:04}{m:02}{d:02}");
    let x_date = format!("{short_date}T{hh:02}{mm:02}{ss:02}Z");
    let hashed_payload = hex::encode(Sha256::digest(payload.as_bytes()));
    let query = "Action=TranslateText&Version=2020-06-01";
    let canonical_headers = format!(
        "content-type:application/json; charset=utf-8\nhost:{host}\nx-content-sha256:{hashed_payload}\nx-date:{x_date}\n"
    );
    let signed_headers = "content-type;host;x-content-sha256;x-date";
    let canonical_request = format!("POST\n/\n{query}\n{canonical_headers}\n{signed_headers}\n{hashed_payload}");
    let hashed_canonical = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let credential_scope = format!("{short_date}/{VOLCENGINE_REGION}/{VOLCENGINE_SERVICE}/request");
    let string_to_sign = format!("HMAC-SHA256\n{x_date}\n{credential_scope}\n{hashed_canonical}");

    // Volcengine derives kDate directly from the raw secret key without an AWS4 prefix.
    let k_date = hmac_sha256(secret_key.as_bytes(), short_date.as_bytes());
    let k_region = hmac_sha256(&k_date, VOLCENGINE_REGION.as_bytes());
    let k_service = hmac_sha256(&k_region, VOLCENGINE_SERVICE.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));
    let auth = format!(
        "HMAC-SHA256 Credential={access_key}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    (x_date, hashed_payload, auth)
}

async fn volcengine_request(
    c: &Client,
    endpoint: &str,
    host: &str,
    access_key: &str,
    secret_key: &str,
    texts: &[&str],
    to: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let body = json!({
        "TargetLanguage": to,
        "TextList": texts,
    });
    let payload = serde_json::to_string(&body).map_err(|e| format!("序列化失败: {e}"))?;
    let timestamp = (paths::now_ms() / 1000).max(0) as u64;
    let (x_date, payload_hash, auth) = volcengine_sign(access_key, secret_key, host, timestamp, &payload);
    let resp = c
        .post(format!("{endpoint}?Action=TranslateText&Version=2020-06-01"))
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Host", host)
        .header("X-Date", x_date)
        .header("X-Content-Sha256", payload_hash)
        .header("Authorization", auth)
        .body(payload)
        .send()
        .await
        .map_err(net_err)?;
    let v = read_json(resp).await?;
    if let Some(err) = v["ResponseMetadata"].get("Error") {
        let code = err["Code"].as_str().unwrap_or("Error");
        let msg = err["Message"].as_str().unwrap_or("");
        return Err(format!("火山翻译错误 {code}: {msg}"));
    }
    let list = v["TranslationList"].as_array().ok_or("火山翻译响应格式无效")?;
    if list.len() != texts.len() {
        return Err("火山翻译结果数量不匹配".into());
    }
    let mut out = Vec::with_capacity(texts.len());
    for item in list {
        let translated = item["Translation"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("火山翻译未返回结果")?;
        let detected = item["DetectedSourceLanguage"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from);
        out.push((translated.to_string(), detected));
    }
    Ok(out)
}

async fn volcengine_batch(
    c: &Client,
    cfg: &Config,
    texts: &[&str],
    to: &str,
) -> Result<Vec<(String, Option<String>)>, String> {
    let (ak, sk) = (cfg.volcengine_access_key.trim(), cfg.volcengine_secret_key.trim());
    if ak.is_empty() || sk.is_empty() {
        return Err("未配置火山翻译 AccessKey / SecretKey".into());
    }
    volcengine_request(c, &format!("https://{VOLCENGINE_HOST}/"), VOLCENGINE_HOST, ak, sk, texts, to).await
}

async fn volcengine(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let mut items = volcengine_batch(c, cfg, &[text], to).await?;
    let (translated, detected) = items.remove(0);
    let mut r = empty(translated);
    r.detected = detected;
    Ok(r)
}

async fn deeplx(c: &Client, cfg: &Config, text: &str, to: &str) -> Result<TranslateResult, String> {
    let (url, _) = deeplx_endpoint(cfg)?;
    let tl = match to {
        "zh" => "ZH".to_string(),
        "en" => "EN".to_string(),
        x => x.to_uppercase(),
    };
    let mut req = c.post(&url).json(&json!({
        "text": text,
        "source_lang": "auto",
        "target_lang": tl,
    }));
    let token = cfg.deeplx_token.trim();
    if !token.is_empty() {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    let resp = req.send().await.map_err(net_err)?;
    let v = read_json(resp).await?;
    if let Some(code) = v.get("code").and_then(Value::as_i64) {
        if code != 200 {
            let msg = v["message"]
                .as_str()
                .or(v["msg"].as_str())
                .unwrap_or("请求失败");
            return Err(format!("DeepLX 错误 {code}: {msg}"));
        }
    }
    let out = v["data"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("DeepLX 未返回结果")?
        .to_string();
    let mut r = empty(out);
    r.detected = v["source_lang"]
        .as_str()
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
        .map(|s| s.to_lowercase());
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
        assert_eq!(peak.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn parse_google_batch_t_handles_pairs_and_strings() {
        let pairs = json!([["你好", "en"], ["世界", "en"]]);
        let parsed = parse_google_batch_t(&pairs, 2).unwrap();
        assert_eq!(parsed, vec![("你好".into(), Some("en".into())), ("世界".into(), Some("en".into()))]);

        let plain = json!(["你好", "世界"]);
        let parsed_plain = parse_google_batch_t(&plain, 2).unwrap();
        assert_eq!(parsed_plain, vec![("你好".into(), None), ("世界".into(), None)]);

        assert!(parse_google_batch_t(&plain, 3).is_err());
    }

    #[test]
    fn translate_cache_avoids_duplicate_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).unwrap() > 0);
            let body = "{\"sentences\":[{\"trans\":\"你好缓存\"}],\"src\":\"en\"}";
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let cfg = Config { google_base: format!("http://{addr}"), ..Config::default() };
        tauri::async_runtime::block_on(async {
            let first = translate(&cfg, "hello cache".into(), "google".into(), "zh".into()).await.unwrap();
            let second = translate(&cfg, "hello cache".into(), "google".into(), "zh".into()).await.unwrap();
            assert_eq!(first.text, "你好缓存");
            assert_eq!(second.text, "你好缓存");
        });
        server.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn google_batch_t_translates_multiple_blocks_in_one_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /translate_a/t?"));
            assert!(req.contains("q=one&q=two&q=three"), "unexpected body: {req}");
            let body = r#"[["一","en"],["二","en"],["三","en"]]"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        tauri::async_runtime::block_on(async {
            let client = http::no_redirect_client(5, true, http::BROWSER_USER_AGENT).unwrap();
            let res = google_batch_t(&client, &format!("http://{addr}"), "dict-chrome-ex", &["one", "two", "three"], "zh").await.unwrap();
            assert_eq!(res.len(), 3);
            assert_eq!(res[0].0, "一");
            assert_eq!(res[1].0, "二");
            assert_eq!(res[2].0, "三");
        });
        server.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn hmac_sha256_matches_rfc4231_vectors() {
        // RFC 4231 Test Case 1
        let key1 = [0x0bu8; 20];
        let mac1 = hex::encode(hmac_sha256(&key1, b"Hi There"));
        assert_eq!(mac1, "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");

        // RFC 4231 Test Case 2 ("Jefe" / "what do ya want for nothing?")
        let mac2 = hex::encode(hmac_sha256(b"Jefe", b"what do ya want for nothing?"));
        assert_eq!(mac2, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn unix_to_utc_ymd_hms_handles_epoch_and_leap_years() {
        assert_eq!(unix_to_utc_ymd_hms(0), (1970, 1, 1, 0, 0, 0));
        assert_eq!(unix_to_utc_ymd_hms(1_582_934_400), (2020, 2, 29, 0, 0, 0));
        assert_eq!(unix_to_utc_ymd_hms(1_735_689_599), (2024, 12, 31, 23, 59, 59));
    }

    #[test]
    fn bing_batch_parses_multiple_translations() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /?from=&to=zh-Hans"));
            let body = r#"[{"detectedLanguage":{"language":"en"},"translations":[{"text":"你好"}]},{"detectedLanguage":{"language":"en"},"translations":[{"text":"早安"}]}]"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        tauri::async_runtime::block_on(async {
            let client = http::no_redirect_client(5, true, http::BROWSER_USER_AGENT).unwrap();
            let items = bing_batch(&client, &format!("http://{addr}/"), &["Hello", "Morning"], "zh").await.unwrap();
            assert_eq!(items, vec![("你好".into(), Some("en".into())), ("早安".into(), Some("en".into()))]);
        });
        server.join().unwrap();
    }

    #[test]
    #[ignore = "contacts the public Microsoft Edge translation endpoint with a fixed test phrase"]
    fn live_bing_translation() {
        let cfg = Config::default();
        let translated = tauri::async_runtime::block_on(translate_single(
            cfg, "Hello, world!".into(), "bing".into(), "zh".into(),
            "smoke:bing".into(), "test-bing-zh".into(),
        )).expect("Bing translation");
        assert_eq!(translated.provider, "bing");
        assert!(translated.text.contains("世界"));
        println!("{}", translated.text);
    }

    #[test]
    fn volcengine_request_signs_v4_and_parses_batch() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /?Action=TranslateText&Version=2020-06-01"));
            assert!(req.contains("HMAC-SHA256 Credential=ak/"));
            assert!(req.contains("/cn-north-1/translate/request"));
            let body = r#"{"TranslationList":[{"Translation":"你好","DetectedSourceLanguage":"en"},{"Translation":"火山","DetectedSourceLanguage":"en"}]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        tauri::async_runtime::block_on(async {
            let client = http::ai_client(5, true).unwrap();
            let items = volcengine_request(&client, &format!("http://{addr}/"), VOLCENGINE_HOST, "ak", "sk", &["Hello", "Volcano"], "zh").await.unwrap();
            assert_eq!(items, vec![("你好".into(), Some("en".into())), ("火山".into(), Some("en".into()))]);
        });
        server.join().unwrap();
    }

    #[test]
    fn deeplx_validates_url_and_translates_with_bearer_token() {
        let bad = Config { deeplx_url: "http://example.com/translate".into(), ..Config::default() };
        assert!(deeplx_endpoint(&bad).is_err());

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /translate "));
            assert!(req.to_ascii_lowercase().contains("authorization: bearer my-secret-tok"));
            let body = r#"{"code":200,"data":"你好 DeepLX","source_lang":"EN"}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let cfg = Config {
            deeplx_url: format!("http://{addr}"),
            deeplx_token: "my-secret-tok".into(),
            ..Config::default()
        };
        let res = tauri::async_runtime::block_on(translate(&cfg, "hello deeplx".into(), "deeplx".into(), "zh".into())).unwrap();
        server.join().unwrap();
        assert_eq!(res.text, "你好 DeepLX");
        assert_eq!(res.detected.as_deref(), Some("en"));
    }
}
