import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, errText } from "./api";
import type { ViewProps } from "./Launcher";
import { ActionDock, CopyIcon, PasteIcon, RefreshIcon, TrashIcon } from "./ui";

export type DevTool = "json" | "codec" | "jwt" | "hash" | "gen";
export const DEV_TOOLS: { id: DevTool; name: string }[] = [
  { id: "json", name: "JSON" },
  { id: "codec", name: "Base64 / URL" },
  { id: "jwt", name: "JWT" },
  { id: "hash", name: "哈希" },
  { id: "gen", name: "UUID / 密码" },
];

export function parseDevToolInit(raw: string): { tool?: DevTool; input?: string } {
  const q = raw.trim();
  if (!q) return {};
  const m = q.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const head = (m?.[1] ?? "").toLowerCase();
  const rest = m?.[2]?.trim() || undefined;
  if (head === "json") return { tool: "json", input: rest };
  if (head === "b64" || head === "base64" || head === "url") return { tool: "codec", input: rest };
  if (head === "jwt") return { tool: "jwt", input: rest };
  if (head === "hash" || head === "md5" || head === "sha256") return { tool: "hash", input: rest };
  if (head === "uuid" || head === "pwd" || head === "password") return { tool: "gen" };
  return { input: q };
}

function b64Encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const parts: string[] = [];
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

function b64Decode(s: string): string {
  const norm = s.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function genUuid(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function genPassword(len: number, symbols: boolean): string {
  const base = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const chars = symbols ? base + "!@#$%^&*-_=+" : base;
  const limit = Math.floor(0x1_0000_0000 / chars.length) * chars.length;
  const buf = new Uint32Array(Math.max(len * 2, 32));
  let out = "";
  while (out.length < len) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < len; i++) {
      if (buf[i] < limit) out += chars[buf[i] % chars.length];
    }
  }
  return out;
}

export default function DevToolsView({
  tool,
  setTool,
  seedText,
  seedSeq,
  showSeq,
  keyRef,
  notify,
  enterMode,
}: ViewProps & {
  tool: DevTool;
  setTool: (t: DevTool) => void;
  seedText: string;
  seedSeq: number;
}) {
  const [input, setInput] = useState("");
  const [debouncedInput, setDebouncedInput] = useState("");
  const [compact, setCompact] = useState(false);
  const [codecKind, setCodecKind] = useState<"b64e" | "b64d" | "urle" | "urld">("b64e");
  const [hashResult, setHashResult] = useState<{ input: string; values?: Record<string, string>; error?: string } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [uuidCount, setUuidCount] = useState(4);
  const [uuidFormat, setUuidFormat] = useState<"standard" | "compact" | "upper">("standard");
  const [pwLen, setPwLen] = useState(20);
  const [pwSym, setPwSym] = useState(true);
  const [genSeq, setGenSeq] = useState(0);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  // Apply one-shot initial content when jumping into devtools with a payload (never clobbers live editing)
  useEffect(() => {
    if (seedSeq > 0 && seedText) {
      setInput(seedText);
    }
  }, [seedSeq, seedText]);

  // Auto-focus the tool's own textarea whenever entering or switching tools
  useEffect(() => {
    if (tool === "gen") return;
    const t = window.setTimeout(() => areaRef.current?.focus(), 20);
    return () => clearTimeout(t);
  }, [tool, showSeq]);

  // Avoid synchronous UI lag when pasting large (>10 KB) JSON/text blobs
  useEffect(() => {
    if (input.length <= 10_000) {
      setDebouncedInput(input);
      return;
    }
    const t = window.setTimeout(() => setDebouncedInput(input), 140);
    return () => clearTimeout(t);
  }, [input]);

  const src = input;
  const evalSrc = debouncedInput;
  const pending = src !== evalSrc;
  const hashes = hashResult?.input === src ? hashResult.values ?? {} : {};
  const hashError = hashResult?.input === src ? hashResult.error : undefined;

  useEffect(() => {
    if (tool !== "jwt") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tool]);

  const jsonRes = useMemo(() => {
    if (tool !== "json" || !evalSrc.trim()) return { ok: true, out: "" };
    try {
      const obj = JSON.parse(evalSrc);
      return { ok: true, out: JSON.stringify(obj, null, compact ? 0 : 2) };
    } catch (e) {
      return { ok: false, out: errText(e) };
    }
  }, [tool, evalSrc, compact]);

  const codecRes = useMemo(() => {
    if (tool !== "codec" || !evalSrc) return { ok: true, out: "" };
    try {
      if (codecKind === "b64e") return { ok: true, out: b64Encode(evalSrc) };
      if (codecKind === "b64d") return { ok: true, out: b64Decode(evalSrc) };
      if (codecKind === "urle") return { ok: true, out: encodeURIComponent(evalSrc) };
      return { ok: true, out: decodeURIComponent(evalSrc) };
    } catch (e) {
      return { ok: false, out: `解码失败：${errText(e)}` };
    }
  }, [tool, evalSrc, codecKind]);

  const jwtRes = useMemo(() => {
    if (tool !== "jwt" || !src.trim()) return null;
    const parts = src.trim().split(".");
    if (parts.length < 2) return { err: "不是有效的 JWT（需要至少包含 header.payload 两段）" };
    try {
      const header = JSON.parse(b64Decode(parts[0]));
      const payload = JSON.parse(b64Decode(parts[1]));
      const exp = typeof payload.exp === "number" ? payload.exp * 1000 : null;
      return {
        header: JSON.stringify(header, null, 2),
        payload: JSON.stringify(payload, null, 2),
        exp,
        expired: exp != null && exp <= now,
      };
    } catch (e) {
      return { err: `JWT 解析失败：${errText(e)}` };
    }
  }, [tool, src, now]);

  useEffect(() => {
    if (tool !== "hash" || !src) return;
    let alive = true;
    const t = setTimeout(() => {
      api.computeHashes(src).then(
        (values) => { if (alive) setHashResult({ input: src, values }); },
        (e) => { if (alive) setHashResult({ input: src, error: errText(e) }); },
      );
    }, 80);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [tool, src]);

  const generated = useMemo(
    () => ({
      uuids: Array.from({ length: uuidCount }, () => {
        const id = genUuid();
        return uuidFormat === "compact" ? id.replace(/-/g, "") : uuidFormat === "upper" ? id.toUpperCase() : id;
      }),
      passwords: Array.from({ length: 4 }, () => genPassword(pwLen, pwSym)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pwLen, pwSym, genSeq, uuidCount, uuidFormat],
  );

  const copy = (text: string, label = "已复制到剪贴板") =>
    text && api.copyText(text).then(() => notify(label), (e) => notify(errText(e)));
  const paste = (text: string) => text && api.pasteText(text).catch((e) => notify(errText(e)));

  const sensitive = (text: string, paste: boolean) => {
    void invoke("write_sensitive_text", { text, paste }).then(
      () => { if (!paste) notify("已复制密码，60 秒后自动清除"); },
      (e) => notify(errText(e)),
    );
  };
  const primaryOut = tool === "json" ? (!pending && jsonRes.ok ? jsonRes.out : "")
    : tool === "codec" ? (!pending && codecRes.ok ? codecRes.out : "")
    : tool === "jwt" ? (jwtRes && "payload" in jwtRes ? jwtRes.payload ?? "" : "")
    : tool === "hash" ? hashes.sha256 ?? ""
    : generated.uuids[0] ?? "";

  const cycleTool = (delta = 1) => {
    const idx = DEV_TOOLS.findIndex((t) => t.id === tool);
    const next = (idx + delta + DEV_TOOLS.length) % DEV_TOOLS.length;
    setTool(DEV_TOOLS[next].id);
  };

  keyRef.current = null;

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target instanceof Element ? e.target : null;
      const inControl = !!target?.closest('input, textarea, select, button, a[href], [contenteditable]:not([contenteditable="false"]), [role="button"]');

      if (e.key === "Escape" && !target?.closest("select")) {
        e.preventDefault();
        enterMode("search");
        return;
      }
      if (e.key === "Tab" && e.ctrlKey) {
        e.preventDefault();
        cycleTool(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.key === "Enter" && e.ctrlKey && primaryOut) {
        e.preventDefault();
        paste(primaryOut);
        return;
      }
      if (e.key === "Enter" && !inControl && primaryOut) {
        e.preventDefault();
        copy(primaryOut, tool === "gen" ? "已复制 UUID" : "已复制到剪贴板");
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c" && primaryOut) {
        e.preventDefault();
        copy(primaryOut);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const hasSubControls = tool === "json" || tool === "codec" || tool === "gen" || !!src;

  return (
    <div className="view">
      {hasSubControls && (
        <div className="subbar">
          {tool === "codec" ? (
            <div className="pill-tabs">
              {(
                [
                  ["b64e", "Base64 编码"],
                  ["b64d", "Base64 解码"],
                  ["urle", "URL 编码"],
                  ["urld", "URL 解码"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`pill-tab${codecKind === id ? " active" : ""}`}
                  onClick={() => setCodecKind(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : tool === "json" ? (
            <div className="pill-tabs">
              <button
                type="button"
                className={`pill-tab${!compact ? " active" : ""}`}
                onClick={() => setCompact(false)}
              >
                格式化美化
              </button>
              <button
                type="button"
                className={`pill-tab${compact ? " active" : ""}`}
                onClick={() => setCompact(true)}
              >
                单行压缩
              </button>
            </div>
          ) : tool === "gen" ? (
            <span className="status-pill">本地加密级随机数生成（点击行末按钮复制或粘贴）</span>
          ) : (
            <span className="status-pill">已输入 {src.length} 字符</span>
          )}

          <div className="dev-sub-right">
            {tool === "gen" && (
              <button type="button" className="link-pill" onClick={() => setGenSeq((s) => s + 1)}>
                <RefreshIcon size={13} />
                <span>重新生成</span>
              </button>
            )}
            {tool !== "gen" && src && (
              <button
                type="button"
                className="link-pill"
                onClick={() => {
                  setInput("");
                  areaRef.current?.focus();
                }}
              >
                <TrashIcon size={13} />
                <span>清空内容</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="dev-body">
        {tool === "json" && (
          <div className="dev-split">
            <textarea
              ref={areaRef}
              className="dev-area mono"
              placeholder='粘贴或输入 JSON，例如 {"name":"Ctrl Ctrl","fast":true}'
              value={src}
              onChange={(e) => setInput(e.target.value)}
            />
            <div className="dev-out-pane">
              <div className="dev-out-head">
                <span className={jsonRes.ok ? "ok-txt" : "err-txt"}>
                  {pending ? "处理中…" : src.trim() ? (jsonRes.ok ? "有效 JSON" : "格式错误") : "输出结果"}
                </span>
                {!pending && jsonRes.ok && jsonRes.out && (
                  <button type="button" className="mini-btn" title="复制" onClick={() => copy(jsonRes.out)}>
                    <CopyIcon size={13} />
                  </button>
                )}
              </div>
              <pre className={`dev-pre mono${jsonRes.ok ? "" : " err-txt"}`}>{pending ? "处理中…" : jsonRes.out || "等待输入…"}</pre>
            </div>
          </div>
        )}

        {tool === "codec" && (
          <div className="dev-split">
            <textarea
              ref={areaRef}
              className="dev-area mono"
              placeholder="输入待编码或解码的文本（完整支持 UTF-8 中文）"
              value={src}
              onChange={(e) => setInput(e.target.value)}
            />
            <div className="dev-out-pane">
              <div className="dev-out-head">
                <span>转换结果</span>
                {!pending && codecRes.ok && codecRes.out && (
                  <button type="button" className="mini-btn" onClick={() => copy(codecRes.out)}>
                    <CopyIcon size={13} />
                  </button>
                )}
              </div>
              <pre className={`dev-pre mono${codecRes.ok ? "" : " err-txt"}`}>{pending ? "处理中…" : codecRes.out || "等待输入…"}</pre>
            </div>
          </div>
        )}

        {tool === "jwt" && (
          <div className="dev-stack">
            <div className="status-pill">仅解码，未验证签名；过期时间以本机时钟为准</div>
            <textarea
              ref={areaRef}
              className="dev-area mono small-area"
              placeholder="粘贴 JWT Token（eyJhbGciOi...）"
              value={src}
              onChange={(e) => setInput(e.target.value)}
            />
            {jwtRes && "err" in jwtRes ? (
              <div className="tr-error">{jwtRes.err}</div>
            ) : jwtRes ? (
              <div className="dev-split">
                <div className="dev-out-pane">
                  <div className="dev-out-head">
                    <span>Header</span>
                    <button type="button" className="mini-btn" onClick={() => copy(jwtRes.header)}>
                      <CopyIcon size={13} />
                    </button>
                  </div>
                  <pre className="dev-pre mono">{jwtRes.header}</pre>
                </div>
                <div className="dev-out-pane">
                  <div className="dev-out-head">
                    <span>
                      Payload{" "}
                      {jwtRes.exp != null && (
                        <span className={`ready-tag${jwtRes.expired ? " warn" : " ok"}`}>
                          {jwtRes.expired ? "已过期" : "未过期"} · {new Date(jwtRes.exp).toLocaleString()}
                        </span>
                      )}
                    </span>
                    <button type="button" className="mini-btn" onClick={() => copy(jwtRes.payload)}>
                      <CopyIcon size={13} />
                    </button>
                  </div>
                  <pre className="dev-pre mono">{jwtRes.payload}</pre>
                </div>
              </div>
            ) : (
              <div className="empty-list">粘贴 JWT 即时解析 Header、Payload 与过期时间</div>
            )}
          </div>
        )}

        {tool === "hash" && (
          <div className="dev-stack">
            <textarea
              ref={areaRef}
              className="dev-area mono small-area"
              placeholder="输入任意文本实时计算 MD5 / SHA-256 / SHA-512"
              value={src}
              onChange={(e) => setInput(e.target.value)}
            />
            {hashError && <div className="tr-error">哈希计算失败：{hashError}</div>}
            <div className="hash-list">
              {(
                [
                  ["MD5", hashes.md5],
                  ["SHA-256", hashes.sha256],
                  ["SHA-512", hashes.sha512],
                ] as const
              ).map(([algo, val]) => (
                <div key={algo} className="hash-row">
                  <span className="pos-tag">{algo}</span>
                  <span className="mono hash-val">{val || "—"}</span>
                  {val && (
                    <button type="button" className="mini-btn" title="复制" onClick={() => copy(val, `已复制 ${algo}`)}>
                      <CopyIcon size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {tool === "gen" && (
          <div className="dev-split">
            <div className="dev-out-pane">
              <div className="dev-out-head">
                <span>UUID v4</span>
                <div className="gen-opts">
                  <label>数量 <input type="number" min={1} max={100} value={uuidCount} onChange={(e) => setUuidCount(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} /></label>
                  <select aria-label="UUID 格式" value={uuidFormat} onChange={(e) => setUuidFormat(e.target.value as typeof uuidFormat)}>
                    <option value="standard">标准</option><option value="compact">无连字符</option><option value="upper">大写</option>
                  </select>
                  <button type="button" className="mini-btn" onClick={() => copy(generated.uuids.join("\n"), "已复制全部 UUID")}>复制全部</button>
                </div>
              </div>
              <div className="gen-list">
                {generated.uuids.map((u) => (
                  <div key={u} className="gen-row">
                    <span className="mono">{u}</span>
                    <div className="pv-tools">
                      <button type="button" className="mini-btn" title="复制" onClick={() => copy(u, "已复制 UUID")}>
                        <CopyIcon size={13} />
                      </button>
                      <button type="button" className="mini-btn" title="粘贴回原应用" onClick={() => paste(u)}>
                        <PasteIcon size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="dev-out-pane">
              <div className="dev-out-head">
                <span>强密码（{pwLen} 位）</span>
                <div className="gen-opts">
                  <input
                    type="range"
                    min={8}
                    max={40}
                    value={pwLen}
                    onChange={(e) => setPwLen(Number(e.target.value))}
                  />
                  <label className="sym-lbl">
                    <input type="checkbox" checked={pwSym} onChange={(e) => setPwSym(e.target.checked)} /> 符号
                  </label>
                </div>
              </div>
              <div className="gen-list">
                {generated.passwords.map((p) => (
                  <div key={p} className="gen-row">
                    <span className="mono">{p}</span>
                    <div className="pv-tools">
                      <button type="button" className="mini-btn" title="复制" onClick={() => sensitive(p, false)}>
                        <CopyIcon size={13} />
                      </button>
                      <button type="button" className="mini-btn" title="粘贴回原应用" onClick={() => sensitive(p, true)}>
                        <PasteIcon size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <ActionDock
        left={<span className="status-pill">纯本地毫秒运算 · 顶部标签或 Ctrl+Tab 切换工具</span>}
        actions={[
          { keycap: "Ctrl+Tab", label: "切换工具", onClick: () => cycleTool(1) },
          { keycap: "Ctrl+↵", label: "粘贴回原应用", onClick: primaryOut ? () => paste(primaryOut) : undefined },
          {
            keycap: tool === "gen" ? "↵" : "Ctrl+Shift+C",
            label: "复制结果",
            primary: true,
            onClick: primaryOut ? () => copy(primaryOut) : undefined,
          },
          { keycap: "Esc", label: "返回", onClick: () => enterMode("search") },
        ]}
      />
    </div>
  );
}
