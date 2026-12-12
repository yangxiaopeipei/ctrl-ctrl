import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errText } from "./api";
import type { IpGeo, IpLookupResult, LocalNetInfo } from "./api";
import type { ViewProps } from "./Launcher";
import { ActionDock, CopyIcon, GlobeIcon, PasteIcon, RefreshIcon } from "./ui";

function intToIpv4(u: number): string {
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

export interface IpCardRow {
  key: string;
  label: string;
  val: string;
  sub?: string;
  copyVal: string;
}

export function parseCidr(raw: string): IpCardRow[] | null {
  const m = raw.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!m) return null;
  const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  const prefix = Number(m[5]);
  if (octs.some((o) => o < 0 || o > 255) || prefix < 0 || prefix > 32) return null;

  const ip = (((octs[0] << 24) | (octs[1] << 16) | (octs[2] << 8) | octs[3]) >>> 0);
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const wildcard = (~mask) >>> 0;
  const net = (ip & mask) >>> 0;
  const bcast = (net | wildcard) >>> 0;
  const first = prefix >= 31 ? net : ((net + 1) >>> 0);
  const last = prefix >= 31 ? bcast : ((bcast - 1) >>> 0);
  const hosts = prefix === 32 ? 1 : prefix === 31 ? 2 : Math.pow(2, 32 - prefix) - 2;

  return [
    { key: "net", label: "网络地址 (Network)", val: `${intToIpv4(net)}/${prefix}`, copyVal: intToIpv4(net) },
    { key: "mask", label: "子网掩码 (Netmask)", val: intToIpv4(mask), copyVal: intToIpv4(mask) },
    ...(prefix < 31 ? [{ key: "bcast", label: "广播地址 (Broadcast)", val: intToIpv4(bcast), copyVal: intToIpv4(bcast) }] : []),
    { key: "wild", label: "反掩码 (Wildcard)", val: intToIpv4(wildcard), copyVal: intToIpv4(wildcard) },
    { key: "range", label: "可用主机范围", val: `${intToIpv4(first)} - ${intToIpv4(last)}`, sub: prefix === 31 ? "点对点链路可使用两个地址（RFC 3021）" : prefix === 32 ? "单主机地址" : undefined, copyVal: `${intToIpv4(first)}-${intToIpv4(last)}` },
    { key: "count", label: "可用主机数量", val: hosts.toLocaleString(), copyVal: String(hosts) },
  ];
}

function sourceLabel(value: unknown): string {
  const source = (value as { source?: string }).source;
  return source ? `来源：${source}` : "";
}

let cachedLocal: LocalNetInfo | null = null;
let cachedDirect: IpGeo | null = null;
let cachedExit: IpGeo | null = null;

export default function IpView({ query, config, keyRef, showSeq, notify, enterMode }: ViewProps) {
  const autoPublic = config.ip_auto_public;
  const [local, setLocal] = useState<LocalNetInfo | null>(cachedLocal);
  const [localLoading, setLocalLoading] = useState<boolean>(!cachedLocal);
  const [direct, setDirect] = useState<IpGeo | null>(autoPublic ? cachedDirect : null);
  const [directLoading, setDirectLoading] = useState<boolean>(autoPublic && !cachedDirect);
  const [exit, setExit] = useState<IpGeo | null>(autoPublic ? cachedExit : null);
  const [exitLoading, setExitLoading] = useState<boolean>(autoPublic && !cachedExit);

  const [lookup, setLookup] = useState<IpLookupResult | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupErr, setLookupErr] = useState("");
  const reqSeq = useRef(0);
  const lastRefreshAt = useRef(0);
  const retryTimers = useRef<number[]>([]);

  const clearRetryTimers = useCallback(() => {
    for (const id of retryTimers.current) clearTimeout(id);
    retryTimers.current = [];
  }, []);

  const q = query.trim();
  const cidrRows = useMemo(() => (q ? parseCidr(q) : null), [q]);
  const invalidCidr = /^\d[\d.]*\//.test(q) && !cidrRows;
  const pubLoading = directLoading || exitLoading;

  const refreshOverview = useCallback((manual = false) => {
    clearRetryTimers();
    const seq = ++reqSeq.current;
    lastRefreshAt.current = Date.now();
    setLocalLoading(true);
    const loadPublic = autoPublic || manual;
    setDirectLoading(loadPublic);
    setExitLoading(loadPublic);

    const schedule = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        if (reqSeq.current === seq) fn();
      }, ms);
      retryTimers.current.push(id);
    };

    const loadLocal = (retry: boolean) => {
      api
        .netLocal()
        .then((res) => {
          if (reqSeq.current !== seq) return;
          if (!res.primary_ipv4 && retry) {
            schedule(() => loadLocal(false), 600);
            return;
          }
          cachedLocal = res;
          setLocal(res);
          setLocalLoading(false);
        })
        .catch(() => {
          if (reqSeq.current === seq) setLocalLoading(false);
        });
    };

    const loadDirect = (retry: boolean) => {
      api
        .netDirect()
        .then((res) => {
          if (reqSeq.current !== seq) return;
          if (res) {
            cachedDirect = res;
            setDirect(res);
            setDirectLoading(false);
          } else if (retry) {
            schedule(() => loadDirect(false), 1000);
          } else {
            setDirectLoading(false);
          }
        })
        .catch(() => {
          if (reqSeq.current === seq) setDirectLoading(false);
        });
    };

    const loadExit = (retry: boolean) => {
      api
        .netExit()
        .then((res) => {
          if (reqSeq.current !== seq) return;
          if (res) {
            cachedExit = res;
            setExit(res);
            setExitLoading(false);
          } else if (retry) {
            schedule(() => loadExit(false), 1200);
          } else {
            setExitLoading(false);
          }
        })
        .catch(() => {
          if (reqSeq.current === seq) setExitLoading(false);
        });
    };

    loadLocal(true);
    if (loadPublic) {
      loadDirect(true);
      loadExit(true);
    }
  }, [autoPublic, clearRetryTimers]);

  useEffect(() => {
    refreshOverview();
    return () => {
      reqSeq.current++;
      clearRetryTimers();
    };
  }, [showSeq, refreshOverview, clearRetryTimers]);

  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastRefreshAt.current > 2500) {
        refreshOverview();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshOverview]);

  // Debounced IP / Domain lookup when user types non-CIDR query
  useEffect(() => {
    if (!q || cidrRows || invalidCidr) {
      setLookup(null);
      setLookupErr("");
      setLookupLoading(false);
      return;
    }
    let alive = true;
    setLookup(null);
    setLookupLoading(true);
    setLookupErr("");
    const t = window.setTimeout(() => {
      api
        .netLookup(q)
        .then((res) => {
          if (alive) setLookup(res);
        })
        .catch((e) => {
          if (alive) {
            setLookup(null);
            setLookupErr(errText(e));
          }
        })
        .finally(() => {
          if (alive) setLookupLoading(false);
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, cidrRows, invalidCidr]);

  const copy = (text: string, label = "已复制") =>
    api.copyText(text).then(() => notify(`${label}：${text}`), (e) => notify(errText(e)));
  const paste = (text: string) => api.pasteText(text).catch((e) => notify(errText(e)));

  // Overview top cards when query is empty
  const overviewCards = useMemo((): IpCardRow[] => {
    const cards: IpCardRow[] = [];
    const lan = local?.primary_ipv4 ?? (localLoading ? "获取中…" : "未连接局域网");
    const primAdapter = local?.adapters.find((a) => a.is_primary) ?? local?.adapters[0];
    cards.push({
      key: "lan",
      label: "本机局域网 IPv4",
      val: lan,
      sub: primAdapter
        ? `${primAdapter.name}${primAdapter.gateway ? ` · 网关 ${primAdapter.gateway}` : ""}`
        : local?.hostname ?? "正在读取网卡信息…",
      copyVal: local?.primary_ipv4 ?? "",
    });

    const hasTunAdapter = local?.adapters.some((a) => a.is_virtual) ?? false;
    const hasDiffProxy = Boolean(direct && exit && direct.ip !== exit.ip);
    const showSplitPublic = hasDiffProxy || (hasTunAdapter && (directLoading || exitLoading) && Boolean(direct || exit));

    if (showSplitPublic) {
      cards.push({
        key: "direct",
        label: "国内直连出口 IP",
        val: direct ? direct.ip : directLoading ? "获取中…" : "暂未获取",
        sub: direct ? [direct.location, direct.isp, sourceLabel(direct)].filter(Boolean).join(" · ") || "直连网络" : "正在检测国内直连出口…",
        copyVal: direct?.ip ?? "",
      });
      cards.push({
        key: "exit",
        label: "代理 / 国际出口 IP",
        val: exit ? exit.ip : exitLoading ? "获取中…" : "暂未获取",
        sub: exit ? [exit.location, exit.isp, sourceLabel(exit)].filter(Boolean).join(" · ") || "代理出口" : "正在检测代理出口…",
        copyVal: exit?.ip ?? "",
      });
    } else {
      const p = exit ?? direct;
      cards.push({
        key: "pub",
        label: "公网出口 IP",
        val: p ? p.ip : pubLoading ? "获取中…" : "暂未获取到公网 IP",
        sub: p ? [p.location, p.isp, sourceLabel(p)].filter(Boolean).join(" · ") : autoPublic ? "自动检测公网出口与归属地" : "自动公网查询已关闭，点击刷新可查询",
        copyVal: p?.ip ?? "",
      });
    }

    cards.push({
      key: "gw",
      label: "默认网关 / 主机名",
      val: local?.primary_gateway ?? (localLoading ? "获取中…" : "127.0.0.1"),
      sub: `${local?.hostname ?? "localhost"} · localhost (127.0.0.1)`,
      copyVal: local?.primary_gateway ?? "127.0.0.1",
    });

    return cards;
  }, [local, localLoading, direct, directLoading, exit, exitLoading, pubLoading, autoPublic]);

  const lookupCards = useMemo((): IpCardRow[] => {
    if (!lookup) return [];
    const out: IpCardRow[] = [
      { key: "ip", label: "目标 IP 地址", val: lookup.ip, copyVal: lookup.ip },
      { key: "loc", label: "地理位置", val: lookup.location || "—", sub: sourceLabel(lookup), copyVal: lookup.location },
      { key: "isp", label: "运营商 / 组织", val: lookup.isp || "—", copyVal: lookup.isp },
      { key: "asn", label: "自治系统 (ASN)", val: lookup.asn || "—", copyVal: lookup.asn },
    ];
    if (lookup.resolved.length > 0) {
      out.push({
        key: "dns",
        label: `DNS 解析记录 (${lookup.host})`,
        val: lookup.resolved.join(" , "),
        copyVal: lookup.resolved.join("\n"),
      });
    }
    return out;
  }, [lookup]);

  const activeCards = cidrRows ?? (invalidCidr ? [] : q ? lookupCards : overviewCards);
  const primaryCopy = activeCards[0]?.copyVal || "";
  const primaryLabel = cidrRows ? "复制网络地址" : q ? "复制查询 IP" : "复制局域网 IP";

  keyRef.current = (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === "r") {
      refreshOverview(true);
      notify("正在刷新本机与公网 IP…");
      return true;
    }
    if (e.key === "Enter" && primaryCopy) {
      if (e.ctrlKey) paste(primaryCopy);
      else copy(primaryCopy);
      return true;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      const target = activeCards[Number(e.key) - 1];
      if (target?.copyVal) copy(target.copyVal, target.label);
      return true;
    }
    return false;
  };

  return (
    <div className="view">
      <div className="ts-live-bar">
        <div className="ts-live-group">
          <GlobeIcon size={14} />
          <span className="ts-live-tag">
            {cidrRows
              ? `CIDR 子网划分：${q}`
              : q
                ? `IP / 域名归属与 DNS 查询：${q}`
                : `本机主机：${local?.hostname ?? "检测中…"}`}
          </span>
        </div>
        <div className="ts-live-right">
          {!q && (
            <button
              type="button"
              className="chip-mini"
              disabled={pubLoading}
              onClick={() => {
                refreshOverview(true);
                notify("正在刷新网络信息…");
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <RefreshIcon size={11} />
                {pubLoading ? "刷新中" : "刷新 (Ctrl+R)"}
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="ts-body">
        {q && !cidrRows && lookupLoading && (
          <div className="pv-skeleton" style={{ padding: "8px 4px" }}>
            <div className="skel-line w60" />
            <div className="skel-line w85" />
          </div>
        )}

        {invalidCidr && <div className="tr-error">CIDR 格式无效，请输入有效的 IPv4 地址和 0–32 前缀。</div>}
        {q && !cidrRows && lookupErr && <div className="tr-error">{lookupErr}</div>}

        {activeCards.length > 0 && (
          <div className="ts-grid">
            {activeCards.map((c, i) => (
              <div
                key={c.key}
                className="ts-card"
                onClick={() => c.copyVal && copy(c.copyVal, c.label)}
              >
                <div className="ts-card-head">
                  <span className="ts-card-label">{c.label}</span>
                  <div className="ts-card-tools" onClick={(e) => e.stopPropagation()}>
                    {i < 9 && <kbd className="row-kbd">Alt+{i + 1}</kbd>}
                    {c.copyVal && (
                      <>
                        <button type="button" className="mini-btn" title="复制" onClick={() => copy(c.copyVal, c.label)}>
                          <CopyIcon size={13} />
                        </button>
                        <button type="button" className="mini-btn" title="粘贴回原窗口" onClick={() => paste(c.copyVal)}>
                          <PasteIcon size={13} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="ts-card-val mono">{c.val}</div>
                {c.sub && <div className="ip-card-sub">{c.sub}</div>}
              </div>
            ))}
          </div>
        )}

        {!q && local && local.adapters.length > 0 && (
          <div className="ip-adapters">
            <div className="sec-header" style={{ padding: "2px 2px 6px" }}>
              活跃网络接口 ({local.adapters.length})
            </div>
            <div className="ip-adapter-list">
              {local.adapters.map((a) => (
                <div key={a.name + a.ipv4} className="ip-adapter-row">
                  <div className="ip-adapter-main">
                    <div className="ip-adapter-title">
                      <span>{a.name}</span>
                      {a.is_primary && <span className="cmd-trigger">局域网主网卡</span>}
                      {a.is_virtual && <span className="cmd-trigger">虚拟/代理</span>}
                      {a.desc && <span className="ip-adapter-desc">{a.desc}</span>}
                    </div>
                    <div className="ip-adapter-meta mono">
                      {a.gateway && <span>网关 {a.gateway}</span>}
                      {a.dns.length > 0 && <span>DNS {a.dns.slice(0, 2).join(", ")}</span>}
                      {a.mac && (
                        <button
                          type="button"
                          className="ip-copy-inline mono"
                          title="点击复制 MAC 地址"
                          onClick={() => copy(a.mac!, `${a.name} MAC`)}
                        >
                          MAC {a.mac}
                        </button>
                      )}
                      {a.ipv6 && (
                        <button
                          type="button"
                          className="ip-copy-inline mono"
                          title="点击复制 IPv6"
                          onClick={() => copy(a.ipv6!, `${a.name} IPv6`)}
                        >
                          IPv6 {a.ipv6}
                        </button>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ts-live-num mono"
                    title="点击复制该网卡 IPv4"
                    onClick={() => copy(a.ipv4, a.name)}
                  >
                    {a.ipv4}/{a.prefix}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <ActionDock
        left={
          <span className="status-pill">
            支持查公网/网卡 IP、归属地（<code>8.8.8.8</code> / <code>github.com</code>）及子网（<code>192.168.1.0/24</code>）
          </span>
        }
        actions={[
          {
            keycap: "Ctrl+R",
            label: "刷新",
            onClick: () => {
              refreshOverview(true);
              notify("正在刷新本机与公网 IP…");
            },
          },
          {
            keycap: "Ctrl+↵",
            label: "粘贴回原窗口",
            onClick: primaryCopy ? () => paste(primaryCopy) : undefined,
          },
          {
            keycap: "↵",
            label: primaryLabel,
            primary: true,
            onClick: primaryCopy ? () => copy(primaryCopy) : undefined,
          },
          {
            keycap: "Esc",
            label: query ? "清空" : "返回",
            onClick: () => (query ? enterMode("ip", "") : enterMode("search")),
          },
        ]}
      />
    </div>
  );
}
