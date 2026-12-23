// End-of-day rules for split-adjusted US equities. No IO, stored badges, or order execution.
// A research decision is immutable. Only a current, independently verified BUY/ADD can qualify.
export const ENTRY_POLICY = Object.freeze({
  version: "eod-v1", discount: 0.20, volumeMultiple: 1.5, window: 20, minBars: 200,
  sessions: 5, reportDays: 100, earningsBufferDays: 3, minimumRewardRisk: 2
});

const DAY = 86_400_000;
const ny = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", hourCycle: "h23"
});
const isPrice = value => Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;
const iso = millis => new Date(millis).toISOString().slice(0, 10);
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const daysBetween = (date, prior) => (Date.parse(date) - Date.parse(prior)) / DAY;
const symbol = input => String(input ?? "").trim().toUpperCase();

function dateKey(input) {
  const date = typeof input === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(input) ? input.slice(0, 10) : "";
  return Number.isFinite(Date.parse(date)) && iso(Date.parse(date)) === date ? date : null;
}

export function validEarningsDate(value) {
  return typeof value === "string" && value === dateKey(value);
}

// The same calendar rule applies at observation and at the next eligible open.
export function earningsHold(earningsDate, day) {
  return validEarningsDate(earningsDate) && daysBetween(earningsDate, day) <= ENTRY_POLICY.earningsBufferDays;
}

function newYork(now) {
  const p = Object.fromEntries(ny.formatToParts(now).map(part => [part.type, part.value]));
  return { date: [p.year, p.month, p.day].join("-"), hour: Number(p.hour) };
}

// Scheduled exchange closures. Unknown closures or early closes delay an update conservatively.
function closedDay(ms) {
  const d = new Date(ms);
  const w = d.getUTCDay(), m = d.getUTCMonth() + 1, day = d.getUTCDate(), y = d.getUTCFullYear();
  if (w === 0 || w === 6 || (y === 2025 && m === 1 && day === 9)) return true;
  if (m === 1 && (day === 1 || (w === 1 && day === 2))) return true;
  if (w === 1 && (((m === 1 || m === 2) && day >= 15 && day <= 21) ||
      (m === 5 && day >= 25) || (m === 9 && day <= 7))) return true;
  if (m === 11 && w === 4 && day >= 22 && day <= 28) return true;
  const observed = n => day === n || (w === 5 && day === n - 1) || (w === 1 && day === n + 1);
  if ((y >= 2022 && m === 6 && observed(19)) || (m === 7 && observed(4)) || (m === 12 && observed(25))) return true;
  if (m !== 3 && m !== 4) return false;
  // Gregorian computus, valid for the 1900–2099 range supported here.
  const a = y % 19, h = (19 * a + 24) % 30;
  const i = h - (h === 29 || (h === 28 && a > 10) ? 1 : 0);
  const j = (y + Math.floor(y / 4) + i + 1) % 7;
  return ms === Date.UTC(y, 2, 28 + i - j - 2); // Good Friday
}

export function marketDate(now = new Date()) {
  return newYork(now).date;
}

// A date-only report uses the stated session. An instant with an explicit
// offset can already be the next day at the investor's location.
function observationDay(value) {
  const day = dateKey(value);
  if (!day || day === value) return day;
  return Number.isFinite(Date.parse(value)) && /(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? marketDate(new Date(value)) : null;
}

export function lastCompletedSession(now = new Date()) {
  const t = new Date(now);
  if (!Number.isFinite(t.getTime())) return null;
  const local = newYork(t);
  let ms = Date.parse(local.date) - (local.hour < 16 ? DAY : 0);
  while (closedDay(ms)) ms -= DAY;
  return iso(ms);
}

// Never reorder or repair malformed series. A bad bar must not manufacture a breakout.
function history(input, cutoff, full = true) {
  if (!Array.isArray(input)) return [];
  const rows = [];
  for (const b of input.slice(-400)) {
    const key = dateKey(b?.date);
    if (!key || key !== b.date) return [];
    if (key > cutoff) continue;
    if (key <= rows.at(-1)?.date || !isPrice(b.close) || closedDay(Date.parse(key))) return [];
    if (full && (![b.open, b.low, b.high, b.volume].every(isPrice) ||
        b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close))) return [];
    rows.push(b);
  }
  return rows;
}

// Reject data gaps even when all three feeds omit the same exchange session.
function completeTail(rows, count) {
  if (rows.length < count) return false;
  let cursor = Date.parse(rows.at(-1).date);
  for (let i = 1; i < count; i++) {
    do { cursor -= DAY; } while (closedDay(cursor));
    if (cursor !== Date.parse(rows.at(-1 - i).date)) return false;
  }
  return true;
}

function smooth(values, periods, alpha = 2 / (periods + 1)) {
  if (values.length < periods) return [];
  const result = [mean(values.slice(0, periods))];
  for (let i = periods; i < values.length; i++) {
    result.push(result.at(-1) + alpha * (values[i] - result.at(-1)));
  }
  return result;
}

function momentum(prices) {
  const moves = prices.slice(1).map((v, i) => v - prices[i]);
  const gains = smooth(moves.map(v => Math.max(0, v)), 14, 1 / 14).at(-1);
  const losses = smooth(moves.map(v => Math.max(0, -v)), 14, 1 / 14).at(-1);
  const rsi = gains + losses ? 100 * gains / (gains + losses) : 50;
  const fast = smooth(prices, 12).slice(14);
  const diff = smooth(prices, 26).map((slow, i) => fast[i] - slow);
  return { rsi, macd: diff.at(-1), macdSignal: smooth(diff, 9).at(-1) };
}

// Last completed trading weeks only. A partial week cannot set the direction.
function weeklyTrend(bars) {
  const weekly = new Map();
  const endDate = bars.at(-1).date;
  for (const b of bars) {
    const time = Date.parse(b.date);
    const friday = time + (5 - new Date(time).getUTCDay()) * DAY;
    if (iso(friday) <= endDate) weekly.set(friday, b.close);
  }
  const prices = [...weekly.values()];
  if (prices.length < 11) return null;
  const average = mean(prices.slice(-10));
  const prior = mean(prices.slice(-11, -1));
  if (prices.at(-1) > average && average > prior) return "up";
  if (prices.at(-1) < average && average < prior) return "down";
  return "flat";
}

// Approximate high-volume price by 12 close-price buckets, not an intraday volume profile.
function volumeNode(bars) {
  const prices = bars.map(b => b.close);
  const low = Math.min(...prices), step = (Math.max(...prices) - low) / 12;
  if (!step) return low;
  const buckets = Array(12).fill(0);
  for (const b of bars) buckets[Math.min(11, Math.floor((b.close - low) / step))] += b.volume;
  return low + (buckets.indexOf(Math.max(...buckets)) + 0.5) * step;
}

function excessReturn(bars, reference) {
  const overlap = bars.slice(-(ENTRY_POLICY.window + 1));
  const prices = new Map(reference.map(b => [b.date, b.close]));
  if (!overlap.every(b => prices.has(b.date))) return null;
  const first = overlap[0], last = overlap.at(-1);
  return 100 * (last.close / first.close - prices.get(last.date) / prices.get(first.date));
}

function indicatorsAt(bars, sector, benchmark) {
  const prices = bars.map(b => b.close);
  const last = bars.at(-1);
  const atr = smooth(bars.slice(1).map((b, i) =>
    Math.max(b.high, prices[i]) - Math.min(b.low, prices[i])), 14, 1 / 14).at(-1);
  const prior = bars.slice(-ENTRY_POLICY.window - 1, -1);
  const alignedMarket = benchmark.filter(b => b.date <= last.date);
  const marketMa50 = alignedMarket.length >= 50 && alignedMarket.at(-1).date === last.date
    ? mean(alignedMarket.slice(-50).map(b => b.close)) : null;
  return {
    ma20: mean(prices.slice(-20)), ma50: mean(prices.slice(-50)),
    ma200: mean(prices.slice(-200)), previousMa50: mean(prices.slice(-55, -5)),
    ...momentum(prices), atr, weeklyTrend: weeklyTrend(bars),
    resistance: Math.max(...prior.map(b => b.high)), support: Math.min(...prior.map(b => b.low)),
    relativeVolume: last.volume / mean(prior.map(b => b.volume)),
    volumeNode: volumeNode(bars.slice(-60)), vsSector: excessReturn(bars, sector),
    vsMarket: excessReturn(bars, alignedMarket),
    marketUp: marketMa50 === null ? null : alignedMarket.at(-1).close > marketMa50
  };
}

function testsFor(price, valueCap, data) {
  return {
    value: price <= valueCap,
    trend: price > data.ma50 && data.ma50 > data.previousMa50 && data.ma50 > data.ma200 && data.weeklyTrend === "up",
    volume: data.relativeVolume >= ENTRY_POLICY.volumeMultiple,
    breakout: price > data.resistance,
    sector: data.vsSector === null ? null : data.vsSector > 0,
    market: data.vsMarket === null || data.marketUp === null ? null : data.vsMarket > 0 && data.marketUp
  };
}

function levels(data, base, valueCap) {
  const entryLow = data.resistance;
  const invalidation = Math.max(0, entryLow - data.atr);
  const ratio = ENTRY_POLICY.minimumRewardRisk;
  const entryHigh = Math.min(valueCap, entryLow + data.atr, (base + ratio * invalidation) / (1 + ratio));
  return { entryLow, entryHigh, invalidation };
}

function quoteFor(report, market, last, utcToday) {
  const original = report.metadata?.franklinV3Report?.marketPrice || report.marketPrice;
  const result = {
    price: original?.value ?? report.fairValueSummary?.currentPrice,
    asOf: observationDay(original?.asOf) || observationDay(report.analysisDate), priceSource: "report"
  };
  if (!isPrice(result.price)) result.price = null;
  if (!utcToday) return result;
  if (last && (!result.asOf || last.date >= result.asOf)) Object.assign(result, { price: last.close, asOf: last.date, priceSource: "market" });
  for (const [priceSource, q] of [["manual", report.metadata?.ownerMarketPriceOverride], ["quote", market?.quote]]) {
    const asOf = observationDay(q?.asOf), price = q?.value ?? q?.price;
    if (priceSource === "manual" && q?.sourceType !== "User Provided") continue;
    if (!asOf || asOf > utcToday || !isPrice(price) || (result.asOf && asOf < result.asOf)) continue;
    Object.assign(result, { price, asOf, priceSource });
  }
  return result;
}

function hasCut(report, today) {
  const rows = report.estimateRevisions?.rows;
  return report.guidance?.some?.(row => row?.direction === "lowered") ||
    (Array.isArray(rows) && rows.some(r => {
      const date = dateKey(r?.updatedSnapshotDate);
      return ["consensus", "guidance"].includes(r?.kind) && ["eps", "revenue"].includes(r.metric) &&
        (r.conflict === true || (r.comparable === true && r.trend === "down")) &&
        date && date <= today && daysBetween(today, date) <= 30;
    }));
}

// A split-adjusted history can be correct yet denominated in a different
// number of shares than the research. Match the original observation on its
// own date. Never infer a conversion factor from the latest price movement.
function matchesPriceBasis(original, bars) {
  const day = observationDay(original.asOf);
  const anchor = bars.find(bar => bar.date === day);
  if (!anchor || !isPrice(original.value)) return false;
  const tolerance = Math.min(0.005, original.value * 0.001) + 1e-9;
  if (original.priceType === "LAST_CLOSE") return Math.abs(anchor.close - original.value) <= tolerance;
  return ["LIVE", "DELAYED"].includes(original.priceType) &&
    original.value >= anchor.low - tolerance && original.value <= anchor.high + tolerance;
}

export function analyzeEntry({ report = {}, readiness, market, now = new Date() } = {}) {
  report = report || {};
  const time = new Date(now);
  const end = lastCompletedSession(time);
  const today = end ? newYork(time).date : null;
  const action = symbol(report.decision?.action);
  const base = isPrice(report.fairValueSummary?.fairValueBase) ? report.fairValueSummary.fairValueBase : null;
  const valueCap = base ? base * (1 - ENTRY_POLICY.discount) : null;
  const ticker = symbol(report.company?.ticker);
  const native = report.metadata?.franklinV3Report;
  const original = native?.marketPrice || report.marketPrice;
  const unit = native?.company?.securityUnit || native?.valuation?.current?.securityUnit;
  const earningsDates = [report.presentation?.nextEarningsDate, market?.nextEarningsDate].filter(d => d != null && d !== "");
  const earnings = earningsDates.filter(validEarningsDate).sort()[0] ?? null;
  const mismatch = market && (!ticker || ticker !== symbol(market.ticker) ||
    symbol(market.currency) !== "USD" || symbol(report.company?.currency || "USD") !== "USD" ||
    (unit && (market.securityUnit || "share") !== unit) ||
    (market.benchmarkSymbol && symbol(market.benchmarkSymbol) !== "SPY") ||
    (market.sectorSymbol && [ticker, "SPY"].includes(symbol(market.sectorSymbol))) ||
    (market.priceBasis && market.priceBasis !== "SPLIT_ADJUSTED") || market.adjusted === false);
  const bars = mismatch || !end ? [] : history(market?.bars, end);
  const last = bars.at(-1);
  const basisConflict = original && last && !matchesPriceBasis(original, bars);
  const sameUnits = !mismatch && !basisConflict;
  const quote = sameUnits ? quoteFor(report, market, last, end ? iso(time) : null)
    : quoteFor(report, null, null, null);
  const { price } = quote;
  const result = {
    ...quote, action, base, valueCap: sameUnits ? valueCap : null, technicalAsOf: last?.date ?? null,
    nextEarningsDate: earnings,
    marginPct: sameUnits && price && base ? (base - price) / base * 100 : null,
    upsidePct: sameUnits && price && base ? (base / price - 1) * 100 : null,
    entryLow: null, entryHigh: null, invalidation: null, triggerDate: null, sessionsLeft: null,
    indicators: {}, checks: { value: sameUnits && price && base ? price <= valueCap : null, trend: null,
      volume: null, sector: null, market: null, breakout: null }
  };
  const finish = (status, reason, reasonEn) => ({ ...result, status, reason, reasonEn });
  // Show measured technicals separately even when the research cannot authorize entry.
  const sector = history(market?.sectorBars, end, false);
  const benchmark = history(market?.benchmarkBars, end, false);
  const data = bars.length >= ENTRY_POLICY.minBars ? indicatorsAt(bars, sector, benchmark) : {};
  result.indicators = data;
  const analysisDate = observationDay(report.analysisDate);
  const reviewed = observationDay(readiness?.asOfDate || report.analysisDate);
  const decisionDate = reviewed > analysisDate ? reviewed : analysisDate;
  if (!ticker || readiness?.status !== "verified" || !base || report.metadata?.importMethod === "quarterly_earnings_lite") {
    return finish(readiness?.status === "blocked" ? "blocked" : "review",
      "يلزم تحليل مالي كامل ومتحقق منه قبل تقييم الدخول.", "Verify a complete financial report before considering entry.");
  }
  if (mismatch) {
    return finish("blocked", "تحقق من رمز السهم والعملة ووحدة التداول وتعديل الأسعار للتجزئات.", "Check ticker, currency, security unit and split adjustments.");
  }
  if (!today || !analysisDate || !reviewed) {
    return finish("review", "تعذّر تحديد تاريخ التقييم. تحقّق من التاريخ.", "The valuation date is invalid. Check the report date.");
  }
  if (decisionDate > today) {
    return finish("review", "لم يبدأ يوم التقييم بعد في نيويورك. راجع التاريخ أو انتظر بدء اليوم هناك.", "The valuation is dated ahead of New York. Check the date or wait until that day begins there.");
  }
  if ([report.analysisDate, readiness.asOfDate, original?.asOf].some(v =>
      typeof v === "string" && v.includes("T") && Date.parse(v) > time.getTime())) {
    return finish("review", "وقت التقييم أو السعر لم يحن بعد. تحقّق من توقيت المصدر.", "The report or quote timestamp is in the future. Verify the source time.");
  }
  if ([analysisDate, reviewed].some(d => daysBetween(today, d) > ENTRY_POLICY.reportDays)) {
    return finish("review", "تجاوز عمر التقييم 100 يوم. حدّث التحليل.", "The valuation is older than 100 days. Refresh the report.");
  }
  if (basisConflict) {
    return finish("review", "تعذرت مطابقة سعر التقرير مع الجلسة نفسها. تحقّق من التجزئات ووحدة السهم قبل المقارنة.", "Cannot reconcile the report price to the same session. Check splits and the security unit before comparing.");
  }
  const thesis = native?.thesis?.status || report.metadata?.franklinV3?.thesisStatus;
  if (thesis === "BROKEN") {
    return finish("invalidated", "التقرير يلغي مبررات الدخول. راجع الفرضية الاستثمارية.", "The research no longer supports entry. Revisit the thesis.");
  }
  if (earningsDates.some(d => d !== earnings)) {
    return finish("review", "موعد النتائج غير صالح أو يختلف بين المصدرين. تحقّق منه قبل التداول.", "Invalid or conflicting earnings dates. Verify the announcement date before trading.");
  }
  if (earningsHold(earnings, today)) {
    return finish("review", "موعد النتائج قريب أو مضى. راجع الإعلان وحدّث التقييم والموعد.", "Earnings are near or overdue. Review results and refresh the report and date.");
  }
  if (["REDUCE", "SELL"].includes(action)) {
    // With no structured exit condition it is unsafe to refresh an old sell
    // decision by merely displaying a new price. Preserve the dated opinion.
    if (original && (observationDay(original.asOf) !== end || quote.asOf !== end || price !== original.value ||
        original.priceType !== "LAST_CLOSE")) {
      return finish("review", "البيع أو التخفيف رأي سابق. أعد فحص مبرراته على أساس آخر إغلاق.", "The exit opinion belongs to a prior observation. Reassess the rationale at the latest close.");
    }
    return finish("invalidated", "التقرير لا يدعم الدخول عند هذا السعر.", "The research does not support entry at this price.");
  }
  if (thesis === "WEAKENED" || report.requirementsAssessment?.overallStatus === "FAILED" || hasCut(report, today)) {
    return finish("review", "راجع تراجع الفرضية أو التوقعات قبل الدخول.", "Review weaker business evidence or lower estimates before entry.");
  }
  if (bars.length < ENTRY_POLICY.minBars) {
    return finish("missing", "يلزم سجل من 200 جلسة مكتملة للأسعار والأحجام.", "At least 200 complete daily price and volume bars are required.");
  }
  const checks = testsFor(last.close, valueCap, data);
  result.checks = { ...checks, value: price <= valueCap };
  if (last.date !== end) {
    return finish("stale", "ينقص سجل الأسعار آخر إغلاق أمريكي مكتمل.", "Refresh the data to include the latest completed US session.");
  }
  if (!market?.source || !market.sectorSymbol || market.asOf !== last.date ||
      checks.market === null || checks.sector === null || !data.weeklyTrend ||
      !completeTail(bars, ENTRY_POLICY.minBars) || !completeTail(benchmark, 50) ||
      !completeTail(sector, ENTRY_POLICY.window + 1)) {
    return finish("missing", "يلزم مصدر مؤرخ وأسعار متزامنة للسهم والقطاع والسوق.", "Use sourced, date-aligned stock, sector and benchmark data.");
  }
  if (!["BUY", "ADD"].includes(action)) {
    return finish("watch", "قرار التحليل لا يدعم فتح مركز أو تعزيزه. راجع شروط الترقية.", "The research does not support buying or adding. Review upgrade conditions.");
  }
  if (!isPrice(data.atr) || !isPrice(data.relativeVolume)) {
    return finish("missing", "بيانات التذبذب أو الحجم غير كافية.", "Volatility or volume data are insufficient.");
  }

  // Reconstruct the signal only from information known at its close. Later bars must
  // not move the original range or turn a pre-report breakout into a recommendation.
  // Keep the initial breakout fixed through the active window: consecutive highs
  // must never move the price ceiling up each day or postpone expiry.
  const length = Math.min(bars.length - ENTRY_POLICY.minBars, ENTRY_POLICY.reportDays);
  let setup = null;
  for (let age = length; age >= 0; age--) {
    const signal = bars[bars.length - 1 - age];
    if (signal.date < decisionDate) continue;
    if (setup && setup.age - age < ENTRY_POLICY.sessions && !setup.failed) {
      if (signal.close < setup.zone.invalidation) setup.failed = true;
      continue;
    }
    const prior = bars.slice(bars.length - 1 - age - ENTRY_POLICY.window, bars.length - 1 - age);
    if (signal.close <= Math.max(...prior.map(b => b.high)) ||
        signal.volume < ENTRY_POLICY.volumeMultiple * mean(prior.map(b => b.volume))) continue;
    const then = age ? indicatorsAt(bars.slice(0, bars.length - age), sector, benchmark) : data;
    const rules = testsFor(signal.close, valueCap, then);
    if (!Object.values(rules).every(flag => flag === true)) continue;
    const zone = levels(then, base, valueCap);
    if (!(zone.entryHigh > zone.entryLow && zone.invalidation > 0)) continue;
    setup = { signal, age, zone, failed: false };
  }
  if (setup && setup.age <= ENTRY_POLICY.window) {
    const { signal, age, zone } = setup;
    Object.assign(result, zone, { triggerDate: signal.date, sessionsLeft: Math.max(0, ENTRY_POLICY.sessions - age) });
    if (setup.failed || (age === ENTRY_POLICY.sessions && last.close < zone.invalidation)) {
      return finish("invalidated", "أغلق دون مستوى إلغاء الخطة. انتظر إشارة جديدة.", "A close broke the invalidation level. Wait for a new setup.");
    }
    if (age >= ENTRY_POLICY.sessions) {
      return finish("expired", "انتهت مهلة الدخول بعد خمس جلسات. ننتظر اختراقا جديدا.", "The five-session window has expired. A fresh setup is required.");
    }
    if (price > zone.entryHigh || last.close > zone.entryHigh) {
      return finish("extended", "تجاوز السعر أو آخر إغلاق سقف الدخول. انتظر عودتهما للنطاق.", "Price or last close exceeded the entry ceiling. Wait for both to return to range.");
    }
    if (price <= zone.entryLow || last.close <= zone.entryLow || !checks.trend || !checks.sector || !checks.market || !checks.value) {
      return finish("watch", "يحتاج الاختراق إلى استعادة المستوى وتأكيد الاتجاه والتفوق النسبي.", "Wait for support to hold and relative strength and trend to recover.");
    }
    return finish("ready", age ? "صمد الاختراق والسعر داخل النطاق. تأكد من سعر التنفيذ." : "تأكد الاختراق بالحجم والتفوق النسبي. تحقّق من سعر التنفيذ داخل النطاق.",
      age ? "The breakout held. Check the execution price stays in range." : "Volume and relative strength confirm the breakout. Check the price at execution.");
  }
  if (!result.checks.value || !checks.value) {
    return finish("extended", "هامش الأمان دون 20% عند السعر أو الإغلاق الأخير.", "The quote or last close leaves less than a 20% margin of safety.");
  }
  if (!checks.trend || !checks.sector || !checks.market) {
    return finish("watch", "ننتظر تحسن الاتجاه والتفوق على القطاع والسوق.", "Wait for an uptrend and outperformance versus sector and market.");
  }
  const zone = levels(data, base, valueCap);
  if (!(zone.entryHigh > zone.entryLow && zone.invalidation > 0)) {
    return finish("watch", "لا يوجد نطاق يجمع الاختراق وهامش الأمان وحد المخاطرة.", "No range satisfies the breakout, safety margin and risk constraints.");
  }
  Object.assign(result, zone);
  return finish("prepare", "انتظر إغلاقا فوق المقاومة بحجم 1.5 ضعف متوسط الجلسات العشرين السابقة.", "Wait for a close above resistance on at least 1.5× prior 20-session average volume.");
}
