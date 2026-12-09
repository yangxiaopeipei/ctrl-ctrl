//! Multi-provider FX rates cache (USD base) for the Smart Calculator & Currency Converter.
use crate::{http, paths};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};

const CACHE_TTL_MS: i64 = 12 * 3600 * 1000;
const RETRY_COOLDOWN_MS: i64 = 5 * 60 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FxRatesSnapshot {
    pub rates: HashMap<String, f64>,
    /// "live" | "cache" | "stale" | "fallback"
    pub source: String,
    /// Epoch milliseconds when rates were last fetched from an online provider (0 for fallback).
    pub updated_at: i64,
    /// Provider's own published update timestamp in epoch milliseconds, if available.
    pub provider_updated_at: Option<i64>,
}

struct MemEntry {
    checked_at: i64,
    ttl_ms: i64,
    snapshot: FxRatesSnapshot,
}

static MEM_CACHE: LazyLock<RwLock<Option<MemEntry>>> = LazyLock::new(|| RwLock::new(None));

/// Standard ISO-4217 currency codes used to filter secondary providers that mix in crypto tickers.
const ISO_FIAT_CODES: &[&str] = &[
    "AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM", "BBD", "BDT",
    "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BRL", "BSD", "BTN", "BWP", "BYN", "BZD", "CAD",
    "CDF", "CHF", "CLF", "CLP", "CNH", "CNY", "COP", "CRC", "CUP", "CVE", "CZK", "DJF", "DKK",
    "DOP", "DZD", "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "FOK", "GBP", "GEL", "GGP", "GHS",
    "GIP", "GMD", "GNF", "GTQ", "GYD", "HKD", "HNL", "HRK", "HTG", "HUF", "IDR", "ILS", "IMP",
    "INR", "IQD", "IRR", "ISK", "JEP", "JMD", "JOD", "JPY", "KES", "KGS", "KHR", "KID", "KMF",
    "KRW", "KWD", "KYD", "KZT", "LAK", "LBP", "LKR", "LRD", "LSL", "LYD", "MAD", "MDL", "MGA",
    "MKD", "MMK", "MNT", "MOP", "MRU", "MUR", "MVR", "MWK", "MXN", "MYR", "MZN", "NAD", "NGN",
    "NIO", "NOK", "NPR", "NZD", "OMR", "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR",
    "RON", "RSD", "RUB", "RWF", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD", "SHP", "SLE", "SLL",
    "SOS", "SRD", "SSP", "STN", "SYP", "SZL", "THB", "TJS", "TMT", "TND", "TOP", "TRY", "TTD",
    "TVD", "TWD", "TZS", "UAH", "UGX", "USD", "UYU", "UZS", "VES", "VND", "VUV", "WST", "XAF",
    "XCD", "XCG", "XDR", "XOF", "XPF", "YER", "ZAR", "ZMW", "ZWG", "ZWL",
];

fn is_iso_fiat(code: &str) -> bool {
    ISO_FIAT_CODES.binary_search(&code).is_ok()
}

pub fn fallback_rates() -> HashMap<String, f64> {
    HashMap::from([
        ("USD".into(), 1.0),
        ("CNY".into(), 6.68),
        ("CNH".into(), 6.68),
        ("HKD".into(), 7.84),
        ("MOP".into(), 8.07),
        ("TWD".into(), 32.95),
        ("JPY".into(), 160.86),
        ("KRW".into(), 1326.8),
        ("EUR".into(), 0.922),
        ("GBP".into(), 0.768),
        ("TRY".into(), 50.90),
        ("CHF".into(), 0.849),
        ("AUD".into(), 1.508),
        ("CAD".into(), 1.424),
        ("NZD".into(), 1.843),
        ("SGD".into(), 1.294),
        ("THB".into(), 34.04),
        ("MYR".into(), 4.163),
        ("VND".into(), 26170.0),
        ("IDR".into(), 18429.0),
        ("PHP".into(), 63.98),
        ("INR".into(), 93.08),
        ("PKR".into(), 276.5),
        ("BDT".into(), 125.23),
        ("LKR".into(), 332.77),
        ("NPR".into(), 148.9),
        ("KHR".into(), 4010.0),
        ("LAK".into(), 21800.0),
        ("MMK".into(), 2100.0),
        ("MNT".into(), 3450.0),
        ("RUB".into(), 83.04),
        ("BYN".into(), 3.27),
        ("UAH".into(), 45.21),
        ("KZT".into(), 455.66),
        ("UZS".into(), 12850.0),
        ("GEL".into(), 2.75),
        ("AZN".into(), 1.70),
        ("PLN".into(), 4.082),
        ("SEK".into(), 10.33),
        ("NOK".into(), 9.82),
        ("DKK".into(), 6.885),
        ("CZK".into(), 22.43),
        ("HUF".into(), 339.9),
        ("RON".into(), 4.917),
        ("BGN".into(), 1.803),
        ("ISK".into(), 126.17),
        ("RSD".into(), 108.1),
        ("AED".into(), 3.6725),
        ("SAR".into(), 3.75),
        ("QAR".into(), 3.64),
        ("KWD".into(), 0.3108),
        ("OMR".into(), 0.3845),
        ("BHD".into(), 0.376),
        ("JOD".into(), 0.709),
        ("ILS".into(), 3.27),
        ("EGP".into(), 54.0),
        ("LBP".into(), 89500.0),
        ("SYP".into(), 121.8),
        ("ZAR".into(), 17.37),
        ("NGN".into(), 1361.7),
        ("KES".into(), 129.0),
        ("MAD".into(), 9.85),
        ("BRL".into(), 5.589),
        ("MXN".into(), 19.57),
        ("ARS".into(), 1617.6),
        ("CLP".into(), 1028.8),
        ("COP".into(), 3440.1),
        ("PEN".into(), 3.482),
        ("UYU".into(), 42.5),
        ("DOP".into(), 60.5),
        ("CRC".into(), 510.0),
    ])
}

pub async fn get_rates(force_refresh: bool) -> FxRatesSnapshot {
    let now = paths::now_ms();

    if !force_refresh {
        if let Some(entry) = MEM_CACHE.read().as_ref() {
            if now - entry.checked_at < entry.ttl_ms {
                let mut snap = entry.snapshot.clone();
                if snap.source == "live" {
                    snap.source = "cache".into();
                }
                return snap;
            }
        }
    }

    let cache_path = paths::data_dir().join("fx.json");
    let disk_cache = std::fs::read_to_string(&cache_path)
        .ok()
        .and_then(|raw| parse_disk_cache(&raw));

    if !force_refresh {
        if let Some((updated_at, provider_updated_at, map)) = disk_cache.as_ref() {
            if now - *updated_at < CACHE_TTL_MS {
                let snap = FxRatesSnapshot {
                    rates: map.clone(),
                    source: "cache".into(),
                    updated_at: *updated_at,
                    provider_updated_at: *provider_updated_at,
                };
                *MEM_CACHE.write() = Some(MemEntry {
                    checked_at: now,
                    ttl_ms: CACHE_TTL_MS - (now - *updated_at).max(0),
                    snapshot: snap.clone(),
                });
                return snap;
            }
        }
    }

    if let Some((map, provider_updated_at)) = fetch_live_rates().await {
        let fetched_at = paths::now_ms();
        let stored = serde_json::json!({
            "ts": fetched_at,
            "updated_at": fetched_at,
            "provider_updated_at": provider_updated_at,
            "rates": &map,
        });
        let _ = std::fs::write(&cache_path, stored.to_string());
        let snap = FxRatesSnapshot {
            rates: map,
            source: "live".into(),
            updated_at: fetched_at,
            provider_updated_at,
        };
        *MEM_CACHE.write() = Some(MemEntry {
            checked_at: fetched_at,
            ttl_ms: CACHE_TTL_MS,
            snapshot: snap.clone(),
        });
        return snap;
    }

    // Network fetch failed: prefer stale disk cache or previous memory cache before built-in fallback.
    if let Some((updated_at, provider_updated_at, map)) = disk_cache {
        let snap = FxRatesSnapshot {
            rates: map,
            source: "stale".into(),
            updated_at,
            provider_updated_at,
        };
        *MEM_CACHE.write() = Some(MemEntry {
            checked_at: now,
            ttl_ms: RETRY_COOLDOWN_MS,
            snapshot: snap.clone(),
        });
        return snap;
    }

    if let Some(prev) = MEM_CACHE.read().as_ref() {
        if prev.snapshot.updated_at > 0 {
            let mut snap = prev.snapshot.clone();
            snap.source = "stale".into();
            return snap;
        }
    }

    let snap = FxRatesSnapshot {
        rates: fallback_rates(),
        source: "fallback".into(),
        updated_at: 0,
        provider_updated_at: None,
    };
    *MEM_CACHE.write() = Some(MemEntry {
        checked_at: now,
        ttl_ms: RETRY_COOLDOWN_MS,
        snapshot: snap.clone(),
    });
    snap
}

async fn fetch_live_rates() -> Option<(HashMap<String, f64>, Option<i64>)> {
    let client = http::client(true, 6, "CtrlCtrl/0.1").ok()?;

    // Primary: ExchangeRate-API Open Access (clean 166 ISO-4217 fiat currencies + update timestamp).
    if let Some(res) = fetch_er_api(&client, "https://open.er-api.com/v6/latest/USD").await {
        return Some(res);
    }

    // Backup #1: fawazahmed0 currency-api on jsDelivr CDN (fast & widely reachable).
    if let Some(res) = fetch_fawaz_api(
        &client,
        "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json",
    )
    .await
    {
        return Some(res);
    }

    // Backup #2: Cloudflare Pages mirror of currency-api.
    fetch_fawaz_api(
        &client,
        "https://latest.currency-api.pages.dev/v1/currencies/usd.json",
    )
    .await
}

async fn fetch_er_api(client: &reqwest::Client, url: &str) -> Option<(HashMap<String, f64>, Option<i64>)> {
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = http::read_text_limited(resp, http::MAX_API_BODY_BYTES).await.ok()?;
    parse_er_api(&body)
}

async fn fetch_fawaz_api(client: &reqwest::Client, url: &str) -> Option<(HashMap<String, f64>, Option<i64>)> {
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = http::read_text_limited(resp, http::MAX_API_BODY_BYTES).await.ok()?;
    parse_fawaz_api(&body)
}

fn parse_er_api(body: &str) -> Option<(HashMap<String, f64>, Option<i64>)> {
    let v: Value = serde_json::from_str(body).ok()?;
    let mut map = parse_map(&v["rates"], false)?;
    map.entry("USD".into()).or_insert(1.0);
    if !map.contains_key("CNY") || map.len() < 20 {
        return None;
    }
    let provider_ts = v["time_last_update_unix"]
        .as_i64()
        .filter(|&ts| ts > 0)
        .map(|ts| ts.saturating_mul(1000));
    Some((map, provider_ts))
}

fn parse_fawaz_api(body: &str) -> Option<(HashMap<String, f64>, Option<i64>)> {
    let v: Value = serde_json::from_str(body).ok()?;
    let mut map = parse_map(&v["usd"], true)?;
    map.insert("USD".into(), 1.0);
    if !map.contains_key("CNY") || map.len() < 20 {
        return None;
    }
    Some((map, None))
}

fn parse_disk_cache(raw: &str) -> Option<(i64, Option<i64>, HashMap<String, f64>)> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let updated_at = v["updated_at"]
        .as_i64()
        .or_else(|| v["ts"].as_i64())
        .filter(|&ts| ts > 0)?;
    let provider_updated_at = v["provider_updated_at"].as_i64().filter(|&ts| ts > 0);
    let map = parse_map(&v["rates"], false)?;
    Some((updated_at, provider_updated_at, map))
}

fn parse_map(v: &Value, fiat_only: bool) -> Option<HashMap<String, f64>> {
    let obj = v.as_object()?;
    let mut map = HashMap::with_capacity(obj.len().min(ISO_FIAT_CODES.len()));
    for (k, val) in obj {
        let Some(n) = val.as_f64() else {
            continue;
        };
        if !n.is_finite() || n <= 0.0 {
            continue;
        }
        let code = k.to_uppercase();
        if code.len() != 3 || !code.bytes().all(|b| b.is_ascii_uppercase()) {
            continue;
        }
        if fiat_only && !is_iso_fiat(&code) {
            continue;
        }
        map.insert(code, n);
    }
    (!map.is_empty()).then_some(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_fiat_codes_are_sorted() {
        assert!(ISO_FIAT_CODES.windows(2).all(|w| w[0] < w[1]));
        assert!(is_iso_fiat("TRY"));
        assert!(is_iso_fiat("CNY"));
        assert!(is_iso_fiat("USD"));
        assert!(!is_iso_fiat("BTC"));
        assert!(!is_iso_fiat("ETH"));
    }

    #[test]
    fn fallback_rates_has_try_and_valid_values() {
        let rates = fallback_rates();
        assert!(rates.len() >= 60);
        assert_eq!(rates.get("USD"), Some(&1.0));
        assert!(rates.get("TRY").is_some_and(|&v| v > 1.0));
        assert!(rates.get("CNY").is_some_and(|&v| v > 1.0));
        assert!(rates.values().all(|&v| v.is_finite() && v > 0.0));
    }

    #[test]
    fn parse_fawaz_filters_crypto_and_keeps_fiat() {
        let mut pairs = vec![
            r#""usd": 1"#,
            r#""cny": 6.67"#,
            r#""try": 50.85"#,
            r#""btc": 0.00001"#,
            r#""1inch": 2.5"#,
            r#""eur": 0.92"#,
            r#""gbp": 0.77"#,
            r#""jpy": 160.8"#,
            r#""hkd": 7.84"#,
            r#""krw": 1326.0"#,
            r#""twd": 32.9"#,
            r#""aud": 1.51"#,
            r#""cad": 1.42"#,
            r#""sgd": 1.29"#,
            r#""chf": 0.85"#,
            r#""thb": 34.0"#,
            r#""myr": 4.16"#,
            r#""php": 64.0"#,
            r#""brl": 5.59"#,
            r#""aed": 3.67"#,
            r#""sar": 3.75"#,
            r#""pln": 4.08"#,
            r#""zero": 0"#,
            r#""neg": -1"#,
        ];
        let body = format!(r#"{{"date":"2026-12-03","usd":{{{}}}}}"#, pairs.drain(..).collect::<Vec<_>>().join(","));
        let (map, _) = parse_fawaz_api(&body).expect("should parse");
        assert_eq!(map.get("TRY"), Some(&50.85));
        assert_eq!(map.get("CNY"), Some(&6.67));
        assert!(!map.contains_key("BTC"));
        assert!(!map.contains_key("1INCH"));
    }

    #[test]
    fn parse_disk_cache_supports_legacy_and_new() {
        let legacy = r#"{"ts":1700000000000,"rates":{"USD":1,"TRY":50.9,"CNY":6.68}}"#;
        let (ts, prov, map) = parse_disk_cache(legacy).expect("legacy cache");
        assert_eq!(ts, 1700000000000);
        assert_eq!(prov, None);
        assert_eq!(map.get("TRY"), Some(&50.9));

        let modern = r#"{"updated_at":1796256151000,"provider_updated_at":1796256000000,"rates":{"USD":1,"TRY":50.9}}"#;
        let (ts2, prov2, map2) = parse_disk_cache(modern).expect("modern cache");
        assert_eq!(ts2, 1796256151000);
        assert_eq!(prov2, Some(1796256000000));
        assert_eq!(map2.get("TRY"), Some(&50.9));
    }
}
