//! Standalone IP & Network Tool: instant Win32 LAN interfaces, direct/proxy public IP, DNS & IP geo lookup.
use crate::config;
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs, UdpSocket};
use windows::Win32::Foundation::ERROR_BUFFER_OVERFLOW;
use windows::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_INCLUDE_PREFIX,
    IF_TYPE_ETHERNET_CSMACD, IF_TYPE_IEEE80211, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
};
use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows::Win32::Networking::WinSock::{
    AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6,
};

#[derive(Serialize, Clone, Debug)]
pub struct NetAdapterInfo {
    pub name: String,
    pub desc: String,
    pub ipv4: String,
    pub prefix: u8,
    pub ipv6: Option<String>,
    pub gateway: Option<String>,
    pub dns: Vec<String>,
    pub mac: Option<String>,
    pub is_virtual: bool,
    pub is_primary: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct LocalNetInfo {
    pub hostname: String,
    pub primary_ipv4: Option<String>,
    pub primary_gateway: Option<String>,
    pub adapters: Vec<NetAdapterInfo>,
}

#[derive(Serialize, Clone, Debug)]
pub struct IpGeo {
    pub ip: String,
    pub location: String,
    pub isp: String,
    pub source: String,
}

pub async fn public_direct() -> Option<IpGeo> {
    let direct_client = build_client(false, 4)?;
    if let Some(g) = fetch_baidu_direct(&direct_client).await {
        return Some(g);
    }
    if let Some(g) = fetch_ipip_direct(&direct_client).await {
        return Some(g);
    }
    let geo_client = build_client(true, 4)?;
    fetch_ipw_direct(&direct_client, &geo_client).await
}

pub async fn public_exit() -> Option<IpGeo> {
    let proxy_client = build_client(true, 5)?;
    if let Some((g, _)) = fetch_ipwho(&proxy_client, "").await {
        return Some(g);
    }
    fetch_ipinfo_fallback(&proxy_client).await
}

#[derive(Serialize, Clone, Debug)]
pub struct IpLookupResult {
    pub host: String,
    pub ip: String,
    pub resolved: Vec<String>,
    pub location: String,
    pub isp: String,
    pub asn: String,
    pub source: String,
}

fn is_virtual_or_tun(alias: &str, desc: &str, ipv4: &str, mac: Option<&str>, hw: bool) -> bool {
    if !hw {
        return true;
    }
    // 198.18.0.0/15 (Clash/Mihomo/Sing-box Fake-IP TUN) & 100.64.0.0/10 (Tailscale/CGNAT)
    if let Ok(IpAddr::V4(v4)) = ipv4.parse::<IpAddr>() {
        let o = v4.octets();
        if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
            return true;
        }
        if o[0] == 100 && (64..=127).contains(&o[1]) {
            return true;
        }
    }
    if mac.map(|m| m.trim().is_empty()).unwrap_or(true) {
        return true;
    }
    let lower = format!("{alias} {desc}").to_lowercase();
    const VIRT_KEYWORDS: &[&str] = &[
        "clash", "flclash", "mihomo", "meta", "tunnel", "wintun", "sing-box", "singbox",
        "nekoray", "v2ray", "xray", "wireguard", "tailscale", "zerotier", "tap-windows",
        "openvpn", "vpn", "radmin", "hamachi", "wsl", "hyper-v", "vethernet", "docker",
        "vmware", "virtualbox", "virtual", "loopback", "npcap",
    ];
    VIRT_KEYWORDS.iter().any(|k| lower.contains(k))
}

fn is_rfc1918_lan(ipv4: &str) -> bool {
    if let Ok(IpAddr::V4(v4)) = ipv4.parse::<IpAddr>() {
        let o = v4.octets();
        return (o[0] == 192 && o[1] == 168)
            || o[0] == 10
            || (o[0] == 172 && (16..=31).contains(&o[1]));
    }
    false
}

fn detect_outbound_ipv4() -> Option<String> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("223.5.5.5:53").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_loopback() => Some(v4.to_string()),
        _ => None,
    }
}

unsafe fn sockaddr_to_ip(sa: *const SOCKADDR) -> Option<IpAddr> {
    if sa.is_null() {
        return None;
    }
    let fam = (*sa).sa_family;
    if fam == AF_INET {
        let sin = &*(sa as *const SOCKADDR_IN);
        let b = sin.sin_addr.S_un.S_un_b;
        Some(IpAddr::V4(Ipv4Addr::new(b.s_b1, b.s_b2, b.s_b3, b.s_b4)))
    } else if fam == AF_INET6 {
        let sin6 = &*(sa as *const SOCKADDR_IN6);
        Some(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.u.Byte)))
    } else {
        None
    }
}

/// Reads active network interfaces directly via Win32 `GetAdaptersAddresses` (<1ms, zero PowerShell).
pub fn local_info() -> LocalNetInfo {
    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "localhost".into());
    let udp_outbound = detect_outbound_ipv4();

    let mut adapters = Vec::new();
    unsafe {
        let flags = GAA_FLAG_INCLUDE_PREFIX | GAA_FLAG_INCLUDE_GATEWAYS;
        let mut buf_len: u32 = 32 * 1024;
        let mut buf = vec![0u8; buf_len as usize];

        let mut ret = 0u32;
        for _ in 0..3 {
            ret = GetAdaptersAddresses(
                AF_UNSPEC.0 as u32,
                flags,
                None,
                Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                &mut buf_len,
            );
            if ret != ERROR_BUFFER_OVERFLOW.0 {
                break;
            }
            buf.resize(buf_len as usize, 0);
        }

        if ret == 0 {
            let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
            while !cur.is_null() {
                let a = &*cur;
                cur = a.Next;

                if a.OperStatus != IfOperStatusUp || a.IfType == IF_TYPE_SOFTWARE_LOOPBACK {
                    continue;
                }

                let mut ipv4: Option<(String, u8)> = None;
                let mut ipv6_global: Option<String> = None;
                let mut ipv6_any: Option<String> = None;

                let mut u = a.FirstUnicastAddress;
                while !u.is_null() {
                    let ua = &*u;
                    u = ua.Next;
                    if let Some(ip) = sockaddr_to_ip(ua.Address.lpSockaddr) {
                        match ip {
                            IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() => {
                                if ipv4.is_none() {
                                    ipv4 = Some((v4.to_string(), ua.OnLinkPrefixLength));
                                }
                            }
                            IpAddr::V6(v6) if !v6.is_loopback() => {
                                let s = v6.to_string();
                                if !s.to_lowercase().starts_with("fe80") && ipv6_global.is_none() {
                                    ipv6_global = Some(s);
                                } else if ipv6_any.is_none() {
                                    ipv6_any = Some(s);
                                }
                            }
                            _ => {}
                        }
                    }
                }

                let Some((v4_str, prefix)) = ipv4 else {
                    continue;
                };

                let mut gateway: Option<String> = None;
                let mut g = a.FirstGatewayAddress;
                while !g.is_null() {
                    let ga = &*g;
                    g = ga.Next;
                    if let Some(IpAddr::V4(gw4)) = sockaddr_to_ip(ga.Address.lpSockaddr) {
                        if !gw4.is_unspecified() {
                            gateway = Some(gw4.to_string());
                            break;
                        }
                    }
                }

                let mut dns = Vec::new();
                let mut d = a.FirstDnsServerAddress;
                while !d.is_null() {
                    let da = &*d;
                    d = da.Next;
                    if let Some(IpAddr::V4(d4)) = sockaddr_to_ip(da.Address.lpSockaddr) {
                        let s = d4.to_string();
                        if !dns.contains(&s) {
                            dns.push(s);
                        }
                    }
                }

                let mac_len = (a.PhysicalAddressLength as usize).min(a.PhysicalAddress.len());
                let mac = if mac_len >= 6 && a.PhysicalAddress[..mac_len].iter().any(|&b| b != 0) {
                    Some(
                        a.PhysicalAddress[..mac_len]
                            .iter()
                            .map(|b| format!("{b:02X}"))
                            .collect::<Vec<_>>()
                            .join("-"),
                    )
                } else {
                    None
                };

                let name = a.FriendlyName.to_string().unwrap_or_else(|_| "网卡".into());
                let desc = a.Description.to_string().unwrap_or_default();
                // Ethernet (6), Wi-Fi (71), WWAN (243/244)
                let hw = matches!(a.IfType, IF_TYPE_ETHERNET_CSMACD | IF_TYPE_IEEE80211 | 243 | 244);
                let is_virtual = is_virtual_or_tun(&name, &desc, &v4_str, mac.as_deref(), hw);

                adapters.push(NetAdapterInfo {
                    name,
                    desc,
                    ipv4: v4_str,
                    prefix,
                    ipv6: ipv6_global.or(ipv6_any),
                    gateway,
                    dns,
                    mac,
                    is_virtual,
                    is_primary: false,
                });
            }
        }
    }

    // Physical LAN/WLAN interfaces with gateway & RFC1918 IP strictly precede virtual/TUN interfaces
    adapters.sort_by_key(|a| {
        let matches_udp = udp_outbound.as_deref() == Some(a.ipv4.as_str());
        (
            a.is_virtual,
            a.gateway.is_none(),
            !is_rfc1918_lan(&a.ipv4),
            !matches_udp,
        )
    });

    if let Some(first) = adapters.first_mut() {
        first.is_primary = true;
    }

    let primary_adapter = adapters.first();
    let primary_ipv4 = primary_adapter.map(|a| a.ipv4.clone()).or_else(|| {
        udp_outbound.filter(|ip| !ip.starts_with("198.18.") && !ip.starts_with("198.19."))
    });
    let primary_gateway = primary_adapter.and_then(|a| a.gateway.clone());

    LocalNetInfo {
        hostname,
        primary_ipv4,
        primary_gateway,
        adapters,
    }
}

fn build_client(use_proxy: bool, timeout_secs: u64) -> Option<Client> {
    let mut builder = Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .user_agent("curl/8.5.0")
        .https_only(true);
    if !use_proxy {
        builder = builder.no_proxy();
    } else {
        let proxy = config::proxy();
        if !proxy.is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(&proxy).ok()?);
        }
    }
    builder.build().ok()
}

/// Mainland China direct endpoint #1: Baidu Cloud Geo API (.baidubce.com -> routed DIRECT in Clash/TUN).
async fn fetch_baidu_direct(c: &Client) -> Option<IpGeo> {
    let v: Value = c
        .get("https://qifu-api.baidubce.com/ip/local/geo/v1/district")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let ip = v.get("ip")?.as_str()?.trim().to_string();
    if ip.is_empty() {
        return None;
    }
    let data = v.get("data");
    let loc: Vec<&str> = ["country", "prov", "city"]
        .iter()
        .filter_map(|k| {
            data.and_then(|d| d.get(*k))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .collect();
    let isp = data
        .and_then(|d| d.get("isp").or_else(|| d.get("owner")))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    Some(IpGeo {
        ip,
        location: loc.join(" "),
        isp,
        source: "Baidu Qifu".into(),
    })
}

/// Mainland China direct endpoint #2: IPIP.net (.net CN direct rule).
async fn fetch_ipip_direct(c: &Client) -> Option<IpGeo> {
    let v: Value = c
        .get("https://myip.ipip.net/json")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let data = v.get("data")?;
    let ip = data.get("ip")?.as_str()?.trim().to_string();
    let loc_arr = data.get("location")?.as_array()?;
    let parts: Vec<&str> = loc_arr
        .iter()
        .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .collect();
    let (loc, isp) = if parts.len() >= 2 {
        (parts[..parts.len() - 1].join(" "), parts[parts.len() - 1].to_string())
    } else {
        (parts.join(" "), String::new())
    };
    Some(IpGeo {
        ip,
        location: loc,
        isp,
        source: "IPIP.net".into(),
    })
}

/// Mainland China direct endpoint #3: 4.ipw.cn plain IPv4 + geo lookup by explicit IP.
async fn fetch_ipw_direct(direct_c: &Client, geo_c: &Client) -> Option<IpGeo> {
    let raw = direct_c
        .get("https://4.ipw.cn")
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let ip = raw.trim();
    if ip.parse::<Ipv4Addr>().is_err() {
        return None;
    }
    if let Some((mut geo, _)) = fetch_ipwho(geo_c, ip).await {
        geo.source = "ipw.cn / ipwho.is".into();
        return Some(geo);
    }
    Some(IpGeo {
        ip: ip.to_string(),
        location: String::new(),
        isp: String::new(),
        source: "ipw.cn".into(),
    })
}

/// Global HTTPS Geo API (port 443, zh-CN supported, works cleanly through TUN & HTTP proxies).
async fn fetch_ipwho(c: &Client, target: &str) -> Option<(IpGeo, String)> {
    let url = if target.is_empty() {
        "https://ipwho.is/?lang=zh-CN".to_string()
    } else {
        format!("https://ipwho.is/{target}?lang=zh-CN")
    };
    let v: Value = c.get(url).send().await.ok()?.json().await.ok()?;
    if v.get("success").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let ip = v.get("ip")?.as_str()?.trim().to_string();
    let loc: Vec<&str> = ["country", "region", "city"]
        .iter()
        .filter_map(|k| v.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
        .collect();
    let conn = v.get("connection");
    let isp = conn
        .and_then(|x| x.get("org").and_then(Value::as_str).filter(|s| !s.trim().is_empty()))
        .or_else(|| conn.and_then(|x| x.get("isp").and_then(Value::as_str)))
        .unwrap_or("")
        .trim()
        .to_string();
    let asn = conn
        .and_then(|x| x.get("asn"))
        .and_then(Value::as_i64)
        .map(|n| format!("AS{n}"))
        .unwrap_or_default();
    Some((
        IpGeo {
            ip,
            location: loc.join(" "),
            isp,
            source: "ipwho.is".into(),
        },
        asn,
    ))
}

async fn fetch_ipinfo_fallback(c: &Client) -> Option<IpGeo> {
    let v: Value = c
        .get("https://ipinfo.io/json")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let ip = v.get("ip")?.as_str()?.to_string();
    let loc: Vec<&str> = ["country", "region", "city"]
        .iter()
        .filter_map(|k| v.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
        .collect();
    let isp = v.get("org").and_then(Value::as_str).unwrap_or("").to_string();
    Some(IpGeo {
        ip,
        location: loc.join(" "),
        isp,
        source: "ipinfo.io".into(),
    })
}

fn clean_host(raw: &str) -> String {
    let s = raw.trim();
    let lower = s.to_ascii_lowercase();
    let without_scheme = if lower.starts_with("https://") {
        &s[8..]
    } else if lower.starts_with("http://") {
        &s[7..]
    } else {
        s
    };
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(rest) = authority.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return rest[..end].to_string();
        }
    }
    if authority.matches(':').count() == 1 {
        authority.split(':').next().unwrap_or(authority).to_string()
    } else {
        authority.trim_matches(['[', ']']).to_string()
    }
}

// Do not send local or special-use addresses to an external geolocation service.
fn local_address_kind(ip: IpAddr) -> Option<&'static str> {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            if ip.is_loopback() { Some("回环地址") }
            else if ip.is_private() { Some("私有局域网地址") }
            else if ip.is_link_local() { Some("链路本地地址") }
            else if a == 0 || a >= 224 || (a == 100 && (64..=127).contains(&b))
                || (a == 192 && b == 0 && (c == 0 || c == 2))
                || (a == 192 && b == 88 && c == 99)
                || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
                || (a == 203 && b == 0 && c == 113) { Some("保留或特殊用途地址") }
            else { None }
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() { return local_address_kind(IpAddr::V4(v4)); }
            let s = ip.segments();
            if ip.is_loopback() { Some("回环地址") }
            else if s[0] & 0xfe00 == 0xfc00 { Some("私有局域网地址") }
            else if s[0] & 0xffc0 == 0xfe80 { Some("链路本地地址") }
            else if s[0] & 0xe000 != 0x2000 || (s[0] == 0x2001 && (s[1] == 0x0db8 || s[1] < 0x0200))
                || (s[0] == 0x3fff && s[1] & 0xf000 == 0) { Some("保留或特殊用途地址") }
            else { None }
        }
    }
}

pub async fn lookup(target: &str) -> Result<IpLookupResult, String> {
    let host = clean_host(target);
    if host.is_empty() {
        return Err("请输入要查询的 IP 或域名".into());
    }

    let mut resolved = Vec::new();
    let query_ip = if let Ok(ip) = host.parse::<IpAddr>() {
        ip.to_string()
    } else {
        let h = host.clone();
        let addrs = tauri::async_runtime::spawn_blocking(move || (h.as_str(), 80u16).to_socket_addrs())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("DNS 解析失败 ({host}): {e}"))?;
        for a in addrs {
            let s = a.ip().to_string();
            if !resolved.contains(&s) {
                resolved.push(s);
            }
        }
        resolved
            .iter()
            .find(|s| !s.contains(':'))
            .or_else(|| resolved.first())
            .cloned()
            .ok_or_else(|| format!("未解析到 {host} 的 IP 记录"))?
    };

    if let Some(kind) = query_ip.parse::<IpAddr>().ok().and_then(local_address_kind) {
        return Ok(IpLookupResult {
            host, ip: query_ip, resolved, location: kind.into(),
            isp: String::new(), asn: String::new(), source: "本地分类".into(),
        });
    }
    let client = build_client(true, 5);
    if let Some((geo, asn)) = match client { Some(client) => fetch_ipwho(&client, &query_ip).await, None => None } {
        return Ok(IpLookupResult {
            host,
            ip: geo.ip,
            resolved,
            location: if geo.location.is_empty() {
                "局域网 / 保留地址".into()
            } else {
                geo.location
            },
            isp: geo.isp,
            asn,
            source: geo.source,
        });
    }
    Ok(IpLookupResult {
        host,
        ip: query_ip,
        resolved,
        location: "暂未查到归属地".into(),
        isp: String::new(),
        asn: String::new(),
        source: String::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn win32_local_info_is_fast_and_filters_tun() {
        assert!(is_virtual_or_tun("FlClash", "Meta Tunnel", "198.18.0.1", None, false));
        assert!(!is_virtual_or_tun(
            "WLAN",
            "MediaTek Wi-Fi 7 MT7925 Wireless LAN Card",
            "192.168.31.14",
            Some("44-F7-9F-A4-42-17"),
            true
        ));

        let t0 = Instant::now();
        let info = local_info();
        let ms = t0.elapsed().as_millis();
        println!("local_info() took {ms}ms: primary={:?}, adapters={:?}", info.primary_ipv4, info.adapters);
        assert!(ms < 500, "Win32 GetAdaptersAddresses should complete in <500ms, got {ms}ms");
        if let Some(ip) = &info.primary_ipv4 {
            assert!(!ip.starts_with("198.18."), "Primary LAN IP must not be Clash TUN 198.18.x.x");
        }
    }

    #[test]
    fn local_and_reserved_addresses_stay_offline() {
        for ip in ["127.0.0.1", "10.2.3.4", "169.254.1.2", "100.64.0.1", "198.18.0.1", "192.0.2.1", "224.0.0.1", "::", "::1", "fe80::1", "fc00::1", "2001:db8::1", "::ffff:192.168.1.1"] {
            assert!(local_address_kind(ip.parse().unwrap()).is_some(), "{ip}");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(local_address_kind(ip.parse().unwrap()).is_none(), "{ip}");
        }
    }

    #[test]
    fn clean_host_handles_schemes_queries_and_ipv6_ports() {
        assert_eq!(clean_host("HTTP://Example.COM:8080/path?x=1"), "Example.COM");
        assert_eq!(clean_host("https://github.com?tab=1#top"), "github.com");
        assert_eq!(clean_host("[2001:db8::1]:443"), "2001:db8::1");
        assert_eq!(clean_host("2001:db8::1"), "2001:db8::1");
    }
}
