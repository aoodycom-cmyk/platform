import { apiUrl, isBackendConfigured } from "../providers/backendEndpoint.js";

// A sector comparison is a proxy. An unrecognized sector has no default proxy.
const sectors = [
  ["XLC", /communication services|telecom|خدمات الاتصالات|اتصالات/],
  ["XLP", /consumer (?:defensive|staples|non cyclical)|الاستهلاك الاساسي|الاستهلاكية الاساسية|الاستهلاكية غير الدورية|الاستهلاكية الدفاعية/],
  ["XLY", /consumer (?:cyclical|discretionary)|الاستهلاك الكمالي|الاستهلاكية (?:الكمالية|الدورية|الاختيارية)/],
  ["XLV", /health ?care|biotech|الرعاية الصحية|الصحة|الصحي|الادوية/],
  ["XLRE", /real estate|العقار/],
  ["XLF", /financ|الخدمات المالية|القطاع المالي|الماليات|المصارف/],
  ["XLB", /materials|المواد الاساسية|المواد الخام/],
  ["XLU", /utilities|المرافق|الخدمات العامة/],
  ["XLE", /energy|الطاقة/],
  ["XLI", /industrial|الصناعة|الصناعات|الصناعي/],
  ["XLK", /technology|semiconductor|تكنولوجيا|تقنية|التقنية|اشباه الموصلات/]
];
export const SECTOR_SYMBOLS = Object.freeze([...sectors.map(([symbol]) => symbol), "SOXX", "SMH"]);

export function sectorETF(sector) {
  const label = String(sector || "").toLowerCase().normalize("NFKD")
    .replace(/[\u064B-\u065F\u0670]/g, "").replace(/[-_/]+/g, " ").trim();
  if (SECTOR_SYMBOLS.includes(label.toUpperCase())) return label.toUpperCase();
  return sectors.find(([, match]) => match.test(label))?.[0] || null;
}

export function canFetchTimingMarket() {
  return isBackendConfigured() && (Boolean(globalThis.FRANKLIN_BACKEND_URL) ||
    !/(^|\.)github\.io$/i.test(globalThis.location?.hostname || ""));
}

function timingError(code, ar, en) {
  const text = globalThis.document?.documentElement?.lang?.startsWith("en") ? en : ar;
  return Object.assign(new Error(text), { code, userMessage: text });
}

// No provider secrets or financial reports leave this client. The server uses
// the existing Franklin session. Static Pages supports local imports as usual.
export async function fetchTimingMarket({ ticker, sector, sectorSymbol, includeStatements = false } = {}) {
  if (!canFetchTimingMarket()) throw timingError("BACKEND_UNAVAILABLE",
    "الاتصال بمزود الأسعار غير مفعّل هنا. يمكنك استيراد بيانات الإغلاق.", "Market data is not connected. Import daily bars instead.");
  const symbol = String(ticker || "").trim().toUpperCase();
  const language = globalThis.document?.documentElement?.lang?.startsWith("en") ? "en" : "ar";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 27000);
  try {
    const response = await fetch(apiUrl("/api/timing-market"), {
      method: "POST", credentials: "include", cache: "no-store",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Accept-Language": language },
      body: JSON.stringify({ ticker: symbol, sector: String(sector || "").slice(0, 120), sectorSymbol: sectorSymbol || null,
        ...(includeStatements === true ? { includeStatements: true } : {}) })
    });
    const data = await response.json().catch(() => null);
    if (!response.ok && data?.error?.message) {
      const { code, message } = data.error;
      throw timingError(code || "HISTORY_UNAVAILABLE", message, message);
    }
    if (!response.ok || data?.ticker !== symbol || data.currency !== "USD" ||
        !Array.isArray(data.bars) || !data.bars.length || data.bars.at(-1)?.date !== data.asOf ||
        !Array.isArray(data.sectorBars) || !Array.isArray(data.benchmarkBars)) {
      throw timingError("HISTORY_UNAVAILABLE", "لا تتوفر بيانات إغلاق صالحة لهذا السهم.", "No usable daily prices for this stock.");
    }
    // An online response cannot turn itself into an offline import and skip
    // the statement check. A failed statement lookup is still useful for
    // charting: the decision layer will mark it UNAVAILABLE and withhold entry.
    if (includeStatements === true && (data.source !== "FMP" || data.priceBasis !== "SPLIT_ADJUSTED" ||
        data.benchmarkSymbol !== "SPY" || (data.sectorSymbol != null && !SECTOR_SYMBOLS.includes(data.sectorSymbol)) ||
        (sectorSymbol && String(sectorSymbol).trim().toUpperCase() !== data.sectorSymbol))) {
      throw timingError("MARKET_EVIDENCE_INVALID", "تعذّر التحقق من مصدر الأسعار أو وحدة السهم أو مؤشرات المقارنة.", "Cannot confirm the price source, share basis or comparison symbols.");
    }
    return data;
  } catch (error) {
    if (error?.userMessage) throw error;
    throw timingError("HISTORY_CONNECTION_FAILED", "تعذّر تحديث بيانات السوق. حاول لاحقا أو استورد ملف الأسعار.", "Market update failed. Retry or import daily bars.");
  } finally {
    clearTimeout(timeout);
  }
}
