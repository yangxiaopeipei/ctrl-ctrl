import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errText, timeAgo } from "./api";
import type { FxRatesSnapshot } from "./api";
import {
  DEFAULT_FX,
  DEFAULT_FX_FAVORITES,
  UNIT_CATEGORIES,
  buildCurrencyCatalog,
  convertCurrencyValue,
  convertUnitValue,
  evaluateMathExpr,
  evaluateSmart,
  fmtFxCopy,
  fmtFxRate,
  fmtMoney,
  fmtNum,
  formatBinGrouped,
  formatColorSet,
  getCurrencyInfo,
  loadFxFavorites,
  loadFxPair,
  parseColorString,
  parseLocaleNumber,
  parseRadixLiteral,
  mathErrorHint,
  resolveCurrencyToken,
  resolveFxRates,
  saveFxFavorites,
  saveFxPair,
  toChineseRmb,
} from "./calc";
import type { CalcTab, UnitCat } from "./calc";
import CurrencyPicker from "./CurrencyPicker";
import type { ViewProps } from "./Launcher";
import { ActionDock, CopyIcon, PasteIcon, PipetteIcon, PlusIcon, RefreshIcon, StarIcon, SwapLangIcon, XIcon } from "./ui";

export const CALC_TABS: { id: CalcTab; name: string }[] = [
  { id: "math", name: "全能计算" },
  { id: "fx", name: "实时汇率" },
  { id: "unit", name: "单位换算" },
  { id: "radix", name: "进制转换" },
  { id: "color", name: "色值转换" },
];

export function parseCalcInit(raw: string): { tab?: CalcTab; query: string } {
  const s = raw.trim();
  if (!s) return { query: "" };
  const parts = s.split(/\s+/);
  const head = parts[0].toLowerCase();
  const rest = parts.slice(1).join(" ").trim();
  if (["fx", "hl", "huilv", "汇率", "货币"].includes(head)) return { tab: "fx", query: rest };
  if (["unit", "dw", "danwei", "单位"].includes(head)) return { tab: "unit", query: rest };
  if (["radix", "base", "jz", "jinzhi", "进制"].includes(head)) return { tab: "radix", query: rest };
  if (["color", "ys", "sz", "颜色", "色值", "取色"].includes(head)) return { tab: "color", query: rest };
  if (["math", "calc", "js", "计算", "计算器"].includes(head)) return { tab: "math", query: rest };
  const hit = evaluateSmart(s, DEFAULT_FX);
  if (hit) return { tab: hit.meta.tab, query: s };
  return { query: s };
}

const MATH_KEYS: { label: string; insert: string; tip?: string }[] = [
  { label: "+", insert: " + " },
  { label: "-", insert: " - " },
  { label: "×", insert: " × " },
  { label: "÷", insert: " ÷ " },
  { label: "( )", insert: "()" },
  { label: "%", insert: "%" },
  { label: "x²", insert: "^2", tip: "平方" },
  { label: "√", insert: "sqrt()", tip: "开平方" },
  { label: "π", insert: "pi", tip: "圆周率" },
  { label: "round", insert: "round()", tip: "四舍五入" },
  { label: "avg", insert: "avg(, )", tip: "平均值" },
];

const MATH_EXAMPLES: { expr: string; note: string }[] = [
  { expr: "199 × 0.85", note: "打折实付" },
  { expr: "1000 + 6%", note: "含税加点" },
  { expr: "500 - 20%", note: "满减折扣" },
  { expr: "(128 + 256) × 4", note: "括号混合" },
  { expr: "sqrt(144) + 2^10", note: "开方与次方" },
  { expr: "2 × pi × 10", note: "圆周长" },
];

const FX_QUICK_AMOUNTS: { label: string; val: string }[] = [
  { label: "1", val: "1" },
  { label: "10", val: "10" },
  { label: "100", val: "100" },
  { label: "500", val: "500" },
  { label: "1000", val: "1000" },
  { label: "1万", val: "10000" },
];

function parseFxInputValue(raw: string): { value: number | null; isExpr: boolean } {
  const s = raw.trim();
  if (!s) return { value: null, isExpr: false };
  // Direct numeric input (supports "1,299.50", "1.299,50", "299,99")
  if (/^-?[\d.,]+$/.test(s)) {
    const n = parseLocaleNumber(s);
    return { value: Number.isFinite(n) ? n : null, isExpr: false };
  }
  const val = evaluateMathExpr(s, true);
  return { value: val, isExpr: val !== null };
}

const RADIX_PRESETS = [16, 64, 128, 255, 256, 1024, 4096, 65535];

const COLOR_PRESETS = [
  "#D85A30",
  "#3B82F6",
  "#10B981",
  "#F59E0B",
  "#8B5CF6",
  "#EF4444",
  "#18181B",
  "#F5F2EB",
];

interface MathHistoryItem {
  expr: string;
  value: string;
}

export interface CalcViewProps extends ViewProps {
  initialTab?: CalcTab;
  tabSeq?: number;
}

export default function CalcView({
  query,
  keyRef,
  showSeq,
  notify,
  enterMode,
  initialTab,
  tabSeq,
}: CalcViewProps) {
  const [tab, setTab] = useState<CalcTab>(initialTab ?? "math");
  const tabRef = useRef<CalcTab>(tab);
  tabRef.current = tab;

  // FX state
  const [fxRates, setFxRates] = useState<Record<string, number>>({});
  const [fxSource, setFxSource] = useState<FxRatesSnapshot["source"]>("fallback");
  const [fxUpdatedAt, setFxUpdatedAt] = useState<number>(0);
  const [fxLoading, setFxLoading] = useState(false);
  const [fxAmount, setFxAmount] = useState("100");
  const [fxToDraft, setFxToDraft] = useState("");
  const [fxEditSide, setFxEditSide] = useState<"from" | "to">("from");
  const [fxFrom, setFxFromState] = useState(() => loadFxPair().from);
  const [fxTo, setFxToState] = useState(() => loadFxPair().to);
  const [fxFavorites, setFxFavorites] = useState<string[]>(() => loadFxFavorites());
  const fxStateRef = useRef<{ editSide: "from" | "to"; num: number | null }>({
    editSide: "from",
    num: 100,
  });

  const commitReverseToFrom = useCallback(() => {
    if (fxStateRef.current.editSide === "to" && fxStateRef.current.num !== null) {
      setFxAmount(fmtFxCopy(fxStateRef.current.num));
    }
    setFxEditSide("from");
  }, []);

  const setFxFrom = useCallback(
    (code: string) => {
      commitReverseToFrom();
      setFxFromState(code);
    },
    [commitReverseToFrom],
  );

  const setFxTo = useCallback(
    (code: string) => {
      commitReverseToFrom();
      setFxToState(code);
    },
    [commitReverseToFrom],
  );

  useEffect(() => {
    saveFxPair(fxFrom, fxTo);
  }, [fxFrom, fxTo]);

  useEffect(() => {
    saveFxFavorites(fxFavorites);
  }, [fxFavorites]);

  const toggleFxFavorite = useCallback(
    (code: string) => {
      setFxFavorites((prev) => {
        if (prev.includes(code)) {
          if (prev.length <= 2) {
            notify("至少保留 2 个自选对照币种");
            return prev;
          }
          return prev.filter((c) => c !== code);
        }
        return [...prev, code];
      });
    },
    [notify],
  );

  const addFxFavorite = useCallback(
    (code: string) => {
      setFxFavorites((prev) => {
        if (prev.includes(code)) {
          notify(`${getCurrencyInfo(code).name} (${code}) 已在自选对照中`);
          return prev;
        }
        notify(`已添加 ${getCurrencyInfo(code).name} (${code}) 到同屏对照`);
        return [...prev, code];
      });
    },
    [notify],
  );

  // Unit state
  const [unitCat, setUnitCat] = useState<UnitCat>("data");
  const [unitAmount, setUnitAmount] = useState("512");
  const [unitFrom, setUnitFrom] = useState("mb");
  const [unitTo, setUnitTo] = useState("gb");

  // Math state
  const [mathExpr, setMathExpr] = useState("199 × 0.85");
  const [mathHistory, setMathHistory] = useState<MathHistoryItem[]>([]);
  const mathInputRef = useRef<HTMLInputElement>(null);

  // Radix state (4-way synced)
  const [radixNum, setRadixNum] = useState<bigint>(255n);
  const [radixDraft, setRadixDraft] = useState<{ base: "dec" | "hex" | "bin" | "oct"; text: string } | null>(null);
  const [radixErr, setRadixErr] = useState("");

  // Color state
  const [rgba, setRgba] = useState<[number, number, number, number]>([216, 90, 48, 255]);
  const [colorText, setColorText] = useState("#D85A30");
  const [colorErr, setColorErr] = useState("");

  const fxRequest = useRef(0);
  const loadFx = useCallback(
    (forceRefresh = false) => {
      const request = ++fxRequest.current;
      setFxLoading(true);
      api
        .getFxRates(forceRefresh)
        .then((snap) => {
          if (request !== fxRequest.current) return;
          setFxRates(snap.rates);
          setFxSource(snap.source);
          setFxUpdatedAt(snap.updated_at);
          if (forceRefresh) {
            const count = Object.keys(snap.rates).length;
            if (snap.source === "live") {
              notify(`已更新最新汇率（共 ${count} 种货币）`);
            } else if (snap.source === "stale") {
              notify("网络拉取失败，当前保留上次缓存汇率");
            } else {
              notify("网络拉取失败，当前使用内置参考汇率");
            }
          }
        })
        .catch(() => {
          if (request === fxRequest.current && forceRefresh) notify("汇率拉取失败，当前使用本地参考汇率");
        })
        .finally(() => { if (request === fxRequest.current) setFxLoading(false); });
    },
    [notify],
  );

  useEffect(() => {
    if (tab === "fx") loadFx(false);
    return () => { fxRequest.current++; };
  }, [loadFx, showSeq, tab]);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab, tabSeq]);

  // Sync top launcher search box input seamlessly into the active/matching tab
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    const lq = q.toLowerCase();
    if (["fx", "hl", "汇率", "货币"].includes(lq)) {
      setTab("fx");
      return;
    }
    if (["unit", "dw", "单位"].includes(lq)) {
      setTab("unit");
      return;
    }
    if (["radix", "jz", "进制"].includes(lq)) {
      setTab("radix");
      return;
    }
    if (["color", "ys", "颜色", "色值"].includes(lq)) {
      setTab("color");
      return;
    }
    if (["math", "calc", "计算", "计算器"].includes(lq)) {
      setTab("math");
      return;
    }

    const res = evaluateSmart(q, fxRates);
    if (res) {
      const m = res.meta;
      setTab(m.tab);
      if (m.tab === "fx") {
        setFxEditSide("from");
        if (m.amount != null) setFxAmount(fmtNum(m.amount, 6));
        if (m.fromCurrency) setFxFromState(m.fromCurrency);
        if (m.toCurrency) setFxToState(m.toCurrency);
      } else if (m.tab === "unit") {
        if (m.unitCat) setUnitCat(m.unitCat);
        if (m.amount != null) setUnitAmount(fmtNum(m.amount, 6));
        if (m.fromUnit) setUnitFrom(m.fromUnit);
        if (m.toUnit) setUnitTo(m.toUnit);
      } else if (m.tab === "radix" && m.radixValue != null) {
        setRadixNum(m.radixValue);
        setRadixDraft(null);
        setRadixErr("");
      } else if (m.tab === "color") {
        const parsed = parseColorString(q);
        if (parsed) {
          setRgba(parsed);
          setColorText(q);
          setColorErr("");
        }
      } else if (m.tab === "math" && m.mathExpr) {
        setMathExpr(m.mathExpr);
      }
      return;
    }

    // Fallback: drive active tab directly when typing bare numbers, currency tokens, or partial math
    const curTab = tabRef.current;
    if (curTab === "math") {
      setMathExpr(q);
    } else if (curTab === "fx") {
      const code = resolveCurrencyToken(q, fxRates);
      if (code) {
        setFxEditSide("from");
        setFxFromState(code);
        setFxToState((prevTo) => (prevTo === code ? (code === "CNY" ? "USD" : "CNY") : prevTo));
      } else if (/^-?[\d.,+\-*/×÷()%\s]+$/.test(q) && /\d/.test(q)) {
        setFxEditSide("from");
        setFxAmount(q);
      }
    } else if (curTab === "unit" && /^-?[\d.,]+$/.test(q)) {
      setUnitAmount(q.replace(/,/g, ""));
    } else if (curTab === "radix" && /^\d+$/.test(q)) {
      const n = parseRadixLiteral(q, "dec");
      if (n !== null) {
        setRadixNum(n);
        setRadixDraft(null);
        setRadixErr("");
      }
    }
  }, [query, fxRates]);

  const copy = useCallback(
    (text: string, label = "已复制") =>
      text && api.copyText(text).then(() => notify(`${label}：${text}`), (e) => notify(errText(e))),
    [notify],
  );
  const paste = useCallback(
    (text: string) => text && api.pasteText(text).catch((e) => notify(errText(e))),
    [notify],
  );

  // ---------------- Computed: Math ----------------
  const mathVal = useMemo(() => evaluateMathExpr(mathExpr, true), [mathExpr]);
  const mathStr = useMemo(() => (mathVal !== null ? fmtNum(mathVal, 10) : ""), [mathVal]);
  const mathRmb = useMemo(
    () => (mathVal !== null && mathVal > 0 && mathVal < 1e12 ? toChineseRmb(mathVal) : null),
    [mathVal],
  );
  const mathHex = useMemo(() => {
    if (mathVal === null || !Number.isInteger(mathVal) || Math.abs(mathVal) > 0xffffffff) return null;
    return mathVal < 0
      ? `-0x${Math.abs(mathVal).toString(16).toUpperCase()}`
      : `0x${mathVal.toString(16).toUpperCase()}`;
  }, [mathVal]);
  const mathComma = useMemo(() => {
    if (mathVal === null || Math.abs(mathVal) < 1000 || Math.abs(mathVal) >= 1e12) return null;
    return Number(mathVal.toFixed(6)).toLocaleString("zh-CN", { maximumFractionDigits: 6 });
  }, [mathVal]);

  const recordMathHistory = useCallback(() => {
    const clean = mathExpr.trim();
    if (!clean || !mathStr) return;
    setMathHistory((prev) => {
      const filtered = prev.filter((x) => x.expr !== clean);
      return [{ expr: clean, value: mathStr }, ...filtered].slice(0, 6);
    });
  }, [mathExpr, mathStr]);

  const insertMathToken = (ins: string) => {
    const inp = mathInputRef.current;
    if (!inp) {
      setMathExpr((prev) => prev + ins);
      return;
    }
    const start = inp.selectionStart ?? mathExpr.length;
    const end = inp.selectionEnd ?? mathExpr.length;
    const next = mathExpr.slice(0, start) + ins + mathExpr.slice(end);
    setMathExpr(next);
    const caretOffset = ins.endsWith("()") ? ins.length - 1 : ins.endsWith("(, )") ? ins.length - 3 : ins.length;
    requestAnimationFrame(() => {
      inp.focus();
      inp.setSelectionRange(start + caretOffset, start + caretOffset);
    });
  };

  // ---------------- Computed: FX ----------------
  const mergedFx = useMemo(() => resolveFxRates(fxRates), [fxRates]);
  const currencyOptions = useMemo(() => buildCurrencyCatalog(mergedFx), [mergedFx]);
  const fxFromInfo = useMemo(() => getCurrencyInfo(fxFrom), [fxFrom]);
  const fxToInfo = useMemo(() => getCurrencyInfo(fxTo), [fxTo]);

  const fxFromParsed = useMemo(() => parseFxInputValue(fxAmount), [fxAmount]);
  const fxToParsed = useMemo(() => parseFxInputValue(fxToDraft), [fxToDraft]);

  const fxNum = useMemo(() => {
    if (fxEditSide === "from") return fxFromParsed.value;
    if (fxToParsed.value === null) return null;
    return convertCurrencyValue(fxToParsed.value, fxTo, fxFrom, mergedFx);
  }, [fxEditSide, fxFromParsed.value, fxToParsed.value, fxFrom, fxTo, mergedFx]);
  fxStateRef.current = { editSide: fxEditSide, num: fxNum };

  const fxOut = useMemo(() => {
    if (fxEditSide === "to") return fxToParsed.value;
    if (fxFromParsed.value === null) return null;
    return convertCurrencyValue(fxFromParsed.value, fxFrom, fxTo, mergedFx);
  }, [fxEditSide, fxFromParsed.value, fxToParsed.value, fxFrom, fxTo, mergedFx]);

  const fxFromDisplay = fxEditSide === "from" ? fxAmount : fxNum !== null ? fmtFxCopy(fxNum) : "";
  const fxToDisplay = fxEditSide === "to" ? fxToDraft : fxOut !== null ? fmtFxCopy(fxOut) : "";
  const fxActiveExprNote = useMemo(() => {
    if (fxEditSide === "from" && fxFromParsed.isExpr && fxFromParsed.value !== null) {
      return `= ${fmtMoney(fxFromParsed.value)} ${fxFrom}`;
    }
    if (fxEditSide === "to" && fxToParsed.isExpr && fxToParsed.value !== null) {
      return `= ${fmtMoney(fxToParsed.value)} ${fxTo}`;
    }
    return null;
  }, [fxEditSide, fxFromParsed, fxToParsed, fxFrom, fxTo]);

  const fxUnitRate = useMemo(() => convertCurrencyValue(1, fxFrom, fxTo, mergedFx), [fxFrom, fxTo, mergedFx]);
  const fxRevRate = useMemo(() => convertCurrencyValue(1, fxTo, fxFrom, mergedFx), [fxFrom, fxTo, mergedFx]);

  const fxCompareRows = useMemo(() => {
    if (fxNum === null) return [];
    const codes = fxFavorites.filter((c) => c !== fxFrom && mergedFx[c]);
    return codes.map((code) => {
      const val = convertCurrencyValue(fxNum, fxFrom, code, mergedFx) ?? 0;
      const unitRate = convertCurrencyValue(1, fxFrom, code, mergedFx);
      const info = getCurrencyInfo(code);
      return {
        code,
        name: info.name,
        symbol: info.symbol !== info.code ? info.symbol : "",
        display: fmtMoney(val),
        copyVal: fmtFxCopy(val),
        rateHint: unitRate !== null ? `1 ${fxFrom} = ${fmtFxRate(unitRate)} ${code}` : "",
      };
    });
  }, [fxNum, fxFrom, fxFavorites, mergedFx]);

  const fxFavModified = useMemo(
    () =>
      fxFavorites.length !== DEFAULT_FX_FAVORITES.length ||
      fxFavorites.some((c, i) => c !== DEFAULT_FX_FAVORITES[i]),
    [fxFavorites],
  );

  const fxUnpinnedCurrent = useMemo(() => {
    const missing: string[] = [];
    if (!fxFavorites.includes(fxFrom)) missing.push(fxFrom);
    if (fxTo !== fxFrom && !fxFavorites.includes(fxTo)) missing.push(fxTo);
    return missing;
  }, [fxFavorites, fxFrom, fxTo]);

  const fxStatusMeta = useMemo(() => {
    if (fxSource !== "fallback") {
      const source = { live: "实时汇率", cache: "缓存汇率", stale: "过期缓存" }[fxSource];
      return {
        cls: fxSource === "stale" ? " warn" : " ok",
        label: fxUpdatedAt > 0 ? `${source} · ${timeAgo(fxUpdatedAt)}` : source,
      };
    }
    return { cls: "", label: "离线参考" };
  }, [fxSource, fxUpdatedAt]);

  // ---------------- Computed: Unit ----------------
  const curCatDef = useMemo(
    () => UNIT_CATEGORIES.find((c) => c.id === unitCat) ?? UNIT_CATEGORIES[0],
    [unitCat],
  );
  const curFromUnit = useMemo(
    () => curCatDef.units.find((u) => u.id === unitFrom) ?? curCatDef.units[0],
    [curCatDef, unitFrom],
  );
  const curToUnit = useMemo(
    () => curCatDef.units.find((u) => u.id === unitTo) ?? curCatDef.units[1] ?? curCatDef.units[0],
    [curCatDef, unitTo],
  );

  const unitNum = useMemo(() => {
    if (!unitAmount.trim()) return null;
    const n = Number(unitAmount.replace(/,/g, "").trim());
    return Number.isFinite(n) ? n : null;
  }, [unitAmount]);

  const unitDec = curCatDef.id === "temp" ? 2 : 4;
  const unitOut = useMemo(() => {
    if (unitNum === null) return null;
    return convertUnitValue(unitNum, curFromUnit, curToUnit);
  }, [unitNum, curFromUnit, curToUnit]);

  const unitPeers = useMemo(() => {
    if (unitNum === null) return [];
    return curCatDef.units.map((u) => {
      const v = convertUnitValue(unitNum, curFromUnit, u) ?? 0;
      return {
        id: u.id,
        name: u.name,
        symbol: u.symbol,
        display: `${fmtNum(v, unitDec)} ${u.symbol}`,
        copyVal: fmtNum(v, unitDec),
      };
    });
  }, [unitNum, curCatDef, curFromUnit, unitDec]);

  const selectUnitCategory = (cat: UnitCat) => {
    const def = UNIT_CATEGORIES.find((c) => c.id === cat);
    if (!def) return;
    setUnitCat(cat);
    setUnitFrom(def.defaultFrom);
    setUnitTo(def.defaultTo);
    setUnitAmount(cat === "data" ? "512" : cat === "temp" ? "37" : cat === "css" ? "24" : "10");
  };

  const unitQuickVals = useMemo(() => {
    if (unitCat === "data") return ["1", "128", "512", "1024", "2048"];
    if (unitCat === "temp") return ["0", "20", "37", "100"];
    if (unitCat === "css") return ["12", "14", "16", "24", "32"];
    return ["1", "10", "50", "100", "1000"];
  }, [unitCat]);

  // ---------------- Computed: Radix ----------------
  const radixStrings = useMemo(() => {
    const n = radixNum;
    const dec = String(n);
    const hex = n.toString(16).toUpperCase();
    const bin = n.toString(2);
    const oct = n.toString(8);
    const bits = n === 0n ? 1 : bin.length;
    const bytes = Math.ceil(bits / 8);
    return {
      dec,
      hex,
      hexPref: `0x${hex}`,
      bin,
      binGrouped: formatBinGrouped(n),
      binPref: `0b${bin}`,
      oct,
      octPref: `0o${oct}`,
      bits,
      bytes,
    };
  }, [radixNum]);

  const handleRadixChange = (base: "dec" | "hex" | "bin" | "oct", rawVal: string) => {
    setRadixDraft({ base, text: rawVal });
    const cleaned = rawVal.trim().replace(/[\s_]/g, "");
    if (!cleaned) {
      setRadixErr("");
      return;
    }
    const stripped =
      base === "hex"
        ? cleaned.replace(/^0x/i, "")
        : base === "bin"
          ? cleaned.replace(/^0b/i, "")
          : base === "oct"
            ? cleaned.replace(/^0o/i, "")
            : cleaned;
    const re =
      base === "dec"
        ? /^\d+$/
        : base === "hex"
          ? /^[0-9a-f]+$/i
          : base === "bin"
            ? /^[01]+$/
            : /^[0-7]+$/;
    if (!stripped || !re.test(stripped)) {
      const hint =
        base === "dec"
          ? "十进制仅支持 0–9"
          : base === "hex"
            ? "十六进制仅支持 0–9 与 A–F"
            : base === "bin"
              ? "二进制仅支持 0 与 1"
              : "八进制仅支持 0–7";
      setRadixErr(hint);
      return;
    }
    const parsed = parseRadixLiteral((base === "hex" ? "0x" : base === "bin" ? "0b" : base === "oct" ? "0o" : "") + stripped, base);
    if (parsed === null) {
      setRadixErr("无法解析该数值");
      return;
    }
    setRadixErr("");
    setRadixNum(parsed);
  };

  // ---------------- Computed: Color ----------------
  const colorSet = useMemo(() => formatColorSet(rgba[0], rgba[1], rgba[2], rgba[3]), [rgba]);
  const alphaPct = Math.round((rgba[3] / 255) * 100);
  const colorLuminance = (rgba[0] * 299 + rgba[1] * 587 + rgba[2] * 114) / 1000;
  const colorCards = useMemo(
    () => [
      { key: "hex", label: colorSet.hasAlpha ? "HEX (含透明度)" : "HEX", val: colorSet.hex },
      { key: "rgb", label: colorSet.hasAlpha ? "RGBA" : "RGB", val: colorSet.rgbStr },
      { key: "hsl", label: colorSet.hasAlpha ? "HSLA" : "HSL", val: colorSet.hslStr },
    ],
    [colorSet],
  );

  // ---------------- Primary Action & Keyboard Wiring ----------------
  const primaryCopy = useMemo(() => {
    if (tab === "math") return mathStr;
    if (tab === "fx") {
      const targetVal = fxEditSide === "to" ? fxNum : fxOut;
      return targetVal !== null ? fmtFxCopy(targetVal) : "";
    }
    if (tab === "unit") return unitOut !== null ? fmtNum(unitOut, unitDec) : "";
    if (tab === "radix") return radixErr || (radixDraft && !radixDraft.text.trim()) ? "" : radixStrings.hexPref;
    return colorErr || !colorText.trim() ? "" : colorSet.hex;
  }, [tab, mathStr, fxEditSide, fxNum, fxOut, unitOut, unitDec, radixStrings.hexPref, radixErr, radixDraft, colorSet.hex, colorErr, colorText]);

  const primaryLabel = useMemo(() => {
    if (tab === "math") return "复制计算结果";
    if (tab === "fx") return `复制 ${fxEditSide === "to" ? fxFrom : fxTo} 金额`;
    if (tab === "unit") return `复制 ${curToUnit.symbol} 结果`;
    if (tab === "radix") return "复制十六进制";
    return "复制 HEX 色值";
  }, [tab, fxEditSide, fxFrom, fxTo, curToUnit.symbol]);

  const dockTip = useMemo(() => {
    if (tab === "math") return "主搜索框也可直接输算式：(12+8)×5、1000+6%、sqrt(144)";
    if (tab === "fx") return "主搜索框支持：500里拉、₺299,99、TRY/CNY、里拉汇率、100美元转里拉";
    if (tab === "unit") return "主搜索框也可直接输：512mb、37度转华氏度、10公里、100斤";
    if (tab === "radix") return "主搜索框也可直接输：255转二进制、0xff、101010二进制";
    return "主搜索框也可直接输：#3b82f6、rgb(59, 130, 246)";
  }, [tab]);

  keyRef.current = (e) => {
    if (e.key === "Tab") {
      const idx = CALC_TABS.findIndex((t) => t.id === tab);
      const next = (idx + (e.shiftKey ? CALC_TABS.length - 1 : 1)) % CALC_TABS.length;
      setTab(CALC_TABS[next].id);
      return true;
    }
    if (e.key === "Enter" && primaryCopy) {
      if (tab === "math") recordMathHistory();
      if (e.ctrlKey) paste(primaryCopy);
      else copy(primaryCopy, "已复制结果");
      return true;
    }
    if (e.altKey && /^[1-6]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      if (tab === "fx" && fxCompareRows[idx]) {
        copy(fxCompareRows[idx].copyVal, fxCompareRows[idx].name);
        return true;
      }
      if (tab === "unit" && unitPeers[idx]) {
        copy(unitPeers[idx].copyVal, unitPeers[idx].name);
        return true;
      }
      if (tab === "radix") {
        const vals: [string, string][] = [
          ["十进制", radixStrings.dec],
          ["十六进制", radixStrings.hexPref],
          ["二进制", radixStrings.binPref],
          ["八进制", radixStrings.octPref],
        ];
        if (vals[idx]) {
          copy(vals[idx][1], vals[idx][0]);
          return true;
        }
      }
      if (tab === "color" && colorCards[idx]) {
        copy(colorCards[idx].val, colorCards[idx].label);
        return true;
      }
    }
    return false;
  };

  return (
    <div className="view calc-view">
      <div className="subbar">
        <div className="pill-tabs">
          {CALC_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`pill-tab${tab === t.id ? " active" : ""}`}
              onClick={() => setTab(t.id)}
            >
              {t.name}
            </button>
          ))}
        </div>

        {tab === "fx" && (
          <div className="calc-sub-tools">
            <span
              className={`ready-tag${fxStatusMeta.cls}`}
              title={`已载入 ${currencyOptions.length} 种全球货币汇率`}
            >
              {fxStatusMeta.label}
            </span>
            <button
              type="button"
              className="link-pill"
              disabled={fxLoading}
              title="强制从网络重新拉取最新汇率"
              onClick={() => loadFx(true)}
            >
              <RefreshIcon size={13} />
              <span>{fxLoading ? "刷新中…" : "刷新汇率"}</span>
            </button>
          </div>
        )}

        {tab === "math" && mathHistory.length > 0 && (
          <button type="button" className="link-pill" onClick={() => setMathHistory([])}>
            清空记录
          </button>
        )}
      </div>

      <div className="calc-body">
        {/* ======================== TAB 1: MATH ======================== */}
        {tab === "math" && (
          <div className="calc-stack">
            <div className="calc-hero-card">
              <div className="calc-expr-row">
                <input
                  ref={mathInputRef}
                  type="text"
                  className="calc-expr-input mono"
                  spellCheck={false}
                  placeholder="输入算式，支持中文 × ÷ （）、百分数、sqrt()、pi…"
                  value={mathExpr}
                  onChange={(e) => setMathExpr(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && mathStr) {
                      e.preventDefault();
                      recordMathHistory();
                      if (e.ctrlKey) paste(mathStr);
                      else copy(mathStr, "计算结果");
                    }
                  }}
                />
                {mathExpr && (
                  <button
                    type="button"
                    className="chip-mini"
                    onClick={() => {
                      setMathExpr("");
                      mathInputRef.current?.focus();
                    }}
                  >
                    清空
                  </button>
                )}
              </div>

              <div className="calc-math-result-row">
                <div
                  className={`calc-big-val mono${mathStr ? " clickable" : " muted"}`}
                  title={mathStr ? "点击复制结果" : undefined}
                  onClick={() => {
                    if (mathStr) {
                      recordMathHistory();
                      copy(mathStr, "计算结果");
                    }
                  }}
                >
                  {mathStr ? `= ${mathStr}` : mathErrorHint(mathExpr)}
                </div>
                {mathStr && (
                  <div className="calc-result-acts">
                    <button
                      type="button"
                      className="mini-btn"
                      title="复制结果 (Enter)"
                      onClick={() => {
                        recordMathHistory();
                        copy(mathStr, "计算结果");
                      }}
                    >
                      <CopyIcon size={14} />
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      title="粘贴回原应用 (Ctrl+Enter)"
                      onClick={() => {
                        recordMathHistory();
                        paste(mathStr);
                      }}
                    >
                      <PasteIcon size={14} />
                    </button>
                  </div>
                )}
              </div>

              {(mathComma || mathHex || mathRmb) && (
                <div className="calc-detail-chips">
                  {mathComma && (
                    <button
                      type="button"
                      className="calc-detail-chip"
                      title="点击复制千分位格式"
                      onClick={() => copy(mathComma, "千分位")}
                    >
                      <span className="k">千分位</span>
                      <span className="v mono">{mathComma}</span>
                    </button>
                  )}
                  {mathHex && (
                    <button
                      type="button"
                      className="calc-detail-chip"
                      title="点击复制十六进制"
                      onClick={() => copy(mathHex, "十六进制")}
                    >
                      <span className="k">十六进制</span>
                      <span className="v mono">{mathHex}</span>
                    </button>
                  )}
                  {mathRmb && (
                    <button
                      type="button"
                      className="calc-detail-chip"
                      title="点击复制人民币大写"
                      onClick={() => copy(mathRmb, "金额大写")}
                    >
                      <span className="k">金额大写</span>
                      <span className="v">{mathRmb}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="calc-fn-strip">
              {MATH_KEYS.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  className="calc-fn-key mono"
                  title={k.tip ?? `插入 ${k.label}`}
                  onClick={() => insertMathToken(k.insert)}
                >
                  {k.label}
                </button>
              ))}
            </div>

            <div className="calc-math-bottom">
              <div className="calc-panel-box">
                <div className="calc-box-title">常见算式示例（点一下直接算）</div>
                <div className="calc-example-grid">
                  {MATH_EXAMPLES.map((ex) => (
                    <button
                      key={ex.expr}
                      type="button"
                      className="calc-example-card"
                      onClick={() => {
                        setMathExpr(ex.expr);
                        mathInputRef.current?.focus();
                      }}
                    >
                      <span className="calc-ex-expr mono">{ex.expr}</span>
                      <span className="calc-ex-note">{ex.note}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="calc-panel-box">
                <div className="calc-box-title">
                  {mathHistory.length > 0 ? "最近计算（点击回填 / 复制）" : "小白小贴士"}
                </div>
                {mathHistory.length > 0 ? (
                  <div className="calc-hist-list">
                    {mathHistory.map((h) => (
                      <div
                        key={h.expr}
                        className="calc-hist-row"
                        onClick={() => setMathExpr(h.expr)}
                      >
                        <span className="calc-hist-expr mono">{h.expr}</span>
                        <button
                          type="button"
                          className="calc-hist-val mono"
                          title="点击复制结果"
                          onClick={(e) => {
                            e.stopPropagation();
                            copy(h.value, "历史结果");
                          }}
                        >
                          = {h.value}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="calc-tips-list">
                    <div>· 直接用中文符号 <code>× ÷ （）</code> 也能算</div>
                    <div>· <code>1000 + 6%</code> 自动按加税点算出 1060</div>
                    <div>· <code>2pi</code>、<code>2(3+4)</code> 支持省略乘号</div>
                    <div>· 按 <code>Enter</code> 复制结果并记入历史</div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ======================== TAB 2: FX ======================== */}
        {tab === "fx" && (
          <div className="calc-stack">
            <div className="calc-conv-card">
              <div className="calc-conv-main">
                <div className="calc-conv-col">
                  <div className="calc-col-head">
                    <span className="calc-field-label">
                      {fxEditSide === "to" ? "反算需持有（可编辑）" : "持有金额（支持算式）"}
                    </span>
                    {fxNum !== null && (
                      <button
                        type="button"
                        className="fx-inline-copy"
                        title={`复制 ${fxFrom} 金额`}
                        onClick={() => copy(fmtFxCopy(fxNum), `${fxFromInfo.name} (${fxFrom})`)}
                      >
                        <CopyIcon size={11.5} />
                      </button>
                    )}
                  </div>
                  <div className="calc-input-pair">
                    <input
                      type="text"
                      inputMode="decimal"
                      className={`calc-num-input mono${fxEditSide === "to" ? " computed" : ""}`}
                      value={fxFromDisplay}
                      placeholder="输入金额或算式，如 299+150"
                      onChange={(e) => {
                        setFxEditSide("from");
                        setFxAmount(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && fxOut !== null) {
                          e.preventDefault();
                          const outStr = fmtFxCopy(fxOut);
                          if (e.ctrlKey) paste(outStr);
                          else copy(outStr, `${fxToInfo.name} (${fxTo})`);
                        }
                      }}
                    />
                    <CurrencyPicker
                      value={fxFrom}
                      options={currencyOptions}
                      favorites={fxFavorites}
                      align="left"
                      onSelect={(code) => {
                        if (code === fxTo) {
                          setFxToState(fxFrom);
                        }
                        setFxFrom(code);
                      }}
                      onToggleFavorite={toggleFxFavorite}
                    />
                  </div>
                </div>

                <button
                  type="button"
                  className="calc-swap-btn"
                  title="互换币种"
                  onClick={() => {
                    const nextAmount =
                      fxEditSide === "to" && fxToParsed.value !== null
                        ? fxToDraft
                        : fxNum !== null
                          ? fxEditSide === "from"
                            ? fxAmount
                            : fmtFxCopy(fxNum)
                          : fxAmount;
                    setFxFromState(fxTo);
                    setFxToState(fxFrom);
                    setFxEditSide("from");
                    setFxAmount(nextAmount);
                  }}
                >
                  <SwapLangIcon size={15} />
                </button>

                <div className="calc-conv-col">
                  <div className="calc-col-head">
                    <span className="calc-field-label">
                      {fxEditSide === "to" ? "目标金额（反向换算中）" : "换算结果（可反向输入）"}
                    </span>
                    {fxOut !== null && (
                      <button
                        type="button"
                        className="fx-inline-copy"
                        title={`复制 ${fxTo} 金额`}
                        onClick={() => copy(fmtFxCopy(fxOut), `${fxToInfo.name} (${fxTo})`)}
                      >
                        <CopyIcon size={11.5} />
                        <span>复制</span>
                      </button>
                    )}
                  </div>
                  <div className="calc-input-pair">
                    <input
                      type="text"
                      inputMode="decimal"
                      className={`calc-num-input mono${fxEditSide === "from" ? " computed" : ""}`}
                      value={fxToDisplay}
                      placeholder="输入目标金额反向推算"
                      onChange={(e) => {
                        setFxEditSide("to");
                        setFxToDraft(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && fxNum !== null) {
                          e.preventDefault();
                          const outStr = fmtFxCopy(fxNum);
                          if (e.ctrlKey) paste(outStr);
                          else copy(outStr, `${fxFromInfo.name} (${fxFrom})`);
                        }
                      }}
                    />
                    <CurrencyPicker
                      value={fxTo}
                      options={currencyOptions}
                      favorites={fxFavorites}
                      align="right"
                      onSelect={(code) => {
                        if (code === fxFrom) {
                          setFxFromState(fxTo);
                        }
                        setFxTo(code);
                      }}
                      onToggleFavorite={toggleFxFavorite}
                    />
                  </div>
                </div>
              </div>

              <div className="calc-conv-foot">
                <div className="calc-rate-info tabular">
                  {fxUnitRate !== null && (
                    <button
                      type="button"
                      className="fx-rate-copy-btn"
                      title="点击复制正向汇率"
                      onClick={() => copy(fmtFxRate(fxUnitRate), `1 ${fxFrom} 汇率`)}
                    >
                      1 {fxFrom} = <b>{fmtFxRate(fxUnitRate)}</b> {fxTo}
                    </button>
                  )}
                  {fxRevRate !== null && (
                    <button
                      type="button"
                      className="fx-rate-copy-btn muted"
                      title="点击复制反向汇率"
                      onClick={() => copy(fmtFxRate(fxRevRate), `1 ${fxTo} 汇率`)}
                    >
                      · 1 {fxTo} = {fmtFxRate(fxRevRate)} {fxFrom}
                    </button>
                  )}
                  {fxActiveExprNote && <span className="fx-expr-pill mono">{fxActiveExprNote}</span>}
                  {fxTo === "CNY" && fxOut !== null && fxOut > 0 && fxOut < 1e12 && (
                    <button
                      type="button"
                      className="calc-rmb-inline"
                      title="点击复制人民币大写"
                      onClick={() => {
                        const rmb = toChineseRmb(fxOut);
                        if (rmb) copy(rmb, "人民币大写");
                      }}
                    >
                      {toChineseRmb(fxOut)}
                    </button>
                  )}
                </div>
                <div className="calc-quick-chips">
                  {FX_QUICK_AMOUNTS.map((a) => (
                    <button
                      key={a.val}
                      type="button"
                      className={`chip-mini${fxEditSide === "from" && fxAmount === a.val ? " active" : ""}`}
                      onClick={() => {
                        setFxEditSide("from");
                        setFxAmount(a.val);
                      }}
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="calc-sec-bar">
              <span className="calc-sec-label">
                自选币种同屏对照（共 {fxCompareRows.length} 项 · 点击复制）
              </span>
              <div className="calc-sec-actions">
                {fxUnpinnedCurrent.map((code) => (
                  <button
                    key={code}
                    type="button"
                    className="calc-sec-chip"
                    title={`将 ${getCurrencyInfo(code).name} (${code}) 加入同屏对照`}
                    onClick={() => addFxFavorite(code)}
                  >
                    <StarIcon size={11} />
                    <span>收藏 {code}</span>
                  </button>
                ))}
                <CurrencyPicker
                  mode="add"
                  options={currencyOptions}
                  favorites={fxFavorites}
                  align="right"
                  onSelect={(code) => addFxFavorite(code)}
                  onToggleFavorite={toggleFxFavorite}
                  triggerClassName="calc-sec-chip primary"
                  trigger={
                    <>
                      <PlusIcon size={11.5} />
                      <span>添加币种</span>
                    </>
                  }
                />
                {fxFavModified && (
                  <button
                    type="button"
                    className="calc-sec-chip"
                    title="恢复默认自选币种列表"
                    onClick={() => {
                      setFxFavorites([...DEFAULT_FX_FAVORITES]);
                      notify("已恢复默认自选币种");
                    }}
                  >
                    重置
                  </button>
                )}
              </div>
            </div>

            <div className="calc-grid-3 calc-fx-grid">
              {fxCompareRows.map((row, idx) => (
                <div
                  key={row.code}
                  className={`ts-card calc-mini-card${row.code === fxTo ? " current" : ""}`}
                  onClick={() => copy(row.copyVal, `${row.name} (${row.code})`)}
                >
                  <div className="ts-card-head">
                    <span className="ts-card-label">
                      {row.name} <span className="mono">{row.code}</span>
                    </span>
                    <div className="ts-card-tools" onClick={(e) => e.stopPropagation()}>
                      {idx < 6 && <kbd className="row-kbd">Alt+{idx + 1}</kbd>}
                      {row.code !== fxTo && (
                        <button
                          type="button"
                          className="calc-set-btn"
                          title={`将 ${row.name} 设为上方目标币种`}
                          onClick={() => setFxTo(row.code)}
                        >
                          设为目标
                        </button>
                      )}
                      {fxFavorites.length > 2 && (
                        <button
                          type="button"
                          className="fx-unpin-btn"
                          title={`从自选对照中移除 ${row.name}`}
                          onClick={() => toggleFxFavorite(row.code)}
                        >
                          <XIcon size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="ts-card-val mono">
                    {row.symbol ? `${row.symbol} ` : ""}
                    {row.display}
                  </div>
                  {row.rateHint && <div className="fx-card-rate mono tabular">{row.rateHint}</div>}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ======================== TAB 3: UNIT ======================== */}
        {tab === "unit" && (
          <div className="calc-stack">
            <div className="calc-cat-strip">
              {UNIT_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`chip-mini${unitCat === c.id ? " active" : ""}`}
                  onClick={() => selectUnitCategory(c.id)}
                >
                  {c.name}
                </button>
              ))}
            </div>

            <div className="calc-conv-card">
              <div className="calc-conv-main">
                <div className="calc-conv-col">
                  <span className="calc-field-label">原始数值</span>
                  <div className="calc-input-pair">
                    <input
                      type="text"
                      inputMode="decimal"
                      className="calc-num-input mono"
                      value={unitAmount}
                      placeholder="输入数值"
                      onChange={(e) => setUnitAmount(e.target.value)}
                    />
                    <select
                      className="calc-select"
                      value={curFromUnit.id}
                      onChange={(e) => setUnitFrom(e.target.value)}
                    >
                      {curCatDef.units.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name} ({u.symbol})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <button
                  type="button"
                  className="calc-swap-btn"
                  title="互换单位"
                  onClick={() => {
                    setUnitFrom(curToUnit.id);
                    setUnitTo(curFromUnit.id);
                  }}
                >
                  <SwapLangIcon size={15} />
                </button>

                <div className="calc-conv-col">
                  <span className="calc-field-label">换算结果（点击复制）</span>
                  <div className="calc-input-pair">
                    <button
                      type="button"
                      className="calc-res-box mono"
                      disabled={unitOut === null}
                      title="点击复制结果"
                      onClick={() => unitOut !== null && copy(fmtNum(unitOut, unitDec), curToUnit.name)}
                    >
                      {unitOut !== null ? fmtNum(unitOut, unitDec) : "—"}
                    </button>
                    <select
                      className="calc-select"
                      value={curToUnit.id}
                      onChange={(e) => setUnitTo(e.target.value)}
                    >
                      {curCatDef.units.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name} ({u.symbol})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div className="calc-conv-foot">
                <span className="calc-rate-info tabular">
                  {curCatDef.name}换算 · 共 {curCatDef.units.length} 种常用单位
                </span>
                <div className="calc-quick-chips">
                  {unitQuickVals.map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={`chip-mini${unitAmount === v ? " active" : ""}`}
                      onClick={() => setUnitAmount(v)}
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="calc-sec-label">全部{curCatDef.name}单位对照（点击任意卡片复制）</div>
            <div className="calc-grid-3">
              {unitPeers.map((p, idx) => (
                <div
                  key={p.id}
                  className={`ts-card calc-mini-card${p.id === curToUnit.id ? " current" : ""}`}
                  onClick={() => copy(p.copyVal, p.name)}
                >
                  <div className="ts-card-head">
                    <span className="ts-card-label">
                      {p.name} <span className="mono">{p.symbol}</span>
                    </span>
                    <div className="ts-card-tools" onClick={(e) => e.stopPropagation()}>
                      {idx < 6 && <kbd className="row-kbd">Alt+{idx + 1}</kbd>}
                      <button
                        type="button"
                        className="mini-btn"
                        title="复制"
                        onClick={() => copy(p.copyVal, p.name)}
                      >
                        <CopyIcon size={12.5} />
                      </button>
                    </div>
                  </div>
                  <div className="ts-card-val mono">{p.display}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ======================== TAB 4: RADIX ======================== */}
        {tab === "radix" && (
          <div className="calc-stack">
            <div className="calc-radix-bar">
              <div className="calc-quick-chips">
                <span className="calc-inline-lbl">常用值</span>
                {RADIX_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`chip-mini mono${radixNum === BigInt(n) && !radixDraft ? " active" : ""}`}
                    onClick={() => {
                      setRadixNum(BigInt(n));
                      setRadixDraft(null);
                      setRadixErr("");
                    }}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <span className="ready-tag tabular">
                {radixStrings.bits} 位 · {radixStrings.bytes} 字节
              </span>
            </div>

            {radixErr && <div className="tr-error">{radixErr}</div>}

            <div className="calc-radix-grid">
              {(
                [
                  {
                    base: "dec",
                    label: "十进制 (DEC · 日常数字 0–9)",
                    val: radixDraft?.base === "dec" ? radixDraft.text : radixStrings.dec,
                    copyVal: radixStrings.dec,
                    sub: radixNum.toLocaleString("zh-CN"),
                    alt: 1,
                  },
                  {
                    base: "hex",
                    label: "十六进制 (HEX · 0–9, A–F)",
                    val: radixDraft?.base === "hex" ? radixDraft.text : radixStrings.hex,
                    copyVal: radixStrings.hexPref,
                    prefChip: radixStrings.hexPref,
                    alt: 2,
                  },
                  {
                    base: "bin",
                    label: "二进制 (BIN · 仅 0 和 1)",
                    val: radixDraft?.base === "bin" ? radixDraft.text : radixStrings.bin,
                    copyVal: radixStrings.binPref,
                    prefChip: radixStrings.binPref,
                    sub: radixStrings.binGrouped,
                    alt: 3,
                  },
                  {
                    base: "oct",
                    label: "八进制 (OCT · 0–7)",
                    val: radixDraft?.base === "oct" ? radixDraft.text : radixStrings.oct,
                    copyVal: radixStrings.octPref,
                    prefChip: radixStrings.octPref,
                    alt: 4,
                  },
                ] as {
                  base: "dec" | "hex" | "bin" | "oct";
                  label: string;
                  val: string;
                  copyVal: string;
                  prefChip?: string;
                  sub?: string;
                  alt: number;
                }[]
              ).map((item) => (
                <div key={item.base} className="calc-radix-card">
                  <div className="ts-card-head">
                    <span className="ts-card-label">{item.label}</span>
                    <div className="ts-card-tools">
                      <kbd className="row-kbd">Alt+{item.alt}</kbd>
                      <button
                        type="button"
                        className="mini-btn"
                        title={`复制 ${item.copyVal}`}
                        onClick={() => copy(item.copyVal, item.base.toUpperCase())}
                      >
                        <CopyIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        title="粘贴回原应用"
                        onClick={() => paste(item.copyVal)}
                      >
                        <PasteIcon size={13} />
                      </button>
                    </div>
                  </div>
                  <input
                    type="text"
                    spellCheck={false}
                    className="calc-radix-input mono"
                    value={item.val}
                    onChange={(e) => handleRadixChange(item.base, e.target.value)}
                    onBlur={() => {
                      if (!radixErr) setRadixDraft(null);
                    }}
                  />
                  <div className="calc-radix-sub">
                    {item.prefChip ? (
                      <button
                        type="button"
                        className="calc-pref-chip mono"
                        title="点击复制带前缀格式"
                        onClick={() => copy(item.prefChip!, item.base.toUpperCase())}
                      >
                        {item.prefChip}
                      </button>
                    ) : (
                      <span className="mono muted">千分位：{item.sub}</span>
                    )}
                    {item.prefChip && item.sub && (
                      <span className="mono muted">{item.sub}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="calc-guide-note">
              在任意一个输入框里直接改数字，其余三个进制会实时同步更新，无需手动记 <code>0x</code> / <code>0b</code> 前缀。
            </div>
          </div>
        )}

        {/* ======================== TAB 5: COLOR ======================== */}
        {tab === "color" && (
          <div className="calc-stack">
            <div className="calc-color-hero">
              <label
                className="calc-color-swatch"
                style={{
                  background: colorSet.hasAlpha ? colorSet.rgbStr : colorSet.hex6,
                  color: colorLuminance > 155 ? "#1b1c1f" : "#ffffff",
                }}
                title="点击打开系统拾色器"
              >
                <input
                  type="color"
                  className="calc-color-native"
                  value={colorSet.hex6}
                  onChange={(e) => {
                    const parsed = parseColorString(e.target.value);
                    if (parsed) {
                      setRgba([parsed[0], parsed[1], parsed[2], rgba[3]]);
                      setColorText(e.target.value.toUpperCase());
                      setColorErr("");
                    }
                  }}
                />
                <span className="calc-swatch-hex mono">{colorSet.hex}</span>
                <span className="calc-swatch-tip">点击调色盘</span>
              </label>

              <div className="calc-color-controls">
                <div className="calc-color-head-row">
                  <div className="calc-field-label">输入或粘贴色值（支持 #HEX / rgb() / hsl()）</div>
                  <button
                    type="button"
                    className="mini-btn calc-pick-btn"
                    title="唤起屏幕取色器"
                    onClick={() => api.startScreenshot("color").catch((e) => notify(errText(e)))}
                  >
                    <PipetteIcon size={12.5} />
                    <span>屏幕取色</span>
                  </button>
                </div>
                <input
                  type="text"
                  spellCheck={false}
                  className="calc-expr-input mono"
                  value={colorText}
                  placeholder="例如 #3b82f6 或 rgb(59, 130, 246)"
                  onChange={(e) => {
                    const val = e.target.value;
                    setColorText(val);
                    const parsed = parseColorString(val);
                    if (parsed) {
                      setRgba(parsed);
                      setColorErr("");
                    } else if (val.trim()) {
                      setColorErr("格式支持 #3b82f6、rgb(59, 130, 246)、hsl(217, 91%, 60%)");
                    } else {
                      setColorErr("");
                    }
                  }}
                />
                {colorErr && <div className="tr-error">{colorErr}</div>}

                <div className="calc-alpha-row">
                  <span className="calc-field-label">不透明度</span>
                  <input
                    type="range"
                    min={0}
                    max={255}
                    value={rgba[3]}
                    onChange={(e) => {
                      const next: [number, number, number, number] = [rgba[0], rgba[1], rgba[2], Number(e.target.value)];
                      setRgba(next);
                      setColorText(formatColorSet(...next).hex);
                      setColorErr("");
                    }}
                  />
                  <span className="mono tabular calc-alpha-val">{alphaPct}%</span>
                </div>

                <div className="calc-preset-dots">
                  <span className="calc-inline-lbl">常用色</span>
                  {COLOR_PRESETS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={`calc-dot-btn${colorSet.hex6 === hex ? " active" : ""}`}
                      style={{ background: hex }}
                      title={hex}
                      onClick={() => {
                        const parsed = parseColorString(hex);
                        if (parsed) {
                          setRgba([parsed[0], parsed[1], parsed[2], 255]);
                          setColorText(hex);
                          setColorErr("");
                        }
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="calc-grid-3">
              {colorCards.map((c, idx) => (
                <div key={c.key} className="ts-card" onClick={() => copy(c.val, c.label)}>
                  <div className="ts-card-head">
                    <span className="ts-card-label">{c.label}</span>
                    <div className="ts-card-tools" onClick={(e) => e.stopPropagation()}>
                      <kbd className="row-kbd">Alt+{idx + 1}</kbd>
                      <button
                        type="button"
                        className="mini-btn"
                        title="复制"
                        onClick={() => copy(c.val, c.label)}
                      >
                        <CopyIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        title="粘贴回原应用"
                        onClick={() => paste(c.val)}
                      >
                        <PasteIcon size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="ts-card-val mono">{c.val}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <ActionDock
        left={<span className={tab === "fx" ? "calc-fx-dock-tip" : "status-pill"}>{dockTip}</span>}
        actions={[
          {
            keycap: "Tab",
            label: "切换分类",
            onClick: () => {
              const idx = CALC_TABS.findIndex((t) => t.id === tab);
              setTab(CALC_TABS[(idx + 1) % CALC_TABS.length].id);
            },
          },
          {
            keycap: "Ctrl+↵",
            label: "粘贴回原应用",
            onClick: primaryCopy
              ? () => {
                  if (tab === "math") recordMathHistory();
                  paste(primaryCopy);
                }
              : undefined,
          },
          {
            keycap: "↵",
            label: primaryLabel,
            primary: true,
            onClick: primaryCopy
              ? () => {
                  if (tab === "math") recordMathHistory();
                  copy(primaryCopy, "已复制结果");
                }
              : undefined,
          },
          {
            keycap: "Esc",
            label: query ? "清空" : "返回",
            onClick: () => (query ? enterMode("calc", "") : enterMode("search")),
          },
        ]}
      />
    </div>
  );
}
