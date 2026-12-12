//! Smart Calculator & Converter:
//! math expressions, units, live currency FX, radix, and colors —
//! supporting both natural Chinese queries and the interactive CalcView workbench.

export type CalcTab = "fx" | "unit" | "math" | "radix" | "color";

export type UnitCat =
  | "len"
  | "weight"
  | "data"
  | "temp"
  | "time"
  | "area"
  | "volume"
  | "speed"
  | "css";

export interface CalcMeta {
  tab: CalcTab;
  amount?: number;
  fromCurrency?: string;
  toCurrency?: string;
  unitCat?: UnitCat;
  fromUnit?: string;
  toUnit?: string;
  radixValue?: bigint;
  hexColor?: string;
  mathExpr?: string;
}

export interface CalcResult {
  kind: "math" | "unit" | "currency" | "radix" | "color";
  label: string;
  expr: string;
  value: string;
  copyValue: string;
  rows: [string, string][];
  color?: string;
  meta: CalcMeta;
}

// ---------------- Currency Metadata & FX ----------------

export interface CurrencyInfo {
  code: string;
  name: string;
  symbol: string;
  region?: string;
  keywords?: string[];
  popular?: boolean;
}

export const CURRENCIES: CurrencyInfo[] = [
  // 常用 / 热门货币（含土耳其里拉）
  {
    code: "CNY",
    name: "人民币",
    symbol: "¥",
    region: "东亚",
    popular: true,
    keywords: ["rmb", "renminbi", "cny", "￥", "元", "块", "块钱", "中国", "大陆", "人仔"],
  },
  {
    code: "USD",
    name: "美元",
    symbol: "$",
    region: "美洲",
    popular: true,
    keywords: ["usd", "us$", "＄", "美金", "美刀", "刀", "美国", "meiyuan", "meijin", "dollar"],
  },
  {
    code: "TRY",
    name: "土耳其里拉",
    symbol: "₺",
    region: "中东/欧洲",
    popular: true,
    keywords: ["try", "tl", "₺", "里拉", "土里拉", "土币", "新里拉", "土耳其", "lira", "turkish", "lila", "tuerqilila"],
  },
  {
    code: "HKD",
    name: "港币",
    symbol: "HK$",
    region: "东亚",
    popular: true,
    keywords: ["hkd", "hk$", "港元", "港纸", "香港", "gangbi", "gangyuan"],
  },
  {
    code: "JPY",
    name: "日元",
    symbol: "JP¥",
    region: "东亚",
    popular: true,
    keywords: ["jpy", "jp¥", "日币", "日圆", "日本", "riyuan", "ribi", "yen"],
  },
  {
    code: "EUR",
    name: "欧元",
    symbol: "€",
    region: "欧洲",
    popular: true,
    keywords: ["eur", "€", "欧", "欧洲", "ouyuan", "euro"],
  },
  {
    code: "GBP",
    name: "英镑",
    symbol: "£",
    region: "欧洲",
    popular: true,
    keywords: ["gbp", "£", "镑", "英国", "yingbang", "pound", "sterling"],
  },
  {
    code: "TWD",
    name: "新台币",
    symbol: "NT$",
    region: "东亚",
    popular: true,
    keywords: ["twd", "nt$", "台币", "台湾", "taibi", "xintaibi"],
  },
  {
    code: "KRW",
    name: "韩元",
    symbol: "₩",
    region: "东亚",
    popular: true,
    keywords: ["krw", "₩", "韩币", "韩国", "hanyuan", "hanbi", "won"],
  },
  {
    code: "SGD",
    name: "新加坡元",
    symbol: "S$",
    region: "东南亚",
    popular: true,
    keywords: ["sgd", "s$", "sg$", "新币", "新元", "新加坡币", "新加坡", "xinbi"],
  },
  {
    code: "AUD",
    name: "澳元",
    symbol: "A$",
    region: "大洋洲",
    popular: true,
    keywords: ["aud", "a$", "au$", "澳币", "澳大利亚", "澳洲", "aoyuan", "aobi"],
  },
  {
    code: "CAD",
    name: "加元",
    symbol: "C$",
    region: "美洲",
    popular: true,
    keywords: ["cad", "c$", "ca$", "加币", "加拿大", "jiayuan", "jiabi"],
  },
  {
    code: "CHF",
    name: "瑞士法郎",
    symbol: "CHF",
    region: "欧洲",
    popular: true,
    keywords: ["chf", "瑞郎", "瑞士", "ruilang", "franc"],
  },
  {
    code: "THB",
    name: "泰铢",
    symbol: "฿",
    region: "东南亚",
    popular: true,
    keywords: ["thb", "฿", "泰币", "泰国", "taizhu", "baht"],
  },
  {
    code: "MYR",
    name: "马来西亚林吉特",
    symbol: "RM",
    region: "东南亚",
    popular: true,
    keywords: ["myr", "rm", "马币", "林吉特", "马来西亚", "mabi", "linjite", "ringgit"],
  },
  {
    code: "MOP",
    name: "澳门元",
    symbol: "MOP$",
    region: "东亚",
    popular: true,
    keywords: ["mop", "mop$", "澳门币", "葡币", "澳门", "aomenbi"],
  },
  {
    code: "NZD",
    name: "新西兰元",
    symbol: "NZ$",
    region: "大洋洲",
    popular: true,
    keywords: ["nzd", "nz$", "纽币", "纽元", "新西兰", "niubi"],
  },
  {
    code: "RUB",
    name: "俄罗斯卢布",
    symbol: "₽",
    region: "欧洲",
    popular: true,
    keywords: ["rub", "₽", "卢布", "俄币", "俄罗斯", "lubu", "ruble"],
  },
  {
    code: "VND",
    name: "越南盾",
    symbol: "₫",
    region: "东南亚",
    popular: true,
    keywords: ["vnd", "₫", "越盾", "越南", "yuenandun", "dong"],
  },
  {
    code: "INR",
    name: "印度卢比",
    symbol: "₹",
    region: "南亚",
    popular: true,
    keywords: ["inr", "₹", "卢比", "印度", "lubi", "rupee"],
  },
  {
    code: "IDR",
    name: "印尼盾",
    symbol: "Rp",
    region: "东南亚",
    popular: true,
    keywords: ["idr", "rp", "印尼卢比", "印尼", "印度尼西亚", "yinnidun", "rupiah"],
  },
  {
    code: "PHP",
    name: "菲律宾比索",
    symbol: "₱",
    region: "东南亚",
    popular: true,
    keywords: ["php", "₱", "菲比索", "菲币", "比索", "菲律宾", "bisuo", "peso"],
  },
  {
    code: "BRL",
    name: "巴西雷亚尔",
    symbol: "R$",
    region: "美洲",
    popular: true,
    keywords: ["brl", "r$", "雷亚尔", "巴币", "巴西", "leiyaer", "real"],
  },
  {
    code: "MXN",
    name: "墨西哥比索",
    symbol: "Mex$",
    region: "美洲",
    popular: true,
    keywords: ["mxn", "mex$", "mx$", "墨比索", "墨西哥", "moxigebisuo"],
  },
  {
    code: "ARS",
    name: "阿根廷比索",
    symbol: "AR$",
    region: "美洲",
    popular: true,
    keywords: ["ars", "ar$", "阿比索", "阿区比索", "阿根廷", "agentingbisuo"],
  },
  {
    code: "AED",
    name: "阿联酋迪拉姆",
    symbol: "AED",
    region: "中东",
    popular: true,
    keywords: ["aed", "迪拉姆", "阿联酋", "迪拜", "dilamu", "dirham"],
  },
  {
    code: "SAR",
    name: "沙特里亚尔",
    symbol: "SAR",
    region: "中东",
    popular: true,
    keywords: ["sar", "里亚尔", "沙特", "shate", "riyal"],
  },
  {
    code: "PLN",
    name: "波兰兹罗提",
    symbol: "zł",
    region: "欧洲",
    popular: true,
    keywords: ["pln", "zł", "兹罗提", "波兰币", "波兰", "ziluoti", "zloty"],
  },

  // 更多全球主要货币
  {
    code: "CNH",
    name: "离岸人民币",
    symbol: "CN¥",
    region: "东亚",
    keywords: ["cnh", "cn¥", "离岸人民币", "离岸"],
  },
  {
    code: "SEK",
    name: "瑞典克朗",
    symbol: "kr",
    region: "欧洲",
    keywords: ["sek", "瑞典克朗", "瑞典", "ruidiankelang"],
  },
  {
    code: "NOK",
    name: "挪威克朗",
    symbol: "kr",
    region: "欧洲",
    keywords: ["nok", "挪威克朗", "挪威", "nuoweikelang"],
  },
  {
    code: "DKK",
    name: "丹麦克朗",
    symbol: "kr",
    region: "欧洲",
    keywords: ["dkk", "丹麦克朗", "丹麦", "danmaikelang"],
  },
  {
    code: "CZK",
    name: "捷克克朗",
    symbol: "Kč",
    region: "欧洲",
    keywords: ["czk", "捷克克朗", "捷克", "jiekekelang"],
  },
  {
    code: "HUF",
    name: "匈牙利福林",
    symbol: "Ft",
    region: "欧洲",
    keywords: ["huf", "福林", "匈牙利", "fulin", "forint"],
  },
  {
    code: "RON",
    name: "罗马尼亚列伊",
    symbol: "lei",
    region: "欧洲",
    keywords: ["ron", "列伊", "罗马尼亚", "lieyi"],
  },
  {
    code: "BGN",
    name: "保加利亚列弗",
    symbol: "лв",
    region: "欧洲",
    keywords: ["bgn", "列弗", "保加利亚"],
  },
  {
    code: "ISK",
    name: "冰岛克朗",
    symbol: "kr",
    region: "欧洲",
    keywords: ["isk", "冰岛克朗", "冰岛"],
  },
  {
    code: "RSD",
    name: "塞尔维亚第纳尔",
    symbol: "RSD",
    region: "欧洲",
    keywords: ["rsd", "塞尔维亚"],
  },
  {
    code: "UAH",
    name: "乌克兰格里夫纳",
    symbol: "₴",
    region: "欧洲",
    keywords: ["uah", "₴", "格里夫纳", "乌克兰", "gelifuna"],
  },
  {
    code: "BYN",
    name: "白俄罗斯卢布",
    symbol: "Br",
    region: "欧洲",
    keywords: ["byn", "白俄卢布", "白俄罗斯"],
  },
  {
    code: "KZT",
    name: "哈萨克斯坦坚戈",
    symbol: "₸",
    region: "中亚",
    keywords: ["kzt", "₸", "坚戈", "哈萨克斯坦", "jiange", "tenge"],
  },
  {
    code: "UZS",
    name: "乌兹别克斯坦索姆",
    symbol: "UZS",
    region: "中亚",
    keywords: ["uzs", "索姆", "乌兹别克斯坦"],
  },
  {
    code: "GEL",
    name: "格鲁吉亚拉里",
    symbol: "₾",
    region: "欧亚",
    keywords: ["gel", "₾", "拉里", "格鲁吉亚"],
  },
  {
    code: "AZN",
    name: "阿塞拜疆马纳特",
    symbol: "₼",
    region: "欧亚",
    keywords: ["azn", "₼", "马纳特", "阿塞拜疆"],
  },
  {
    code: "ILS",
    name: "以色列新谢克尔",
    symbol: "₪",
    region: "中东",
    keywords: ["ils", "₪", "谢克尔", "以色列谢克尔", "以色列", "xiekeer", "shekel"],
  },
  {
    code: "QAR",
    name: "卡塔尔里亚尔",
    symbol: "QAR",
    region: "中东",
    keywords: ["qar", "卡塔尔里亚尔", "卡塔尔"],
  },
  {
    code: "KWD",
    name: "科威特第纳尔",
    symbol: "KWD",
    region: "中东",
    keywords: ["kwd", "科威特第纳尔", "科威特"],
  },
  {
    code: "OMR",
    name: "阿曼里亚尔",
    symbol: "OMR",
    region: "中东",
    keywords: ["omr", "阿曼里亚尔", "阿曼"],
  },
  {
    code: "BHD",
    name: "巴林第纳尔",
    symbol: "BHD",
    region: "中东",
    keywords: ["bhd", "巴林第纳尔", "巴林"],
  },
  {
    code: "JOD",
    name: "约旦第纳尔",
    symbol: "JOD",
    region: "中东",
    keywords: ["jod", "约旦第纳尔", "约旦"],
  },
  {
    code: "EGP",
    name: "埃及镑",
    symbol: "E£",
    region: "中东/非洲",
    keywords: ["egp", "埃镑", "埃及镑", "埃及", "aibang"],
  },
  {
    code: "LBP",
    name: "黎巴嫩镑",
    symbol: "L£",
    region: "中东",
    keywords: ["lbp", "l£", "黎巴嫩里拉", "黎巴嫩镑", "黎巴嫩"],
  },
  {
    code: "SYP",
    name: "叙利亚镑",
    symbol: "S£",
    region: "中东",
    keywords: ["syp", "s£", "叙利亚里拉", "叙利亚镑", "叙利亚"],
  },
  {
    code: "ZAR",
    name: "南非兰特",
    symbol: "R",
    region: "非洲",
    keywords: ["zar", "兰特", "南非兰特", "南非", "lante", "rand"],
  },
  {
    code: "NGN",
    name: "尼日利亚奈拉",
    symbol: "₦",
    region: "非洲",
    keywords: ["ngn", "₦", "奈拉", "尼日利亚奈拉", "尼日利亚", "naila", "naira"],
  },
  {
    code: "KES",
    name: "肯尼亚先令",
    symbol: "KSh",
    region: "非洲",
    keywords: ["kes", "肯尼亚先令", "肯尼亚"],
  },
  {
    code: "MAD",
    name: "摩洛哥迪拉姆",
    symbol: "MAD",
    region: "非洲",
    keywords: ["mad", "摩洛哥迪拉姆", "摩洛哥"],
  },
  {
    code: "PKR",
    name: "巴基斯坦卢比",
    symbol: "Rs",
    region: "南亚",
    keywords: ["pkr", "巴卢比", "巴基斯坦卢比", "巴基斯坦"],
  },
  {
    code: "BDT",
    name: "孟加拉塔卡",
    symbol: "৳",
    region: "南亚",
    keywords: ["bdt", "৳", "塔卡", "孟加拉塔卡", "孟加拉"],
  },
  {
    code: "LKR",
    name: "斯里兰卡卢比",
    symbol: "Rs",
    region: "南亚",
    keywords: ["lkr", "斯里兰卡卢比", "斯里兰卡"],
  },
  {
    code: "NPR",
    name: "尼泊尔卢比",
    symbol: "Rs",
    region: "南亚",
    keywords: ["npr", "尼泊尔卢比", "尼泊尔"],
  },
  {
    code: "KHR",
    name: "柬埔寨瑞尔",
    symbol: "៛",
    region: "东南亚",
    keywords: ["khr", "瑞尔", "柬埔寨瑞尔", "柬埔寨"],
  },
  {
    code: "LAK",
    name: "老挝基普",
    symbol: "₭",
    region: "东南亚",
    keywords: ["lak", "基普", "老挝基普", "老挝"],
  },
  {
    code: "MMK",
    name: "缅甸元",
    symbol: "K",
    region: "东南亚",
    keywords: ["mmk", "缅元", "缅币", "缅甸元", "缅甸"],
  },
  {
    code: "MNT",
    name: "蒙古图格里克",
    symbol: "₮",
    region: "东亚",
    keywords: ["mnt", "₮", "图格里克", "蒙图", "蒙古"],
  },
  {
    code: "CLP",
    name: "智利比索",
    symbol: "CL$",
    region: "美洲",
    keywords: ["clp", "智利比索", "智利"],
  },
  {
    code: "COP",
    name: "哥伦比亚比索",
    symbol: "CO$",
    region: "美洲",
    keywords: ["cop", "哥伦比亚比索", "哥伦比亚"],
  },
  {
    code: "PEN",
    name: "秘鲁索尔",
    symbol: "S/",
    region: "美洲",
    keywords: ["pen", "索尔", "秘鲁索尔", "秘鲁"],
  },
  {
    code: "UYU",
    name: "乌拉圭比索",
    symbol: "$U",
    region: "美洲",
    keywords: ["uyu", "乌拉圭比索", "乌拉圭"],
  },
  {
    code: "DOP",
    name: "多米尼加比索",
    symbol: "RD$",
    region: "美洲",
    keywords: ["dop", "多米尼加比索", "多米尼加"],
  },
  {
    code: "CRC",
    name: "哥斯达黎加科朗",
    symbol: "₡",
    region: "美洲",
    keywords: ["crc", "科朗", "哥斯达黎加"],
  },
];

export const CURRENCY_MAP: Record<string, CurrencyInfo> = Object.fromEntries(
  CURRENCIES.map((c) => [c.code, c]),
);

const intlCurrencyNames: Intl.DisplayNames | null = (() => {
  try {
    return typeof Intl !== "undefined" && "DisplayNames" in Intl
      ? new Intl.DisplayNames(["zh-CN"], { type: "currency" })
      : null;
  } catch {
    return null;
  }
})();

const dynamicCurrencyCache: Record<string, CurrencyInfo> = {};

export function getCurrencyInfo(code: string): CurrencyInfo {
  const upper = code.toUpperCase();
  if (CURRENCY_MAP[upper]) return CURRENCY_MAP[upper];
  if (dynamicCurrencyCache[upper]) return dynamicCurrencyCache[upper];
  let name = upper;
  if (intlCurrencyNames) {
    try {
      const resolved = intlCurrencyNames.of(upper);
      if (resolved && resolved !== upper) name = resolved;
    } catch {
      // ignore unsupported currency code
    }
  }
  const info: CurrencyInfo = { code: upper, name, symbol: upper };
  dynamicCurrencyCache[upper] = info;
  return info;
}

export function buildCurrencyCatalog(rates: Record<string, number>): CurrencyInfo[] {
  const known = new Set(CURRENCIES.map((c) => c.code));
  const curated = CURRENCIES.filter((c) => rates[c.code] != null || DEFAULT_FX[c.code] != null);
  const extras = Object.keys(rates)
    .filter((code) => !known.has(code))
    .sort()
    .map((code) => getCurrencyInfo(code));
  return [...curated, ...extras];
}

export function matchesCurrencySearch(info: CurrencyInfo, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (info.code.toLowerCase().includes(q)) return true;
  if (info.name.toLowerCase().includes(q)) return true;
  if (info.symbol.toLowerCase().includes(q)) return true;
  if (info.region && info.region.toLowerCase().includes(q)) return true;
  if (info.keywords && info.keywords.some((k) => k.toLowerCase().includes(q))) return true;
  return false;
}

export const DEFAULT_FX: Record<string, number> = {
  USD: 1,
  CNY: 6.68,
  CNH: 6.68,
  HKD: 7.84,
  MOP: 8.07,
  TWD: 32.95,
  JPY: 160.86,
  KRW: 1326.8,
  EUR: 0.922,
  GBP: 0.768,
  TRY: 50.9,
  CHF: 0.849,
  AUD: 1.508,
  CAD: 1.424,
  NZD: 1.843,
  SGD: 1.294,
  THB: 34.04,
  MYR: 4.163,
  VND: 26170,
  IDR: 18429,
  PHP: 63.98,
  INR: 93.08,
  PKR: 276.5,
  BDT: 125.23,
  LKR: 332.77,
  NPR: 148.9,
  KHR: 4010,
  LAK: 21800,
  MMK: 2100,
  MNT: 3450,
  RUB: 83.04,
  BYN: 3.27,
  UAH: 45.21,
  KZT: 455.66,
  UZS: 12850,
  GEL: 2.75,
  AZN: 1.7,
  PLN: 4.082,
  SEK: 10.33,
  NOK: 9.82,
  DKK: 6.885,
  CZK: 22.43,
  HUF: 339.9,
  RON: 4.917,
  BGN: 1.803,
  ISK: 126.17,
  RSD: 108.1,
  AED: 3.6725,
  SAR: 3.75,
  QAR: 3.64,
  KWD: 0.3108,
  OMR: 0.3845,
  BHD: 0.376,
  JOD: 0.709,
  ILS: 3.27,
  EGP: 54,
  LBP: 89500,
  SYP: 121.8,
  ZAR: 17.37,
  NGN: 1361.7,
  KES: 129,
  MAD: 9.85,
  BRL: 5.589,
  MXN: 19.57,
  ARS: 1617.6,
  CLP: 1028.8,
  COP: 3440.1,
  PEN: 3.482,
  UYU: 42.5,
  DOP: 60.5,
  CRC: 510,
};

const CURRENCY_ALIAS: Record<string, string> = {
  usd: "USD", "$": "USD", "＄": "USD", "us$": "USD", 美元: "USD", 美金: "USD", 美刀: "USD", 刀: "USD", dollar: "USD", dollars: "USD",
  cny: "CNY", rmb: "CNY", "¥": "CNY", "￥": "CNY", 人民币: "CNY", 元: "CNY", 块: "CNY", 块钱: "CNY",
  cnh: "CNH", "cn¥": "CNH", 离岸人民币: "CNH",
  try: "TRY", tl: "TRY", "₺": "TRY", 里拉: "TRY", 土耳其里拉: "TRY", 土里拉: "TRY", 土币: "TRY", 新里拉: "TRY", lira: "TRY", liras: "TRY",
  eur: "EUR", "€": "EUR", 欧元: "EUR", 欧: "EUR", euro: "EUR", euros: "EUR",
  gbp: "GBP", "£": "GBP", 英镑: "GBP", 镑: "GBP", pound: "GBP", pounds: "GBP",
  jpy: "JPY", "jp¥": "JPY", 日元: "JPY", 日币: "JPY", 日圆: "JPY", yen: "JPY",
  hkd: "HKD", "hk$": "HKD", 港币: "HKD", 港元: "HKD", 港纸: "HKD",
  krw: "KRW", "₩": "KRW", 韩元: "KRW", 韩币: "KRW", won: "KRW",
  twd: "TWD", "nt$": "TWD", 台币: "TWD", 新台币: "TWD",
  aud: "AUD", "a$": "AUD", "au$": "AUD", 澳元: "AUD", 澳币: "AUD",
  cad: "CAD", "c$": "CAD", "ca$": "CAD", 加元: "CAD", 加币: "CAD",
  sgd: "SGD", "s$": "SGD", "sg$": "SGD", 新币: "SGD", 新元: "SGD", 新加坡元: "SGD", 新加坡币: "SGD",
  chf: "CHF", 瑞郎: "CHF", 瑞士法郎: "CHF",
  rub: "RUB", "₽": "RUB", 卢布: "RUB", 俄罗斯卢布: "RUB", 俄币: "RUB",
  thb: "THB", "฿": "THB", 泰铢: "THB", 泰币: "THB",
  myr: "MYR", rm: "MYR", 马币: "MYR", 林吉特: "MYR", 马来西亚林吉特: "MYR",
  mop: "MOP", "mop$": "MOP", 澳门元: "MOP", 澳门币: "MOP", 葡币: "MOP",
  nzd: "NZD", "nz$": "NZD", 纽币: "NZD", 纽元: "NZD", 新西兰元: "NZD",
  vnd: "VND", "₫": "VND", 越南盾: "VND", 越盾: "VND",
  inr: "INR", "₹": "INR", 卢比: "INR", 印度卢比: "INR",
  idr: "IDR", rp: "IDR", 印尼盾: "IDR", 印尼卢比: "IDR",
  php: "PHP", "₱": "PHP", 菲律宾比索: "PHP", 菲比索: "PHP", 菲币: "PHP", 比索: "PHP",
  brl: "BRL", "r$": "BRL", 雷亚尔: "BRL", 巴西雷亚尔: "BRL", 巴币: "BRL",
  mxn: "MXN", "mex$": "MXN", "mx$": "MXN", 墨西哥比索: "MXN", 墨比索: "MXN",
  ars: "ARS", "ar$": "ARS", 阿根廷比索: "ARS", 阿比索: "ARS", 阿区比索: "ARS",
  aed: "AED", 迪拉姆: "AED", 阿联酋迪拉姆: "AED",
  sar: "SAR", 里亚尔: "SAR", 沙特里亚尔: "SAR",
  pln: "PLN", "zł": "PLN", 兹罗提: "PLN", 波兰兹罗提: "PLN", 波兰币: "PLN",
  sek: "SEK", 瑞典克朗: "SEK",
  nok: "NOK", 挪威克朗: "NOK",
  dkk: "DKK", 丹麦克朗: "DKK",
  czk: "CZK", 捷克克朗: "CZK",
  huf: "HUF", 福林: "HUF", 匈牙利福林: "HUF",
  ron: "RON", 列伊: "RON", 罗马尼亚列伊: "RON",
  bgn: "BGN", 列弗: "BGN", 保加利亚列弗: "BGN",
  isk: "ISK", 冰岛克朗: "ISK",
  rsd: "RSD", 塞尔维亚第纳尔: "RSD",
  uah: "UAH", "₴": "UAH", 格里夫纳: "UAH", 乌克兰格里夫纳: "UAH",
  byn: "BYN", 白俄卢布: "BYN", 白俄罗斯卢布: "BYN",
  kzt: "KZT", "₸": "KZT", 坚戈: "KZT", 哈萨克斯坦坚戈: "KZT",
  uzs: "UZS", 索姆: "UZS", 乌兹别克斯坦索姆: "UZS",
  gel: "GEL", "₾": "GEL", 拉里: "GEL", 格鲁吉亚拉里: "GEL",
  azn: "AZN", "₼": "AZN", 马纳特: "AZN", 阿塞拜疆马纳特: "AZN",
  ils: "ILS", "₪": "ILS", 谢克尔: "ILS", 以色列谢克尔: "ILS", 以色列新谢克尔: "ILS",
  qar: "QAR", 卡塔尔里亚尔: "QAR",
  kwd: "KWD", 科威特第纳尔: "KWD",
  omr: "OMR", 阿曼里亚尔: "OMR",
  bhd: "BHD", 巴林第纳尔: "BHD",
  jod: "JOD", 约旦第纳尔: "JOD",
  egp: "EGP", "e£": "EGP", 埃及镑: "EGP", 埃镑: "EGP",
  lbp: "LBP", "l£": "LBP", 黎巴嫩镑: "LBP", 黎巴嫩里拉: "LBP",
  syp: "SYP", "s£": "SYP", 叙利亚镑: "SYP", 叙利亚里拉: "SYP",
  zar: "ZAR", 兰特: "ZAR", 南非兰特: "ZAR",
  ngn: "NGN", "₦": "NGN", 奈拉: "NGN", 尼日利亚奈拉: "NGN",
  kes: "KES", 肯尼亚先令: "KES",
  mad: "MAD", 摩洛哥迪拉姆: "MAD",
  pkr: "PKR", 巴基斯坦卢比: "PKR", 巴卢比: "PKR",
  bdt: "BDT", "৳": "BDT", 塔卡: "BDT", 孟加拉塔卡: "BDT",
  lkr: "LKR", 斯里兰卡卢比: "LKR",
  npr: "NPR", 尼泊尔卢比: "NPR",
  khr: "KHR", "៛": "KHR", 瑞尔: "KHR", 柬埔寨瑞尔: "KHR",
  lak: "LAK", "₭": "LAK", 基普: "LAK", 老挝基普: "LAK",
  mmk: "MMK", 缅元: "MMK", 缅币: "MMK", 缅甸元: "MMK",
  mnt: "MNT", "₮": "MNT", 图格里克: "MNT", 蒙图: "MNT", 蒙古图格里克: "MNT",
  clp: "CLP", "cl$": "CLP", 智利比索: "CLP",
  cop: "COP", "co$": "COP", 哥伦比亚比索: "COP",
  pen: "PEN", 秘鲁索尔: "PEN", 索尔: "PEN",
  uyu: "UYU", 乌拉圭比索: "UYU",
  dop: "DOP", 多米尼加比索: "DOP",
  crc: "CRC", "₡": "CRC", 哥斯达黎加科朗: "CRC",
};

/** Prefix ASCII codes allowed case-insensitively before a number (e.g. "try 299", "usd 50") without colliding with common non-currency words like "top 10", "all 5", "php 8", "cad 2024". */
const PREFIX_SAFE_CODES = new Set([
  "usd", "cny", "rmb", "cnh", "try", "tl", "eur", "gbp", "jpy", "hkd", "krw", "twd",
  "sgd", "aud", "chf", "rub", "thb", "myr", "rm", "mop", "nzd", "vnd", "inr", "idr",
  "brl", "mxn", "ars", "aed", "sar", "pln", "sek", "nok", "dkk", "czk", "huf", "ron",
  "bgn", "isk", "uah", "kzt", "ils", "qar", "kwd", "omr", "bhd", "jod", "egp", "zar",
  "ngn", "pkr", "bdt", "lkr", "clp", "uyu", "lbp", "syp",
]);

/** Curated codes accepted in bare two-token rate queries like "try cny" or "usd jpy". */
const PAIR_SAFE_CODES = new Set([...PREFIX_SAFE_CODES, "cad", "php", "cop", "pen", "mad", "kes"]);

export const DEFAULT_FX_FAVORITES = ["CNY", "USD", "TRY", "HKD", "JPY", "EUR", "GBP", "TWD"];

const FX_FAV_STORAGE_KEY = "pipe:fx-favorites";
const FX_PAIR_STORAGE_KEY = "pipe:fx-pair";

export function loadFxFavorites(): string[] {
  try {
    if (typeof localStorage === "undefined") return [...DEFAULT_FX_FAVORITES];
    const raw = localStorage.getItem(FX_FAV_STORAGE_KEY);
    if (!raw) return [...DEFAULT_FX_FAVORITES];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_FX_FAVORITES];
    const clean = parsed
      .filter((x): x is string => typeof x === "string" && /^[A-Z]{3}$/.test(x.toUpperCase()))
      .map((x) => x.toUpperCase());
    const uniq = Array.from(new Set(clean));
    return uniq.length > 0 ? uniq : [...DEFAULT_FX_FAVORITES];
  } catch {
    return [...DEFAULT_FX_FAVORITES];
  }
}

export function saveFxFavorites(codes: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = Array.from(
      new Set(codes.filter((c) => /^[A-Z]{3}$/.test(c.toUpperCase())).map((c) => c.toUpperCase())),
    );
    if (clean.length > 0) {
      localStorage.setItem(FX_FAV_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function loadFxPair(): { from: string; to: string } {
  try {
    if (typeof localStorage === "undefined") return { from: "USD", to: "CNY" };
    const raw = localStorage.getItem(FX_PAIR_STORAGE_KEY);
    if (!raw) return { from: "USD", to: "CNY" };
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.from === "string" &&
      typeof parsed.to === "string" &&
      /^[A-Z]{3}$/.test(parsed.from) &&
      /^[A-Z]{3}$/.test(parsed.to)
    ) {
      return { from: parsed.from, to: parsed.to };
    }
  } catch {
    // ignore
  }
  return { from: "USD", to: "CNY" };
}

export function saveFxPair(from: string, to: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(FX_PAIR_STORAGE_KEY, JSON.stringify({ from, to }));
  } catch {
    // ignore
  }
}

export function currencyLabel(code: string): string {
  const info = getCurrencyInfo(code);
  return info.name !== info.code ? `${info.name} (${info.code})` : info.code;
}

export function resolveFxRates(fxRates?: Record<string, number>): Record<string, number> {
  if (!fxRates || Object.keys(fxRates).length === 0) return DEFAULT_FX;
  return { ...DEFAULT_FX, ...fxRates };
}

export function convertCurrencyValue(
  amount: number,
  from: string,
  to: string,
  fxRates?: Record<string, number>,
): number | null {
  const rates = resolveFxRates(fxRates);
  const rf = rates[from];
  const rt = rates[to];
  if (!rf || !rt || !Number.isFinite(amount)) return null;
  return (amount / rf) * rt;
}

export function fmtFxRate(rate: number): string {
  if (!Number.isFinite(rate)) return String(rate);
  if (rate === 0) return "0";
  const abs = Math.abs(rate);
  if (abs >= 1000) return String(Number(rate.toFixed(2)));
  if (abs >= 0.01) return String(Number(rate.toFixed(4)));
  if (abs >= 0.0001) return rate.toFixed(6).replace(/\.?0+$/, "");
  if (abs >= 1e-6) return rate.toFixed(8).replace(/\.?0+$/, "");
  return rate.toExponential(4);
}

export function fmtFxCopy(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Object.is(n, -0) || n === 0) return "0";
  const abs = Math.abs(n);
  if (abs >= 1e12) return n.toExponential(4);
  if (abs < 0.01) return fmtFxRate(n);
  if (abs < 1) return fmtNum(n, 4);
  return fmtNum(n, 2);
}

export function resolveCurrencyToken(token: string, fxRates?: Record<string, number>): string | undefined {
  const rates = resolveFxRates(fxRates);
  return resolveCurrency(token.trim(), rates);
}

// ---------------- Unit Definitions & Categories ----------------

export interface UnitItem {
  id: string;
  cat: UnitCat;
  name: string;
  symbol: string;
  factor: number; // relative to category base (unused for temp)
  defaultTo: string;
  aliases: string[];
}

export interface UnitCategoryDef {
  id: UnitCat;
  name: string;
  defaultFrom: string;
  defaultTo: string;
  units: UnitItem[];
}

export const UNIT_CATEGORIES: UnitCategoryDef[] = [
  {
    id: "len",
    name: "长度",
    defaultFrom: "km",
    defaultTo: "m",
    units: [
      { id: "mm", cat: "len", name: "毫米", symbol: "mm", factor: 0.001, defaultTo: "cm", aliases: ["mm", "毫米"] },
      { id: "cm", cat: "len", name: "厘米", symbol: "cm", factor: 0.01, defaultTo: "m", aliases: ["cm", "厘米", "公分"] },
      { id: "dm", cat: "len", name: "分米", symbol: "dm", factor: 0.1, defaultTo: "cm", aliases: ["dm", "分米"] },
      { id: "m", cat: "len", name: "米", symbol: "m", factor: 1, defaultTo: "cm", aliases: ["m", "米", "公尺"] },
      { id: "km", cat: "len", name: "公里", symbol: "km", factor: 1000, defaultTo: "mi", aliases: ["km", "公里", "千米"] },
      { id: "li", cat: "len", name: "里 (市里)", symbol: "里", factor: 500, defaultTo: "km", aliases: ["里", "市里", "华里"] },
      { id: "in", cat: "len", name: "英寸", symbol: "in", factor: 0.0254, defaultTo: "cm", aliases: ["in", "inch", "inches", "英寸", "寸"] },
      { id: "ft", cat: "len", name: "英尺", symbol: "ft", factor: 0.3048, defaultTo: "m", aliases: ["ft", "foot", "feet", "英尺"] },
      { id: "yd", cat: "len", name: "码", symbol: "yd", factor: 0.9144, defaultTo: "m", aliases: ["yd", "yard", "码"] },
      { id: "mi", cat: "len", name: "英里", symbol: "mi", factor: 1609.344, defaultTo: "km", aliases: ["mi", "mile", "miles", "英里"] },
      { id: "nmi", cat: "len", name: "海里", symbol: "nmi", factor: 1852, defaultTo: "km", aliases: ["nmi", "海里"] },
    ],
  },
  {
    id: "weight",
    name: "重量",
    defaultFrom: "kg",
    defaultTo: "jin",
    units: [
      { id: "mg", cat: "weight", name: "毫克", symbol: "mg", factor: 0.001, defaultTo: "g", aliases: ["mg", "毫克"] },
      { id: "g", cat: "weight", name: "克", symbol: "g", factor: 1, defaultTo: "jin", aliases: ["g", "克"] },
      { id: "liang", cat: "weight", name: "两", symbol: "两", factor: 50, defaultTo: "g", aliases: ["两"] },
      { id: "jin", cat: "weight", name: "斤", symbol: "斤", factor: 500, defaultTo: "kg", aliases: ["jin", "斤"] },
      { id: "kg", cat: "weight", name: "公斤", symbol: "kg", factor: 1000, defaultTo: "jin", aliases: ["kg", "公斤", "千克"] },
      { id: "t", cat: "weight", name: "吨", symbol: "t", factor: 1e6, defaultTo: "kg", aliases: ["t", "ton", "吨"] },
      { id: "oz", cat: "weight", name: "盎司", symbol: "oz", factor: 28.349523, defaultTo: "g", aliases: ["oz", "盎司"] },
      { id: "lb", cat: "weight", name: "磅", symbol: "lb", factor: 453.59237, defaultTo: "kg", aliases: ["lb", "lbs", "磅"] },
    ],
  },
  {
    id: "data",
    name: "存储",
    defaultFrom: "mb",
    defaultTo: "gb",
    units: [
      { id: "b", cat: "data", name: "字节", symbol: "B", factor: 1, defaultTo: "kb", aliases: ["b", "byte", "bytes", "字节"] },
      { id: "kb", cat: "data", name: "KB", symbol: "KB", factor: 1024, defaultTo: "mb", aliases: ["kb", "kib"] },
      { id: "mb", cat: "data", name: "MB (兆)", symbol: "MB", factor: 1024 ** 2, defaultTo: "gb", aliases: ["mb", "mib", "兆"] },
      { id: "gb", cat: "data", name: "GB", symbol: "GB", factor: 1024 ** 3, defaultTo: "mb", aliases: ["gb", "gib"] },
      { id: "tb", cat: "data", name: "TB", symbol: "TB", factor: 1024 ** 4, defaultTo: "gb", aliases: ["tb", "tib"] },
      { id: "pb", cat: "data", name: "PB", symbol: "PB", factor: 1024 ** 5, defaultTo: "tb", aliases: ["pb", "pib"] },
      { id: "bit", cat: "data", name: "比特", symbol: "bit", factor: 1 / 8, defaultTo: "b", aliases: ["bit", "bits", "比特"] },
      { id: "kbit", cat: "data", name: "千比特", symbol: "Kb", factor: 1024 / 8, defaultTo: "kb", aliases: [] },
      { id: "mbit", cat: "data", name: "兆比特", symbol: "Mb", factor: 1024 ** 2 / 8, defaultTo: "mb", aliases: [] },
      { id: "gbit", cat: "data", name: "吉比特", symbol: "Gb", factor: 1024 ** 3 / 8, defaultTo: "gb", aliases: [] },
      { id: "tbit", cat: "data", name: "太比特", symbol: "Tb", factor: 1024 ** 4 / 8, defaultTo: "tb", aliases: [] },
    ],
  },
  {
    id: "temp",
    name: "温度",
    defaultFrom: "c",
    defaultTo: "f",
    units: [
      { id: "c", cat: "temp", name: "摄氏度", symbol: "°C", factor: 1, defaultTo: "f", aliases: ["c", "°c", "℃", "摄氏度", "摄氏", "度"] },
      { id: "f", cat: "temp", name: "华氏度", symbol: "°F", factor: 1, defaultTo: "c", aliases: ["f", "°f", "℉", "华氏度", "华氏"] },
      { id: "k", cat: "temp", name: "开尔文", symbol: "K", factor: 1, defaultTo: "c", aliases: ["k", "开尔文"] },
    ],
  },
  {
    id: "time",
    name: "时间",
    defaultFrom: "h",
    defaultTo: "min",
    units: [
      { id: "ms", cat: "time", name: "毫秒", symbol: "ms", factor: 0.001, defaultTo: "s", aliases: ["ms", "毫秒"] },
      { id: "s", cat: "time", name: "秒", symbol: "s", factor: 1, defaultTo: "min", aliases: ["s", "sec", "秒"] },
      { id: "min", cat: "time", name: "分钟", symbol: "min", factor: 60, defaultTo: "s", aliases: ["min", "mins", "分", "分钟"] },
      { id: "h", cat: "time", name: "小时", symbol: "h", factor: 3600, defaultTo: "min", aliases: ["h", "hr", "hrs", "小时", "钟头"] },
      { id: "d", cat: "time", name: "天", symbol: "d", factor: 86400, defaultTo: "h", aliases: ["d", "day", "days", "天", "日"] },
      { id: "w", cat: "time", name: "周", symbol: "w", factor: 604800, defaultTo: "d", aliases: ["w", "week", "weeks", "周", "星期"] },
      { id: "yr", cat: "time", name: "年 (365天)", symbol: "年", factor: 31536000, defaultTo: "d", aliases: ["yr", "year", "years", "年"] },
    ],
  },
  {
    id: "area",
    name: "面积",
    defaultFrom: "m2",
    defaultTo: "mu",
    units: [
      { id: "cm2", cat: "area", name: "平方厘米", symbol: "cm²", factor: 0.0001, defaultTo: "m2", aliases: ["cm2", "cm²", "平方厘米"] },
      { id: "m2", cat: "area", name: "平方米", symbol: "m²", factor: 1, defaultTo: "mu", aliases: ["m2", "m²", "㎡", "平米", "平方", "平方米"] },
      { id: "mu", cat: "area", name: "亩", symbol: "亩", factor: 2000 / 3, defaultTo: "m2", aliases: ["mu", "亩"] },
      { id: "ha", cat: "area", name: "公顷", symbol: "ha", factor: 10000, defaultTo: "mu", aliases: ["ha", "公顷"] },
      { id: "km2", cat: "area", name: "平方公里", symbol: "km²", factor: 1e6, defaultTo: "ha", aliases: ["km2", "km²", "平方公里", "平方千米"] },
      { id: "sqft", cat: "area", name: "平方英尺", symbol: "ft²", factor: 0.09290304, defaultTo: "m2", aliases: ["sqft", "ft2", "ft²", "平方英尺"] },
      { id: "acre", cat: "area", name: "英亩", symbol: "acre", factor: 4046.8564224, defaultTo: "mu", aliases: ["acre", "英亩"] },
    ],
  },
  {
    id: "volume",
    name: "体积",
    defaultFrom: "l",
    defaultTo: "ml",
    units: [
      { id: "ml", cat: "volume", name: "毫升", symbol: "mL", factor: 0.001, defaultTo: "l", aliases: ["ml", "毫升"] },
      { id: "l", cat: "volume", name: "升", symbol: "L", factor: 1, defaultTo: "ml", aliases: ["l", "升"] },
      { id: "m3", cat: "volume", name: "立方米", symbol: "m³", factor: 1000, defaultTo: "l", aliases: ["m3", "m³", "立方米", "方"] },
      { id: "gal", cat: "volume", name: "美制加仑", symbol: "gal", factor: 3.785411784, defaultTo: "l", aliases: ["gal", "加仑"] },
      { id: "floz", cat: "volume", name: "液盎司", symbol: "fl oz", factor: 0.02957353, defaultTo: "ml", aliases: ["floz", "液盎司"] },
    ],
  },
  {
    id: "speed",
    name: "速度",
    defaultFrom: "kmh",
    defaultTo: "mps",
    units: [
      { id: "mps", cat: "speed", name: "米/秒", symbol: "m/s", factor: 1, defaultTo: "kmh", aliases: ["m/s", "mps", "米每秒", "米/秒"] },
      { id: "kmh", cat: "speed", name: "公里/小时", symbol: "km/h", factor: 1 / 3.6, defaultTo: "mps", aliases: ["km/h", "kmh", "kph", "公里每小时", "公里/小时", "千米每小时", "迈"] },
      { id: "mph", cat: "speed", name: "英里/小时", symbol: "mph", factor: 0.44704, defaultTo: "kmh", aliases: ["mph", "英里每小时", "英里/小时"] },
      { id: "kn", cat: "speed", name: "节", symbol: "kn", factor: 1852 / 3600, defaultTo: "kmh", aliases: ["kn", "knot", "节"] },
    ],
  },
  {
    id: "css",
    name: "CSS",
    defaultFrom: "px",
    defaultTo: "rem",
    units: [
      { id: "px", cat: "css", name: "像素", symbol: "px", factor: 1, defaultTo: "rem", aliases: ["px", "像素"] },
      { id: "rem", cat: "css", name: "rem (16px)", symbol: "rem", factor: 16, defaultTo: "px", aliases: ["rem"] },
      { id: "em", cat: "css", name: "em (16px)", symbol: "em", factor: 16, defaultTo: "px", aliases: ["em"] },
      { id: "pt", cat: "css", name: "磅 (pt)", symbol: "pt", factor: 4 / 3, defaultTo: "px", aliases: ["pt"] },
    ],
  },
];

const UNIT_BY_ALIAS: Record<string, UnitItem> = {};
const UNIT_BY_ID: Record<string, UnitItem> = {};
for (const cat of UNIT_CATEGORIES) {
  for (const u of cat.units) {
    UNIT_BY_ID[`${cat.id}:${u.id}`] = u;
    for (const a of u.aliases) {
      UNIT_BY_ALIAS[a.toLowerCase()] = u;
    }
  }
}

function resolveUnit(token: string): UnitItem | undefined {
  const bitIds: Record<string, string> = { Kb: "kbit", kb: "kb", Mb: "mbit", Gb: "gbit", Tb: "tbit" };
  const id = bitIds[token];
  return id ? UNIT_BY_ID[`data:${id}`] : UNIT_BY_ALIAS[token.toLowerCase()];
}

// Ambiguous 1-letter Latin units should NOT auto-trigger without an explicit target
// (prevents false positives on queries like "3d", "4k", "5g", "3m", "2b").
const AMBIGUOUS_SINGLE_LATIN = new Set(["c", "f", "k", "m", "g", "t", "b", "s", "h", "d", "w", "l"]);

export function convertUnitValue(amount: number, from: UnitItem, to: UnitItem): number | null {
  if (from.cat !== to.cat || !Number.isFinite(amount)) return null;
  if (from.cat === "temp") {
    const c =
      from.id === "c" ? amount : from.id === "f" ? ((amount - 32) * 5) / 9 : amount - 273.15;
    if (to.id === "c") return c;
    if (to.id === "f") return (c * 9) / 5 + 32;
    return c + 273.15;
  }
  return (amount * from.factor) / to.factor;
}

// ---------------- Formatting & Chinese RMB Uppercase ----------------

export function fmtNum(n: number, maxDec = 6): string {
  if (!Number.isFinite(n)) return String(n);
  if (Object.is(n, -0)) return "0";
  if (Math.abs(n) >= 1e12 || (Math.abs(n) > 0 && Math.abs(n) < 1e-6)) {
    return n.toExponential(4);
  }
  const rounded = Number(n.toFixed(maxDec));
  return String(rounded);
}

export function fmtMoney(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Object.is(n, -0) || n === 0) return "0";
  const abs = Math.abs(n);
  if (abs >= 1e12) return n.toExponential(4);
  if (abs < 0.0001) return fmtFxRate(n);
  if (abs < 0.01) {
    return n.toFixed(6).replace(/\.?0+$/, "");
  }
  if (abs < 1) {
    return Number(n.toFixed(4)).toLocaleString("zh-CN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    });
  }
  const rounded = Number(n.toFixed(2));
  return rounded.toLocaleString("zh-CN", {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function toChineseRmb(n: number): string | null {
  if (!Number.isFinite(n) || n < 0 || n >= 1e12) return null;
  const cents = Math.round(n * 100);
  if (cents === 0) return "零元整";
  const digits = ["零", "壹", "贰", "叁", "肆", "伍", "陆", "柒", "捌", "玖"];
  const smallUnits = ["", "拾", "佰", "仟"];
  const bigUnits = ["", "万", "亿"];

  const intPart = Math.floor(cents / 100);
  const jiao = Math.floor((cents % 100) / 10);
  const fen = cents % 10;

  let intStr = "";
  if (intPart > 0) {
    let rem = intPart;
    let secIdx = 0;
    let needZeroBeforeLower = false;
    while (rem > 0) {
      const sec = rem % 10000;
      if (sec === 0) {
        if (intStr) needZeroBeforeLower = true;
      } else {
        let s = "";
        let zeroPending = false;
        let dRem = sec;
        for (let i = 0; i < 4 && dRem > 0; i++) {
          const d = dRem % 10;
          if (d === 0) {
            if (s) zeroPending = true;
          } else {
            if (zeroPending) {
              s = "零" + s;
              zeroPending = false;
            }
            s = digits[d] + smallUnits[i] + s;
          }
          dRem = Math.floor(dRem / 10);
        }
        if (needZeroBeforeLower) {
          intStr = "零" + intStr;
          needZeroBeforeLower = false;
        }
        intStr = s + bigUnits[secIdx] + intStr;
        if (sec < 1000 && Math.floor(rem / 10000) > 0) {
          needZeroBeforeLower = true;
        }
      }
      rem = Math.floor(rem / 10000);
      secIdx++;
    }
    intStr += "元";
  }

  let decStr = "";
  if (jiao === 0 && fen === 0) {
    decStr = "整";
  } else if (jiao > 0 && fen === 0) {
    decStr = `${digits[jiao]}角整`;
  } else if (jiao === 0 && fen > 0) {
    decStr = intPart > 0 ? `零${digits[fen]}分` : `${digits[fen]}分`;
  } else {
    decStr = `${digits[jiao]}角${digits[fen]}分`;
  }
  return intStr + decStr;
}

// ---------------- Color Converter ----------------

export function hexToRgba(hex: string): [number, number, number, number] | null {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("") + "ff";
  else if (h.length === 4) h = h.split("").map((c) => c + c).join("");
  else if (h.length === 6) h += "ff";
  if (h.length !== 8 || !/^[0-9a-f]{8}$/i.test(h)) return null;
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
    parseInt(h.slice(6, 8), 16),
  ];
}

export function rgbToHex(r: number, g: number, b: number, a = 255): string {
  const parts = a < 255 ? [r, g, b, a] : [r, g, b];
  return (
    "#" +
    parts
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h *= 60;
  }
  return [Number(h.toFixed(3)), Number((s * 100).toFixed(3)), Number((l * 100).toFixed(3))];
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.max(0, Math.round((r + m) * 255)), Math.max(0, Math.round((g + m) * 255)), Math.max(0, Math.round((b + m) * 255))];
}

export function parseColorString(raw: string): [number, number, number, number] | null {
  const q = raw.trim().replace(/，/g, ",").replace(/（/g, "(").replace(/）/g, ")");
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(q)) {
    return hexToRgba(q);
  }
  const rm = q.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i,
  );
  if (rm) {
    const [r, g, b] = [Number(rm[1]), Number(rm[2]), Number(rm[3])];
    if (r <= 255 && g <= 255 && b <= 255) {
      const a = rm[4] != null ? Math.round(Number(rm[4]) * 255) : 255;
      return [r, g, b, Math.max(0, Math.min(255, a))];
    }
  }
  const hm = q.match(
    /^hsla?\(\s*(\d{1,3}(?:\.\d+)?)\s*,\s*(\d{1,3}(?:\.\d+)?)%\s*,\s*(\d{1,3}(?:\.\d+)?)%(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i,
  );
  if (hm) {
    const [h, s, l] = [Number(hm[1]), Number(hm[2]), Number(hm[3])];
    if (h <= 360 && s <= 100 && l <= 100) {
      const [r, g, b] = hslToRgb(h % 360, s, l);
      const a = hm[4] != null ? Math.round(Number(hm[4]) * 255) : 255;
      return [r, g, b, Math.max(0, Math.min(255, a))];
    }
  }
  return null;
}

export function formatColorSet(r: number, g: number, b: number, a = 255) {
  const hasAlpha = a < 255;
  const alphaStr = Number((a / 255).toFixed(3));
  const hex = rgbToHex(r, g, b, a);
  const hex6 = rgbToHex(r, g, b, 255);
  const rgbStr = hasAlpha ? `rgba(${r}, ${g}, ${b}, ${alphaStr})` : `rgb(${r}, ${g}, ${b})`;
  const [h, s, l] = rgbToHsl(r, g, b);
  const hslStr = hasAlpha ? `hsla(${h}, ${s}%, ${l}%, ${alphaStr})` : `hsl(${h}, ${s}%, ${l}%)`;
  return { hex, hex6, rgbStr, hslStr, hasAlpha, h, s, l, alphaStr };
}

function tryColor(q: string): CalcResult | null {
  const rgba = parseColorString(q);
  if (!rgba) return null;
  const primary = q.trim().startsWith("#") ? "rgb" : "hex";
  const [r, g, b, a] = rgba;
  const c = formatColorSet(r, g, b, a);
  const val = primary === "rgb" ? c.rgbStr : c.hex;
  return {
    kind: "color",
    label: "颜色转换",
    expr: q,
    value: val,
    copyValue: val,
    color: c.hasAlpha ? c.rgbStr : c.hex,
    rows: [
      ["HEX", c.hex],
      [c.hasAlpha ? "RGBA" : "RGB", c.rgbStr],
      [c.hasAlpha ? "HSLA" : "HSL", c.hslStr],
    ],
    meta: { tab: "color", hexColor: c.hex6 },
  };
}

// ---------------- Radix / Base ----------------

export type RadixTarget = "dec" | "hex" | "bin" | "oct";

const RADIX_ALIASES: Record<string, RadixTarget> = {
  dec: "dec",
  decimal: "dec",
  "10": "dec",
  "10进制": "dec",
  十进制: "dec",
  hex: "hex",
  "16": "hex",
  "16进制": "hex",
  十六进制: "hex",
  bin: "bin",
  binary: "bin",
  "2": "bin",
  "2进制": "bin",
  二进制: "bin",
  oct: "oct",
  octal: "oct",
  "8": "oct",
  "8进制": "oct",
  八进制: "oct",
};

export function formatBinGrouped(n: number | bigint): string {
  const sign = n < 0 ? "-" : "";
  const raw = (n < 0 ? -n : n).toString(2);
  const padLen = Math.ceil(raw.length / 4) * 4;
  const padded = raw.length > 4 ? raw.padStart(padLen, "0") : raw;
  return sign + padded.replace(/(.{4})(?=.)/g, "$1 ");
}

export function parseRadixLiteral(raw: string, explicitBase?: RadixTarget): bigint | null {
  const s = raw.trim().toLowerCase().replace(/[\s_]/g, "");
  if (!s) return null;
  let base = 10;
  let body = s;
  if (s.startsWith("0x")) {
    base = 16;
    body = s.slice(2);
  } else if (s.startsWith("0b")) {
    base = 2;
    body = s.slice(2);
  } else if (s.startsWith("0o")) {
    base = 8;
    body = s.slice(2);
  } else if (explicitBase) {
    base = explicitBase === "hex" ? 16 : explicitBase === "bin" ? 2 : explicitBase === "oct" ? 8 : 10;
  }
  const re =
    base === 16 ? /^[0-9a-f]+$/ : base === 2 ? /^[01]+$/ : base === 8 ? /^[0-7]+$/ : /^\d+$/;
  if (!body || !re.test(body)) return null;
  try {
    return BigInt((base === 16 ? "0x" : base === 2 ? "0b" : base === 8 ? "0o" : "") + body);
  } catch {
    return null;
  }
}

function tryRadix(q: string): CalcResult | null {
  const lq = q.trim().toLowerCase();
  let n: bigint | null = null;
  let target: RadixTarget = "dec";

  // Pattern 1: explicit prefix literal alone: 0xff / 0b1010 / 0o77
  if (/^0x[0-9a-f]+$/i.test(lq)) {
    n = parseRadixLiteral(lq);
    target = "dec";
  } else if (/^0b[01]+$/i.test(lq)) {
    n = parseRadixLiteral(lq);
    target = "dec";
  } else if (/^0o[0-7]+$/i.test(lq)) {
    n = parseRadixLiteral(lq);
    target = "dec";
  }

  // Pattern 2: "<num>[srcBase] (to|in|->|转|换|等于多少|是多少|多少|=| ) <targetBase>"
  if (n === null) {
    const conv = lq.match(
      /^(0x[0-9a-f]+|0b[01]+|0o[0-7]+|[0-9a-f]+)\s*(10进制|16进制|2进制|8进制|十进制|十六进制|二进制|八进制)?\s*(?:(?:等于多少|是多少|换算成|换算为|转换成|转换为|等于|多少|转成|转为|换成|换为|->|=>|→|=|转|换|成|到)|\s+(?:to|in|as)\s+|\s+)\s*(dec|decimal|hex|bin|binary|oct|octal|10进制|16进制|2进制|8进制|十进制|十六进制|二进制|八进制)$/i,
    );
    if (conv) {
      const srcBase = conv[2] ? RADIX_ALIASES[conv[2]] : undefined;
      const tgt = RADIX_ALIASES[conv[3]];
      if (tgt) {
        const raw = conv[1];
        const inferredSrc: RadixTarget | undefined =
          srcBase ?? (tgt !== "hex" && /[a-f]/i.test(raw) && !/^0[xbo]/i.test(raw) ? "hex" : undefined);
        const parsed = parseRadixLiteral(raw, inferredSrc);
        if (parsed !== null) {
          n = parsed;
          target = tgt;
        }
      }
    }
  }

  // Pattern 3: "<value><sourceBase>" alone, e.g. "101010二进制", "ff十六进制", "377八进制"
  if (n === null) {
    const solo = lq.match(/^([0-9a-f]+)\s*(16进制|2进制|8进制|十六进制|二进制|八进制)$/i);
    if (solo) {
      const srcBase = RADIX_ALIASES[solo[2]];
      const parsed = parseRadixLiteral(solo[1], srcBase);
      if (parsed !== null) {
        n = parsed;
        target = "dec";
      }
    }
  }

  if (n === null) return null;

  const dec = String(n);
  const hex = `0x${n.toString(16).toUpperCase()}`;
  const bin = `0b${n.toString(2)}`;
  const oct = `0o${n.toString(8)}`;
  const val = target === "hex" ? hex : target === "bin" ? bin : target === "oct" ? oct : dec;
  return {
    kind: "radix",
    label: "进制转换",
    expr: q,
    value: val,
    copyValue: val,
    rows: [
      ["十进制 (DEC)", dec],
      ["十六进制 (HEX)", hex],
      ["二进制 (BIN)", bin],
      ["八进制 (OCT)", oct],
    ],
    meta: { tab: "radix", radixValue: n },
  };
}

// ---------------- Natural Chinese Currency & Unit Converter ----------------

const MAGNITUDE: Record<string, number> = {
  百: 1e2,
  千: 1e3,
  万: 1e4,
  亿: 1e8,
  k: 1e3,
  K: 1e3,
};

/** Parses standard ("1,299.50") as well as Turkish/European ("1.299,50", "299,99") price strings. */
export function parseLocaleNumber(numStr: string): number {
  const s = numStr.trim();
  if (!s) return NaN;
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  let normalized = s;
  if (hasDot && hasComma) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) {
      // European/Turkish: "1.299,50" -> "1299.50"
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      // Standard: "1,299.50" -> "1299.50"
      normalized = s.replace(/,/g, "");
    }
  } else if (hasComma) {
    if (/^-?\d+,\d{1,2}$/.test(s)) {
      // Decimal comma: "299,99" -> "299.99"
      normalized = s.replace(",", ".");
    } else {
      normalized = s.replace(/,/g, "");
    }
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : NaN;
}

function parseScaledAmount(numStr: string, magStr?: string): number {
  const base = parseLocaleNumber(numStr);
  if (!Number.isFinite(base)) return NaN;
  return magStr && MAGNITUDE[magStr] ? base * MAGNITUDE[magStr] : base;
}

const LEAD_SYMBOL_RE =
  /^(MOP\$|Mex\$|HK\$|NT\$|US\$|AU\$|CA\$|SG\$|NZ\$|MX\$|AR\$|CL\$|CO\$|JP¥|CN¥|A\$|C\$|S\$|R\$|E£|L£|S£|zł|[$＄€£¥￥₩฿₽₫₹₺₱₪₦₴₸৳៛₭₮₾₼₡])\s*(-?[\d.,]+)\s*([百千万亿]|k(?=\s|[^\x00-\x7f]|$))?(.*)$/i;

const FX_CONNECTOR_PREFIX_RE =
  /^(?:等于多少钱|是多少钱|值多少钱|等于多少|是多少|相当于多少|相当于|折合多少|折合成|折合为|折合|合多少|合成|换算成|换算为|换算|转换成|转换为|转换|兑换成|兑换为|兑换|值多少|多少钱|等于|多少|转成|转为|换成|换为|->|=>|→|=|转|换|兑|对|合|成|到|to\b|in\b|as\b)\s*/i;

const TRAILING_QUESTION_RE =
  /^(?:等于多少钱|是多少钱|值多少钱|多少钱|等于多少|是多少|相当于多少|折合多少|合多少|值多少|多少)$/;

function stripTargetConnector(rest: string): { toRaw: string | null } | null {
  const trimmed = rest.trim();
  if (!trimmed) return { toRaw: null };
  if (TRAILING_QUESTION_RE.test(trimmed)) return { toRaw: null };
  const tgt = trimmed.replace(FX_CONNECTOR_PREFIX_RE, "").trim();
  if (!tgt) return { toRaw: null };
  if (/\s/.test(tgt)) return null;
  return { toRaw: tgt };
}

function splitConversionParts(
  raw: string,
): {
  amount: number;
  fromRaw: string;
  toRaw: string | null;
  hasLeadSym: boolean;
  prefixCode?: boolean;
} | null {
  const q = raw.trim().replace(/[？?！!。]+$/g, "").trim();
  if (!q) return null;

  // 1. Leading currency symbol: "$100", "₺299,99", "HK$200转人民币", "R$150 to cny", "¥500"
  const lead = q.match(LEAD_SYMBOL_RE);
  if (lead) {
    const amount = parseScaledAmount(lead[2], lead[3]);
    if (!Number.isFinite(amount)) return null;
    const sym = lead[1];
    const parsedTgt = stripTargetConnector(lead[4]);
    if (!parsedTgt) return null;
    return { amount, fromRaw: sym, toRaw: parsedTgt.toRaw, hasLeadSym: true };
  }

  // 2. Leading currency code/name + number: "TRY 299.99", "TRY299", "TL299", "USD100", "里拉 500", "里拉500"
  const leadWord = q.match(
    /^(?:(USD|CNY|RMB|CNH|TRY|TL|EUR|GBP|JPY|HKD|KRW|TWD|SGD|AUD|CHF|RUB|THB|MYR|RM|Rp|MOP|NZD|VND|INR|IDR|BRL|MXN|ARS|AED|SAR|PLN)\s*(-?[\d.,]+)|([^\s\d.,+\-*/=()]+)\s+(-?[\d.,]+)|([^\x00-\x7f]+)(-?[\d.,]+))\s*([百千万亿]|k(?=\s|[^\x00-\x7f]|$))?(.*)$/i,
  );
  if (leadWord) {
    const fromRaw = (leadWord[1] ?? leadWord[3] ?? leadWord[5] ?? "").trim();
    const numPart = leadWord[2] ?? leadWord[4] ?? leadWord[6] ?? "";
    const amount = parseScaledAmount(numPart, leadWord[7]);
    if (fromRaw && Number.isFinite(amount)) {
      const parsedTgt = stripTargetConnector(leadWord[8] ?? "");
      if (parsedTgt) {
        return { amount, fromRaw, toRaw: parsedTgt.toRaw, hasLeadSym: false, prefixCode: true };
      }
    }
  }

  // 3. Standard leading number (+ optional 百/千/万/亿/k) + unit/currency tail
  const head = q.match(/^(-?[\d.,]+)\s*([百千万亿]|k(?=\s|[^\x00-\x7f]))?\s*(.+)$/i);
  if (!head) return null;
  const amount = parseScaledAmount(head[1], head[2]);
  if (!Number.isFinite(amount)) return null;
  const tail = head[3].trim();
  if (!tail) return null;

  // Trailing question phrase with no explicit target: "100里拉等于多少", "100里拉多少钱", "100美元是多少"
  const qOnly = tail.match(
    /^([^\s]+?)\s*(?:等于多少钱|是多少钱|值多少钱|多少钱|等于多少|是多少|相当于多少|折合多少|合多少|值多少|多少)$/,
  );
  if (qOnly) {
    return { amount, fromRaw: qOnly[1], toRaw: null, hasLeadSym: false };
  }

  // Try explicit connector (Chinese or symbolic or spaced English "to"/"in"/"as")
  const conn = tail.match(
    /^([^\s]+?)\s*(?:等于多少|是多少|相当于多少|相当于|折合多少|折合成|折合为|折合|合多少|合成|换算成|换算为|换算|转换成|转换为|转换|兑换成|兑换为|兑换|等于|多少|转成|转为|换成|换为|->|=>|→|=|转|换|兑|对|合|成|到|\s+(?:to|in|as)\s+)\s*([^\s]+)$/i,
  );
  if (conn) {
    return { amount, fromRaw: conn[1], toRaw: conn[2], hasLeadSym: false };
  }

  // Slash currency pair with amount: "100 TRY/CNY" (avoid colliding with speed units like km/h, m/s)
  if (!UNIT_BY_ALIAS[tail.toLowerCase()]) {
    const slash = tail.match(/^([^\s/]+)\s*\/\s*([^\s/]+)$/);
    if (slash) {
      return { amount, fromRaw: slash[1], toRaw: slash[2], hasLeadSym: false };
    }
  }

  // Space-separated two tokens: "100 usd cny", "100 美元 人民币", "512 mb gb"
  const pair = tail.match(/^([^\s]+)\s+([^\s]+)$/);
  if (pair) {
    return { amount, fromRaw: pair[1], toRaw: pair[2], hasLeadSym: false };
  }

  // Single unit only: "100美元", "100里拉", "512mb", "37度", "10公里"
  if (!/\s/.test(tail)) {
    return { amount, fromRaw: tail, toRaw: null, hasLeadSym: false };
  }

  return null;
}

function resolveCurrency(
  token: string,
  rates: Record<string, number>,
  allowGenericMoneyTarget = false,
): string | undefined {
  const low = token.toLowerCase();
  if (allowGenericMoneyTarget && (low === "钱" || low === "人民币钱")) return "CNY";
  if (CURRENCY_ALIAS[low]) return CURRENCY_ALIAS[low];
  const upper = token.toUpperCase();
  // Only accept 3-letter ISO currency codes directly from live rates table
  if (/^[A-Z]{3}$/.test(upper) && rates[upper]) return upper;
  return undefined;
}

function isAllowedPrefixToken(token: string, hasExplicitTarget: boolean): boolean {
  if (/[^\x00-\x7f]/.test(token)) return true; // Chinese / symbol
  if (hasExplicitTarget) return true;
  if (PREFIX_SAFE_CODES.has(token.toLowerCase())) return true;
  // For ambiguous 3-letter English-word codes (PHP/CAD/ALL/TOP/PEN/CUP...), require ALL CAPS.
  return /^[A-Z]{3}$/.test(token);
}

function buildCurrencyResult(
  amount: number,
  cf: string,
  ct: string,
  rates: Record<string, number>,
  isRateQuery = false,
): CalcResult | null {
  if (!rates[cf] || !rates[ct]) return null;
  const usd = amount / rates[cf];
  const res = usd * rates[ct];
  const ctInfo = getCurrencyInfo(ct);
  const cfInfo = getCurrencyInfo(cf);
  const unitRate = rates[ct] / rates[cf];
  const revRate = rates[cf] / rates[ct];
  const val = `${isRateQuery ? fmtFxRate(res) : fmtFxCopy(res)} ${ct}`;
  const favs = loadFxFavorites();
  const quickPool = Array.from(new Set([...favs, ...DEFAULT_FX_FAVORITES]));
  const quick = quickPool.filter((c) => c !== cf && c !== ct && rates[c]);

  const rows: [string, string][] = [
    [`参考汇率 (1 ${cf})`, `${fmtFxRate(unitRate)} ${ct}`],
    [`反向汇率 (1 ${ct})`, `${fmtFxRate(revRate)} ${cf}`],
  ];
  if (isRateQuery || amount === 1) {
    rows.push([`100 ${cf}`, `${fmtMoney(unitRate * 100)} ${ct}`]);
  } else {
    rows.push([currencyLabel(ct), `${fmtMoney(res)} ${ct}`]);
  }
  if (ct === "CNY" && res > 0 && res < 1e12) {
    const upper = toChineseRmb(res);
    if (upper) rows.push(["人民币大写", upper]);
  }
  for (const c of quick.slice(0, 3)) {
    rows.push([currencyLabel(c), `${fmtMoney(usd * rates[c])} ${c}`]);
  }
  const cfDisp = cfInfo.name !== cf ? `${cfInfo.name} (${cf})` : cf;
  const ctDisp = ctInfo.name !== ct ? ctInfo.name : ct;
  return {
    kind: "currency",
    label: "汇率换算",
    expr: `${fmtNum(amount, 2)} ${cfDisp} → ${ctDisp}`,
    value: val,
    copyValue: isRateQuery ? fmtFxRate(res) : fmtFxCopy(res),
    rows,
    meta: { tab: "fx", amount, fromCurrency: cf, toCurrency: ct },
  };
}

function tryRateQuery(raw: string, rates: Record<string, number>): CalcResult | null {
  const q = raw.trim().replace(/[？?！!。]+$/g, "").trim();
  if (!q) return null;

  // 1. "<c1>兑<c2>汇率" / "<c1>汇率" / "汇率 <c1>"
  const ratePair = q.match(
    /^([^\s]+?)\s*(?:兑|对|转|换|\/|to\b)\s*([^\s]+?)\s*汇率$/i,
  );
  if (ratePair) {
    const cf = resolveCurrency(ratePair[1], rates);
    const ct = resolveCurrency(ratePair[2], rates, true);
    if (cf && ct) return buildCurrencyResult(1, cf, ct, rates, true);
  }

  const rateSuffix = q.match(/^([^\s]+?)\s*汇率$/);
  if (rateSuffix) {
    const cf = resolveCurrency(rateSuffix[1], rates);
    if (cf) {
      const ct = cf === "CNY" ? "USD" : "CNY";
      return buildCurrencyResult(1, cf, ct, rates, true);
    }
  }

  const ratePrefix = q.match(/^汇率\s*([^\s]+)(?:\s+([^\s]+))?$/);
  if (ratePrefix) {
    const cf = resolveCurrency(ratePrefix[1], rates);
    if (cf) {
      const ct = ratePrefix[2]
        ? resolveCurrency(ratePrefix[2], rates, true)
        : cf === "CNY"
          ? "USD"
          : "CNY";
      if (ct) return buildCurrencyResult(1, cf, ct, rates, true);
    }
  }

  // 2. Explicit pair without number: "TRY/CNY", "里拉兑人民币", "人民币换里拉", "try to cny"
  const explicitPair = q.match(
    /^([^\s/]+?)\s*(?:\/|->|=>|→|兑|对|转成|转为|换成|换为|换算成|换算为|换算|转换成|转换为|转换|兑换成|兑换为|兑换|转|换|\s+(?:to|in)\s+)\s*([^\s/]+)$/i,
  );
  if (explicitPair) {
    const cf = resolveCurrency(explicitPair[1], rates);
    const ct = resolveCurrency(explicitPair[2], rates, true);
    if (cf && ct && cf !== ct) {
      return buildCurrencyResult(1, cf, ct, rates, true);
    }
  }

  // 3. Space-separated pair without number: "try cny", "里拉 人民币", "人民币 里拉"
  const spacePair = q.match(/^([^\s]+)\s+([^\s]+)$/);
  if (spacePair) {
    const [t1, t2] = [spacePair[1], spacePair[2]];
    const t1Safe = /[^\x00-\x7f]/.test(t1) || PAIR_SAFE_CODES.has(t1.toLowerCase()) || /^[A-Z]{3}$/.test(t1);
    const t2Safe = /[^\x00-\x7f]/.test(t2) || PAIR_SAFE_CODES.has(t2.toLowerCase()) || /^[A-Z]{3}$/.test(t2);
    if (t1Safe && t2Safe) {
      const cf = resolveCurrency(t1, rates);
      const ct = resolveCurrency(t2, rates);
      if (cf && ct && cf !== ct) {
        return buildCurrencyResult(1, cf, ct, rates, true);
      }
    }
  }

  return null;
}

function tryConvert(q: string, fxRates: Record<string, number>): CalcResult | null {
  const rates = resolveFxRates(fxRates);

  const rateHit = tryRateQuery(q, rates);
  if (rateHit) return rateHit;

  const parts = splitConversionParts(q);
  if (!parts) return null;
  const { amount, fromRaw, toRaw, prefixCode } = parts;
  const fromKey = fromRaw.toLowerCase();
  const toKey = toRaw?.toLowerCase() ?? null;

  // 1. Currency conversion (explicit target or smart default)
  const cf = resolveCurrency(fromRaw, rates);
  if (cf && rates[cf] && (!prefixCode || isAllowedPrefixToken(fromRaw, toRaw !== null))) {
    const ct = toRaw ? resolveCurrency(toRaw, rates, true) : cf === "CNY" ? "USD" : "CNY";
    if (ct && rates[ct]) {
      return buildCurrencyResult(amount, cf, ct, rates, false);
    }
  }

  if (prefixCode) return null;

  // 2. Unit conversion (including temperature)
  const uf = resolveUnit(fromRaw);
  if (uf) {
    // Prevent false positives like "3d", "4k", "5g", "3m" when no target is given
    if (!toKey && AMBIGUOUS_SINGLE_LATIN.has(fromKey)) {
      return null;
    }
    const ut = toRaw ? resolveUnit(toRaw) : UNIT_BY_ID[`${uf.cat}:${uf.defaultTo}`];
    if (ut && uf.cat === ut.cat) {
      const res = convertUnitValue(amount, uf, ut);
      if (res === null) return null;
      const catDef = UNIT_CATEGORIES.find((c) => c.id === uf.cat)!;
      const maxDec = uf.cat === "temp" ? 2 : 4;
      const val = `${fmtNum(res, maxDec)} ${ut.symbol}`;
      const rows: [string, string][] = catDef.units
        .slice(0, 6)
        .map((u) => {
          const v = convertUnitValue(amount, uf, u) ?? 0;
          return [`${u.name} (${u.symbol})`, `${fmtNum(v, maxDec)} ${u.symbol}`];
        });
      return {
        kind: "unit",
        label: uf.cat === "temp" ? "温度换算" : `${catDef.name}换算`,
        expr: `${fmtNum(amount, 4)} ${uf.name} (${uf.symbol}) → ${ut.name}`,
        value: val,
        copyValue: fmtNum(res, maxDec),
        rows,
        meta: { tab: "unit", amount, unitCat: uf.cat, fromUnit: uf.id, toUnit: ut.id },
      };
    }
  }

  return null;
}

// ---------------- Safe Recursive-Descent Math Evaluator (CSP-safe) ----------------

type MathToken =
  | { kind: "num"; v: number }
  | { kind: "id"; v: string }
  | { kind: "op"; v: string };

const MATH_FUNCS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  pow: (a, b) => Math.pow(a, b),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  avg: (...xs) => xs.reduce((a, b) => a + b, 0) / xs.length,
};

export function normalizeMathInput(raw: string): string {
  return raw
    .trim()
    .replace(/[＝=]+$/g, "")
    .replace(/＋/g, "+")
    .replace(/[－—–]/g, "-")
    .replace(/[×✕✖＊]/g, "*")
    .replace(/[÷／]/g, "/")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/，/g, ",")
    .replace(/％/g, "%")
    .replace(/π/gi, "pi")
    .replace(/(\d)。(\d)/g, "$1.$2")
    .replace(/²/g, "^2")
    .replace(/³/g, "^3")
    .replace(/√\s*\(/g, "sqrt(")
    .replace(/√\s*(\d+(?:\.\d+)?)/g, "sqrt($1)")
    .replace(/(\d),(?=\d{3}\b)/g, "$1");
}

function tokenizeMath(s: string): { tokens: MathToken[]; hasOpOrFn: boolean } | null {
  const raw: MathToken[] = [];
  let hasOpOrFn = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && s[i + 1] >= "0" && s[i + 1] <= "9")) {
      const m = s.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i);
      if (!m) return null;
      const v = Number(m[0]);
      if (!Number.isFinite(v)) return null;
      if (/e/i.test(m[0])) hasOpOrFn = true;
      raw.push({ kind: "num", v });
      i += m[0].length;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      const m = s.slice(i).match(/^[a-z]+/i);
      if (!m) return null;
      const id = m[0].toLowerCase();
      if (id !== "pi" && id !== "e" && !(id in MATH_FUNCS)) return null;
      if (id === "pi" || id in MATH_FUNCS) hasOpOrFn = true;
      raw.push({ kind: "id", v: id });
      i += m[0].length;
      continue;
    }
    if (ch === "*" && s[i + 1] === "*") {
      hasOpOrFn = true;
      raw.push({ kind: "op", v: "^" });
      i += 2;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      if ("+-*/%^".includes(ch)) hasOpOrFn = true;
      raw.push({ kind: "op", v: ch });
      i++;
      continue;
    }
    return null;
  }
  if (!raw.length) return null;

  // Insert implicit multiplication: "2pi" -> "2*pi", "2(3+4)" -> "2*(3+4)", "(2+3)(4+5)" -> "(2+3)*(4+5)"
  const tokens: MathToken[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const cur = raw[idx];
    const prev = tokens[tokens.length - 1];
    if (prev) {
      const prevEndsValue =
        prev.kind === "num" ||
        (prev.kind === "op" && prev.v === ")") ||
        (prev.kind === "id" && (prev.v === "pi" || prev.v === "e"));
      const curStartsValue =
        cur.kind === "id" ||
        (cur.kind === "op" && cur.v === "(") ||
        (cur.kind === "num" && prev.kind === "op" && prev.v === ")");
      if (prevEndsValue && curStartsValue) {
        tokens.push({ kind: "op", v: "*" });
        hasOpOrFn = true;
      }
    }
    tokens.push(cur);
  }
  return { tokens, hasOpOrFn };
}

interface EvalVal {
  v: number;
  isPct: boolean;
}

function evalMathTokens(tokens: MathToken[]): number | null {
  let pos = 0;
  const peek = (offset = 0) => tokens[pos + offset];
  const eatOp = (op: string) => {
    const t = tokens[pos];
    if (t && t.kind === "op" && t.v === op) {
      pos++;
      return true;
    }
    return false;
  };

  function isPostfixPercent(): boolean {
    const t = peek();
    if (!t || t.kind !== "op" || t.v !== "%") return false;
    const next = peek(1);
    if (!next) return true;
    // If followed by binary operator, closing paren, comma, or another %, it's a postfix percentage
    if (next.kind === "op" && "+-*/^),%".includes(next.v)) return true;
    return false;
  }

  function parseAdd(): EvalVal {
    let left = parseMul();
    while (true) {
      if (eatOp("+")) {
        const right = parseMul();
        if (!left.isPct && right.isPct) {
          left = { v: left.v * (1 + right.v), isPct: false };
        } else {
          left = { v: left.v + right.v, isPct: left.isPct && right.isPct };
        }
      } else if (eatOp("-")) {
        const right = parseMul();
        if (!left.isPct && right.isPct) {
          left = { v: left.v * (1 - right.v), isPct: false };
        } else {
          left = { v: left.v - right.v, isPct: left.isPct && right.isPct };
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseMul(): EvalVal {
    let left = parseUnary();
    while (true) {
      if (eatOp("*")) {
        const right = parseUnary();
        left = { v: left.v * right.v, isPct: false };
      } else if (eatOp("/")) {
        const right = parseUnary();
        left = { v: left.v / right.v, isPct: false };
      } else if (peek()?.kind === "op" && peek()?.v === "%" && !isPostfixPercent()) {
        pos++;
        const right = parseUnary();
        left = { v: left.v % right.v, isPct: false };
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): EvalVal {
    if (eatOp("+")) return parseUnary();
    if (eatOp("-")) {
      const inner = parseUnary();
      return { v: -inner.v, isPct: inner.isPct };
    }
    return parsePower();
  }

  function parsePower(): EvalVal {
    const base = parsePostfix();
    if (eatOp("^")) {
      const exp = parseUnary();
      return { v: Math.pow(base.v, exp.v), isPct: false };
    }
    return base;
  }

  function parsePostfix(): EvalVal {
    let cur = parsePrimary();
    while (isPostfixPercent()) {
      pos++;
      cur = { v: cur.v / 100, isPct: true };
    }
    return cur;
  }

  function parsePrimary(): EvalVal {
    const t = peek();
    if (!t) throw new Error("eof");
    if (t.kind === "num") {
      pos++;
      return { v: t.v, isPct: false };
    }
    if (t.kind === "id") {
      pos++;
      if (t.v === "pi") return { v: Math.PI, isPct: false };
      if (t.v === "e") return { v: Math.E, isPct: false };
      const fn = MATH_FUNCS[t.v];
      if (!fn || !eatOp("(")) throw new Error("fn");
      const args: number[] = [];
      if (!eatOp(")")) {
        do {
          args.push(parseAdd().v);
        } while (eatOp(","));
        if (!eatOp(")")) throw new Error("rparen");
      }
      if (args.length === 0) throw new Error("args");
      if (t.v === "pow" && args.length !== 2) throw new Error("pow-args");
      if (t.v !== "pow" && t.v !== "min" && t.v !== "max" && t.v !== "avg" && args.length !== 1) {
        throw new Error("unary-args");
      }
      return { v: fn(...args), isPct: false };
    }
    if (eatOp("(")) {
      const res = parseAdd();
      if (!eatOp(")")) throw new Error("rparen");
      return { v: res.v, isPct: false };
    }
    throw new Error("unexpected");
  }

  try {
    const res = parseAdd();
    if (pos !== tokens.length || typeof res.v !== "number" || !Number.isFinite(res.v)) return null;
    return res.v;
  } catch {
    return null;
  }
}

export function evaluateMathExpr(raw: string, allowPlainNumber = false): number | null {
  const normalized = normalizeMathInput(raw);
  const tok = tokenizeMath(normalized);
  if (!tok) return null;
  if (!allowPlainNumber && !tok.hasOpOrFn) return null;
  return evalMathTokens(tok.tokens);
}

export function mathErrorHint(raw: string): string {
  const s = normalizeMathInput(raw);
  if (!s) return "请输入算式";
  const tokens = tokenizeMath(s);
  if (!tokens) return "包含无法识别的数字、符号或函数";
  let depth = 0;
  for (const token of tokens.tokens) {
    if (token.kind === "op" && token.v === "(") depth++;
    if (token.kind === "op" && token.v === ")" && --depth < 0) return "括号不匹配";
  }
  if (depth !== 0) return "括号不匹配";
  if (/\/\s*[+-]?0+(?:\.0+)?\s*$/.test(s)) return "除数不能为零";
  return "表达式不完整、函数参数有误或结果超出范围";
}

function tryMath(q: string): CalcResult | null {
  const v = evaluateMathExpr(q, false);
  if (v === null) return null;
  const str = fmtNum(v, 10);
  const rows: [string, string][] = [["精确值", str]];
  if (Math.abs(v) >= 1000 && Math.abs(v) < 1e12) {
    rows.push(["千分位", Number(v.toFixed(6)).toLocaleString("zh-CN", { maximumFractionDigits: 6 })]);
  }
  if (Number.isInteger(v) && Math.abs(v) <= 0xffffffff) {
    const hex =
      v < 0
        ? `-0x${Math.abs(v).toString(16).toUpperCase()}`
        : `0x${v.toString(16).toUpperCase()}`;
    rows.push(["十六进制", hex]);
  }
  if (v > 0 && v < 1e12) {
    const rmb = toChineseRmb(v);
    if (rmb) rows.push(["人民币大写", rmb]);
  }
  return {
    kind: "math",
    label: "计算结果",
    expr: q.replace(/[＝=]+$/, "").trim(),
    value: str,
    copyValue: str,
    rows,
    meta: { tab: "math", mathExpr: q.replace(/[＝=]+$/, "").trim() },
  };
}

export function evaluateSmart(raw: string, fxRates: Record<string, number> = {}): CalcResult | null {
  const q = raw.trim();
  if (!q) return null;
  return tryColor(q) ?? tryRadix(q) ?? tryConvert(q, fxRates) ?? tryMath(q);
}
