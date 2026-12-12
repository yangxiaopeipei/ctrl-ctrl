import { useEffect, useMemo, useState } from "react";
import { api, errText } from "./api";
import type { ViewProps } from "./Launcher";
import { ActionDock, CopyIcon, PasteIcon } from "./ui";

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function fmtLocal(d: Date, withWeekday = false): string {
  const year = d.getFullYear();
  const yearText = year >= 0 && year <= 9999 ? String(year).padStart(4, "0") : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;
  const base = `${yearText}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (!withWeekday) return base;
  const wk = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
  return `${base} (${wk})`;
}

function relativeDelta(targetMs: number, nowMs: number): string {
  const diff = targetMs - nowMs;
  const abs = Math.abs(diff);
  if (abs < 1000) return "就是现在";
  const suffix = diff > 0 ? "后" : "前";
  const sec = Math.floor(abs / 1000);
  if (sec < 60) return `${sec} 秒${suffix}`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟 ${sec % 60} 秒${suffix}`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时 ${min % 60} 分钟${suffix}`;
  const days = Math.floor(hr / 24);
  if (days < 365) return `${days} 天 ${hr % 24} 小时${suffix}`;
  return `${(days / 365.25).toFixed(1)} 年${suffix}`;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function applyOffset(base: Date, sign: 1 | -1, num: number, unit: string): Date {
  const d = new Date(base.getTime());
  if (unit === "ms" || unit === "毫秒") d.setMilliseconds(d.getMilliseconds() + sign * num);
  else if (unit === "s" || unit === "sec" || unit === "秒") d.setSeconds(d.getSeconds() + sign * num);
  else if (unit === "m" || unit === "min" || unit === "分" || unit === "分钟") d.setMinutes(d.getMinutes() + sign * num);
  else if (unit === "h" || unit === "hr" || unit === "小时") d.setHours(d.getHours() + sign * num);
  else if (unit === "d" || unit === "day" || unit === "天") d.setDate(d.getDate() + sign * num);
  else if (unit === "w" || unit === "week" || unit === "周") d.setDate(d.getDate() + sign * num * 7);
  else if (unit === "mo" || unit === "month" || unit === "月" || unit === "y" || unit === "yr" || unit === "年") {
    const day = d.getDate();
    d.setDate(1);
    if (unit === "mo" || unit === "month" || unit === "月") d.setMonth(d.getMonth() + sign * num);
    else d.setFullYear(d.getFullYear() + sign * num);
    if (!Number.isNaN(d.getTime())) {
      d.setDate(Math.min(day, daysInMonth(d.getFullYear(), d.getMonth() + 1)));
    }
  }
  return d;
}

interface ParsedTime {
  date: Date;
  fromKind: "ts" | "date" | "expr";
}

/** Parses Unix seconds/ms, ISO/local date strings, or relative date math like `now + 7d`, `+3h`, `2026-12-01 - 2w`. */
export function parseSmartTime(raw: string, fallbackNow: number): ParsedTime | { err: string } {
  return parseTime(raw, fallbackNow, 0);
}

function parseTime(raw: string, fallbackNow: number, depth: number): ParsedTime | { err: string } {
  if (depth > 100) return { err: "推算表达式过长" };
  const s = raw.trim();
  if (!s || /^(now|today|当前|现在|今天)$/i.test(s)) {
    const d = new Date(fallbackNow);
    if (/^(today|今天)$/i.test(s)) d.setHours(0, 0, 0, 0);
    return Number.isNaN(d.getTime()) ? { err: "时间超出范围" } : { date: d, fromKind: "expr" };
  }

  // Pure numeric Unix timestamp (0, 9..10 digits = seconds, 12..14 digits = ms)
  if (/^(?:0|-?\d{9,14})$/.test(s)) {
    const n = Number(s);
    const ms = Math.abs(n) < 1e11 && s.replace(/^-/, "").length < 13 ? n * 1000 : n;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return { date: d, fromKind: "ts" };
  }

  // Local YYYY-MM-DD [HH:mm[:ss[.SSS]]] (parsed in local timezone, rejecting invalid calendar dates)
  const loc = s.match(
    /^(\d{4}|[+-]\d{6})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?$/,
  );
  if (loc) {
    const [, yStr, moStr, dStr, hStr = "0", miStr = "0", seStr = "0", msStr = "0"] = loc;
    const y = Number(yStr),
      mo = Number(moStr),
      day = Number(dStr),
      hr = Number(hStr),
      mi = Number(miStr),
      se = Number(seStr);
    if (hr > 23 || mi > 59 || se > 59) {
      return { err: "无效的时间（小时应为 0–23，分秒应为 0–59）" };
    }
    if (!validCalendarDate(y, mo, day)) return { err: "无效的日历日期" };
    const d = new Date(0);
    d.setFullYear(y, mo - 1, day);
    d.setHours(hr, mi, se, Number(msStr.padEnd(3, "0")));
    if (d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day) {
      return { date: d, fromKind: "date" };
    }
    return { err: "无效的日历日期" };
  }

  // Relative offset alone (`+7d`, `-3h`) or `<base> + 7d`
  const rel = s.match(
    /^(.*?)\s*([+-])\s*(\d+)\s*(ms|s|sec|m|min|h|hr|d|day|w|week|mo|month|y|yr|毫秒|秒|分钟|分|小时|天|周|月|年)$/i,
  );
  if (rel) {
    const basePart = rel[1].trim();
    let baseDate: Date;
    if (!basePart || /^(now|现在)$/i.test(basePart)) {
      baseDate = new Date(fallbackNow);
    } else if (/^(today|今天)$/i.test(basePart)) {
      baseDate = new Date(fallbackNow);
      baseDate.setHours(0, 0, 0, 0);
    } else {
      const sub = parseTime(basePart, fallbackNow, depth + 1);
      if ("err" in sub) return sub;
      baseDate = sub.date;
    }
    const sign: 1 | -1 = rel[2] === "+" ? 1 : -1;
    const amount = Number(rel[3]);
    if (!Number.isSafeInteger(amount) || Number.isNaN(baseDate.getTime())) return { err: "时间推算超出范围" };
    const date = applyOffset(baseDate, sign, amount, rel[4].toLowerCase());
    return Number.isNaN(date.getTime()) ? { err: "时间推算超出范围" } : { date, fromKind: "expr" };
  }

  // Date.parse normalizes impossible ISO calendar dates, so check their fields first.
  const isoDate = s.match(/^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})(?=T|\s|$)/i);
  if (isoDate && !validCalendarDate(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3]))) {
    return { err: "无效的日历日期" };
  }

  // ISO 8601 / RFC 2822 strings (reject bare short integers like "1" or "12")
  if (/[-/:T]/.test(s) || /[a-z]{3}/i.test(s)) {
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) {
      return { date: parsed, fromKind: "date" };
    }
  }

  return { err: "无法识别的时间格式。支持秒/毫秒时间戳、日期（2026-11-28 18:00）或推算（now + 7d / -3h）" };
}

const QUICK_OFFSETS: { label: string; apply: (d: Date, now: number) => Date }[] = [
  { label: "-7 天", apply: (d) => applyOffset(d, -1, 7, "d") },
  { label: "-1 天", apply: (d) => applyOffset(d, -1, 1, "d") },
  { label: "-1 小时", apply: (d) => applyOffset(d, -1, 1, "h") },
  {
    label: "今日 00:00",
    apply: (_d, now) => {
      const t = new Date(now);
      t.setHours(0, 0, 0, 0);
      return t;
    },
  },
  { label: "当前此刻", apply: (_d, now) => new Date(now) },
  { label: "+1 小时", apply: (d) => applyOffset(d, 1, 1, "h") },
  { label: "+1 天", apply: (d) => applyOffset(d, 1, 1, "d") },
  { label: "+7 天", apply: (d) => applyOffset(d, 1, 7, "d") },
  { label: "+30 天", apply: (d) => applyOffset(d, 1, 30, "d") },
];

export default function TimestampView({ query, keyRef, showSeq, notify, enterMode }: ViewProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [paused, setPaused] = useState(false);
  const [focused, setFocused] = useState(() => document.hasFocus());

  useEffect(() => {
    const onFocus = () => {
      setFocused(true);
      setNowMs(Date.now());
    };
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    if (paused || !focused) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [paused, focused]);

  useEffect(() => {
    setNowMs(Date.now());
  }, [showSeq]);

  const parsed = useMemo(() => parseSmartTime(query, nowMs), [query, nowMs]);

  const copy = (text: string, label = "已复制") =>
    api.copyText(text).then(() => notify(`${label}：${text}`), (e) => notify(errText(e)));
  const paste = (text: string) => api.pasteText(text).catch((e) => notify(errText(e)));

  const rows = useMemo(() => {
    if ("err" in parsed) return [];
    const d = parsed.date;
    const ms = d.getTime();
    const sec = Math.floor(ms / 1000);
    const startOfDay = new Date(ms);
    startOfDay.setHours(0, 0, 0, 0);
    return [
      { key: "local", label: "本地时间", val: fmtLocal(d, true), copyVal: fmtLocal(d, false) },
      { key: "sec", label: "Unix 秒 (10位)", val: String(sec), copyVal: String(sec) },
      { key: "ms", label: "Unix 毫秒 (13位)", val: String(ms), copyVal: String(ms) },
      { key: "iso", label: "ISO 8601 (UTC)", val: d.toISOString(), copyVal: d.toISOString() },
      {
        key: "sod",
        label: "当日 00:00 秒戳",
        val: `${Math.floor(startOfDay.getTime() / 1000)}  (${fmtLocal(startOfDay, false)})`,
        copyVal: String(Math.floor(startOfDay.getTime() / 1000)),
      },
      { key: "rel", label: "相对当前", val: relativeDelta(ms, nowMs), copyVal: relativeDelta(ms, nowMs) },
    ];
  }, [parsed, nowMs]);

  const isFromTs = !("err" in parsed) && parsed.fromKind === "ts";
  const primaryCopy = !("err" in parsed) && rows.length > 0 ? (isFromTs ? rows[0].copyVal : rows[1].copyVal) : "";
  const primaryLabel = isFromTs ? "复制日期时间" : "复制秒级时间戳";

  keyRef.current = (e) => {
    if (e.key === "Enter" && primaryCopy) {
      if (e.ctrlKey) paste(primaryCopy);
      else copy(primaryCopy);
      return true;
    }
    if (e.altKey && /^[1-6]$/.test(e.key)) {
      const r = rows[Number(e.key) - 1];
      if (r) copy(r.copyVal, r.label);
      return true;
    }
    return false;
  };

  const nowSec = Math.floor(nowMs / 1000);

  return (
    <div className="view">
      {/* Live Current Clock Banner */}
      <div className="ts-live-bar">
        <div className="ts-live-group">
          <span className="ts-live-tag">当前秒</span>
          <button type="button" className="ts-live-num mono" title="点击复制当前秒级时间戳" onClick={() => copy(String(nowSec), "当前秒")}>
            {nowSec}
          </button>
          <span className="ts-live-sep">·</span>
          <span className="ts-live-tag">毫秒</span>
          <button type="button" className="ts-live-num mono" title="点击复制当前毫秒时间戳" onClick={() => copy(String(nowMs), "当前毫秒")}>
            {nowMs}
          </button>
        </div>
        <div className="ts-live-right">
          <span className="ts-live-clock tabular">{fmtLocal(new Date(nowMs), false)}</span>
          <button type="button" className="chip-mini" onClick={() => setPaused((p) => !p)}>
            {paused ? "继续" : "暂停"}
          </button>
        </div>
      </div>

      <div className="ts-body">
        <div className="ts-offsets">
          {QUICK_OFFSETS.map((o) => (
            <button
              key={o.label}
              type="button"
              className="chip-mini"
              onClick={() => {
                if (o.label === "当前此刻") {
                  enterMode("timestamp", "");
                  return;
                }
                const base = "err" in parsed ? new Date(nowMs) : parsed.date;
                const result = o.apply(base, nowMs);
                if (Number.isNaN(result.getTime())) {
                  notify("时间推算超出范围");
                  return;
                }
                enterMode("timestamp", fmtLocal(result, false));
              }}
            >
              {o.label}
            </button>
          ))}
        </div>

        {"err" in parsed ? (
          <div className="tr-error" style={{ padding: "8px 4px" }}>{parsed.err}</div>
        ) : (
          <div className="ts-grid">
            {rows.map((r, i) => (
              <div key={r.key} className="ts-card" onClick={() => copy(r.copyVal, r.label)}>
                <div className="ts-card-head">
                  <span className="ts-card-label">{r.label}</span>
                  <div className="ts-card-tools" onClick={(e) => e.stopPropagation()}>
                    <kbd className="row-kbd">Alt+{i + 1}</kbd>
                    <button type="button" className="mini-btn" title="复制" onClick={() => copy(r.copyVal, r.label)}>
                      <CopyIcon size={13} />
                    </button>
                    <button type="button" className="mini-btn" title="粘贴回原应用" onClick={() => paste(r.copyVal)}>
                      <PasteIcon size={13} />
                    </button>
                  </div>
                </div>
                <div className="ts-card-val mono">{r.val}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ActionDock
        left={
          <span className="status-pill">
            支持双向转换与日期推算（如 <code>now + 7d</code>、<code>-3h</code>）
          </span>
        }
        actions={[
          { keycap: "Ctrl+↵", label: "粘贴回原应用", onClick: primaryCopy ? () => paste(primaryCopy) : undefined },
          {
            keycap: "↵",
            label: primaryLabel,
            primary: true,
            onClick: primaryCopy ? () => copy(primaryCopy) : undefined,
          },
          {
            keycap: "Esc",
            label: query ? "清空" : "返回",
            onClick: () => (query ? enterMode("timestamp", "") : enterMode("search")),
          },
        ]}
      />
    </div>
  );
}
