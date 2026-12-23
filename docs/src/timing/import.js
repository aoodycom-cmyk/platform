import { lastCompletedSession, validEarningsDate } from "./engine.js";
import { FRANKLIN_V3_SECURITY_UNITS } from "../externalAnalysis/v3Contract.js";
import { SECTOR_SYMBOLS } from "./provider.js";

const MAX_BYTES = 3 * 1024 * 1024;
const KEYS = ["date", "open", "high", "low", "close", "volume"];
const MESSAGES = {
  files: ["اختر ملف بيانات واحدا أو حتى ثلاثة ملفات أسعار بصيغة CSV.", "Choose one JSON file or up to three CSV files."],
  size: ["أقصى حجم للملفات مجتمعة 3 ميغابايت.", "Maximum combined size is 3 MiB."],
  read: ["تعذرت قراءة الملف. استخدم ملفا نصيا بترميز UTF-8.", "Cannot read file. Use a UTF-8 text file."],
  csv: ["تحقق من أعمدة ملف الأسعار وعدد الحقول. استخدم القالب المتاح.", "Check CSV headers and field counts against the template."],
  json: ["بنية بيانات الأسعار غير صالحة. يلزم رمز السهم والعملة وسجل الجلسات.", "Invalid JSON market data. Provide ticker, currency and daily bars."],
  ticker: ["تحقق من رمز السهم وصندوق القطاع ومرجع السوق SPY. سمّ كل ملف برمزه أو أضف عمود Symbol.", "Check stock, sector and SPY symbols. Name each CSV by symbol or add a Symbol column."],
  currency: ["يلزم استخدام الدولار الأمريكي وأسعار معدلة لتجزئة الأسهم.", "Use USD prices adjusted for stock splits."],
  unit: ["تحقّق من وحدة التداول في ملف الأسعار.", "Check the security unit in the price file."],
  earnings: ["يلزم تاريخ نتائج صالح بصيغة YYYY-MM-DD.", "Use an earnings date in YYYY-MM-DD format."],
  date: ["يلزم تاريخ جلسة أمريكية مكتملة بصيغة YYYY-MM-DD.", "Use a completed US session date in YYYY-MM-DD format."],
  duplicate: ["يتكرر تاريخ جلسة للرمز نفسه. أزل التكرار ثم أعد الاستيراد.", "Duplicate session for the same symbol. Remove duplicate rows."],
  bar: ["تحقق من أسعار الافتتاح والأعلى والأدنى والإغلاق وحجم التداول الموجب.", "Check open, high, low, close and positive volume."],
  missing: ["لا يحتوي الملف على جلسات للسهم المحدد.", "No daily bars found for this stock."]
};

export function importTemplate(ticker, sectorSymbol) {
  // An empty template must not be mistaken for a real price observation.
  return "Symbol,Date,Open,High,Low,Close,Volume\r\n";
}

const symbolOf = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9.-]{0,11}$/.test(value.trim())
  ? value.trim().toUpperCase() : null;

function csvRows(text, filename, add, fail) {
  // The format permits numeric fields and symbols only. Multiline cells,
  // spreadsheet formulas, and escaped quotes are not valid market data.
  const rows = text.split(/\r\n?|\n/);
  const cells = (line, index) => {
    if (line.length > 512) fail("csv", index);
    return line.split(",").map(field => {
      const value = field.trim();
      if (value.includes('"') && !/^"[^"]*"$/.test(value)) fail("csv", index);
      return value.replace(/^"|"$/g, "").trim();
    });
  };
  const headers = cells(rows[0], 1).map(key => key.toLowerCase().replace(/^ticker$/, "symbol"));
  const names = new Set(headers);
  if (names.size !== headers.length || KEYS.some(key => !names.has(key)) ||
      headers.some(key => ![...KEYS, "symbol", "currency"].includes(key))) fail("csv", 1);
  const label = symbolOf(filename.slice(0, -4));
  let count = 0;
  for (let i = 1; i < rows.length; i++) {
    if (!rows[i].trim()) continue;
    const fields = cells(rows[i], i + 1);
    if (fields.length !== headers.length) fail("csv", i + 1);
    const row = Object.fromEntries(headers.map((key, index) => [key, fields[index]]));
    const ticker = names.has("symbol") ? symbolOf(row.symbol) : label;
    for (const key of KEYS.slice(1)) {
      if (!/^\d+(?:\.\d+)?$/.test(row[key])) fail("bar", i + 1);
      row[key] = Number(row[key]);
    }
    add(ticker, row, i + 1);
    count++;
  }
  if (!count) fail("missing");
}

export async function parseMarketFiles(files, { ticker, sectorSymbol, ar = true, now = new Date() } = {}) {
  function fail(key, row) {
    const message = MESSAGES[key][ar ? 0 : 1] + (row ? (ar ? " السطر " : " Row ") + row : "");
    throw Object.assign(new Error(message), { code: "IMPORT_" + key.toUpperCase(), userMessage: message });
  }
  const selected = Array.from(files || []);
  if (!selected.length || selected.length > 3) fail("files");
  if (selected.some(file => !file || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.text !== "function")) fail("read");
  if (selected.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) fail("size");
  const json = selected.length === 1 && /\.json$/i.test(selected[0].name);
  if (!json && selected.some(file => !/\.csv$/i.test(file.name))) fail("files");

  const stock = symbolOf(ticker);
  let sector = symbolOf(sectorSymbol);
  if (!stock || (sectorSymbol && (!SECTOR_SYMBOLS.includes(sector) || sector === stock))) fail("ticker");
  const cutoff = lastCompletedSession(now);
  const series = new Map();
  const dates = new Set();
  function add(symbol, row, index) {
    if (!symbol || ![stock, sector, "SPY"].includes(symbol)) fail("ticker", index);
    if (!row || typeof row !== "object" || Array.isArray(row)) fail("bar", index);
    if (["symbol", "ticker"].some(key => key in row && symbolOf(row[key]) !== symbol)) fail("ticker", index);
    if ("currency" in row && row.currency !== "USD") fail("currency", index);
    const { date, open, high, low, close, volume } = row;
    if (!dates.has(date)) {
      if (!cutoff || typeof date !== "string" || !/^(?:19|20)\d{2}-\d\d-\d\d$/.test(date) ||
        date > cutoff || lastCompletedSession(date + "T23:00:00Z") !== date) fail("date", index);
      dates.add(date);
    }
    if (![open, high, low, close, volume].every(n => Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER) ||
        high < Math.max(open, close) || low > Math.min(open, close)) fail("bar", index);
    if (!series.has(symbol)) series.set(symbol, new Map());
    const map = series.get(symbol);
    if (map.has(date)) fail("duplicate", index);
    map.set(date, { date, open, high, low, close, volume });
  }

  let statedDate, nextEarningsDate, securityUnit;
  for (const file of selected) {
    let text;
    try { text = (await file.text()).replace(/^\uFEFF/, "").trim(); } catch { fail("read"); }
    if (!text || /[\x00\uFFFD]/.test(text)) fail("read");
    if (!json) {
      csvRows(text, file.name, add, fail);
      continue;
    }
    let input;
    try { input = JSON.parse(text); } catch { fail("json"); }
    if (!input || typeof input !== "object" || !Array.isArray(input.bars) ||
        ["sectorBars", "benchmarkBars"].some(k => k in input && !Array.isArray(input[k]))) fail("json");
    if (symbolOf(input.ticker) !== stock || ("symbol" in input && symbolOf(input.symbol) !== stock) ||
        ("benchmarkSymbol" in input && symbolOf(input.benchmarkSymbol) !== "SPY")) fail("ticker");
    if (input.currency !== "USD" || ("adjusted" in input && input.adjusted !== true) ||
        ("priceBasis" in input && input.priceBasis !== "SPLIT_ADJUSTED")) fail("currency");
    if (input.sectorSymbol != null || input.sectorBars?.length) {
      const proxy = symbolOf(input.sectorSymbol);
      if (!SECTOR_SYMBOLS.includes(proxy) || stock === proxy || (sector && sector !== proxy)) fail("ticker");
      sector = proxy;
    }
    statedDate = input.asOf;
    if (input.nextEarningsDate != null) {
      if (!validEarningsDate(input.nextEarningsDate)) fail("earnings");
      nextEarningsDate = input.nextEarningsDate;
    }
    if (input.securityUnit != null) {
      if (!FRANKLIN_V3_SECURITY_UNITS.includes(input.securityUnit)) fail("unit");
      securityUnit = input.securityUnit;
    }
    for (const [symbol, bars] of [[stock, input.bars], [sector, input.sectorBars], ["SPY", input.benchmarkBars]]) {
      for (const [i, bar] of (bars || []).entries()) add(symbol, bar, i + 1);
    }
  }
  const ordered = symbol => [...(series.get(symbol)?.values() || [])].sort((a, b) => a.date.localeCompare(b.date)).slice(-400);
  const bars = ordered(stock);
  if (!bars.length) fail("missing");
  const asOf = bars.at(-1).date;
  if (statedDate !== undefined && statedDate !== asOf) fail("date");
  return { ticker: stock, currency: "USD", bars, sectorBars: ordered(sector),
    ...(nextEarningsDate && { nextEarningsDate }), ...(securityUnit && { securityUnit }),
    benchmarkBars: stock === "SPY" ? [] : ordered("SPY"), sectorSymbol: sector, source: "import", asOf };
}
