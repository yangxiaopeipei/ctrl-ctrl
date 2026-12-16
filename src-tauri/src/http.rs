//! Shared HTTP client pool (keyed by proxy & timeout) and bounded response reader.
use crate::config;
use parking_lot::RwLock;
use reqwest::{Client, Response};
use std::{collections::HashMap, sync::LazyLock, time::Duration};

type Key = (bool, String, u64, &'static str);

static CLIENTS: LazyLock<RwLock<HashMap<Key, Client>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

pub const USER_AGENT: &str = concat!("CtrlCtrl/", env!("CARGO_PKG_VERSION"));
pub const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
pub const MAX_API_BODY_BYTES: usize = 2 * 1024 * 1024;

static NO_REDIRECT_CLIENTS: LazyLock<RwLock<HashMap<Key, Client>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

pub fn client(use_proxy: bool, timeout_secs: u64, user_agent: &'static str) -> Result<Client, String> {
    let proxy = if use_proxy {
        config::proxy()
    } else {
        String::new()
    };
    let key: Key = (use_proxy, proxy.clone(), timeout_secs, user_agent);
    if let Some(c) = CLIENTS.read().get(&key) {
        return Ok(c.clone());
    }

    let mut b = Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(user_agent);
    if !use_proxy {
        b = b.no_proxy();
    } else if !proxy.is_empty() {
        b = b.proxy(reqwest::Proxy::all(&proxy).map_err(|_| "代理地址无效".to_string())?);
    }
    let built = b.build().map_err(|e| e.to_string())?;

    let mut guard = CLIENTS.write();
    if guard.len() >= 16 {
        guard.clear();
    }
    guard.insert(key, built.clone());
    Ok(built)
}

/// Never forward text, screenshots or credentials through redirects or proxy loopback traffic.
pub fn ai_client(timeout_secs: u64, local: bool) -> Result<Client, String> {
    no_redirect_client(timeout_secs, local, USER_AGENT)
}

/// Pooled no-redirect client with selectable User-Agent (reuses TLS/HTTP2 connections across requests).
pub fn no_redirect_client(timeout_secs: u64, local: bool, user_agent: &'static str) -> Result<Client, String> {
    let proxy = if local { String::new() } else { config::proxy() };
    let key: Key = (!local, proxy.clone(), timeout_secs, user_agent);
    if let Some(c) = NO_REDIRECT_CLIENTS.read().get(&key) {
        return Ok(c.clone());
    }
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(user_agent)
        .redirect(reqwest::redirect::Policy::none());
    if local {
        builder = builder.no_proxy();
    } else if !proxy.is_empty() {
        builder = builder.proxy(reqwest::Proxy::all(&proxy).map_err(|_| "代理地址无效".to_string())?);
    }
    let built = builder.build().map_err(|_| "无法创建网络客户端".to_string())?;
    let mut guard = NO_REDIRECT_CLIENTS.write();
    if guard.len() >= 16 {
        guard.clear();
    }
    guard.insert(key, built.clone());
    Ok(built)
}

/// Reads a response body up to `max_bytes`, avoiding unbounded memory allocation.
pub async fn read_text_limited(mut resp: Response, max_bytes: usize) -> Result<String, String> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err(format!("响应体过大 ({len} 字节)"));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "网络读取失败，请重试".to_string())? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err("响应体超出大小限制".into());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}
