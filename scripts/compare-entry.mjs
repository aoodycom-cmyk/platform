/**
 * Offline paired event study. Run node scripts/compare-entry.mjs panel.json --cost-bps 10
 * The fee is one way, including assumed slippage. No downloads, storage, or trading.
 * Input is {events:[{report, availableAfterClose, market, catalysts, nextEarningsDate?}]}.
 * - report: unmodified INITIAL franklin-fair-value/v3 BUY or ADD. availableAfterClose:
 *   first NY trading date on which this archived report was known by end of day.
 *   If news arrived later, advance that date. nextEarningsDate must be known then.
 * - market: {ticker,currency:"USD",adjusted:true,source,sectorSymbol,benchmarkSymbol:"SPY",
 *   bars,sectorBars,benchmarkBars}. Each series has dated, ascending split-adjusted OHLCV
 *   (date,open,high,low,close,volume). Supply 200 sessions through the anchor plus the
 *   next 126 sessions. Keep share units comparable with the original LAST_CLOSE.
 * - catalysts: [] explicitly means none. Each {knownAfterClose,expires,sourceId} is an
 *   archived positive catalyst with a verifiable source, known date and predeclared
 *   expiry. All dates are YYYY-MM-DD. Never label a catalyst by its subsequent result.
 * Include the complete historical selection universe, failed listings and misses.
 * Input provenance and archive completeness cannot be established by this calculation.
 * Unmatched data is reported, never imputed. Results are price returns without dividends,
 * tax or cash interest. This compares entry timing only, holding every fill to the same
 * fixed close. It does not reproduce later management or model a capital-constrained
 * portfolio. Overlapping events are not independent. No parameter fitting occurs here.
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseExternalAnalysisInput } from "../src/externalAnalysis/parser.js";
import { classifyDecisionReadiness } from "../src/financialSafety/decisionReadinessUi.js";
import { analyzeEntry, lastCompletedSession, ENTRY_POLICY } from "../src/timing/engine.js";

const HORIZON = 126;
const ARMS = ["discount", "technical", "technicalWithCatalyst"];
const closeTime = day => day + "T22:00:00Z";
const dayOf = value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const positive = n => Number.isFinite(n) && n > 0;
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
function requireData(ok, code) {
  if (!ok) throw new Error(code);
}

function indexed(input) {
  requireData(Array.isArray(input), "MISSING_SERIES");
  const map = new Map();
  let last = "";
  for (const bar of input) {
    requireData(dayOf(bar?.date) && bar.date > last, "UNORDERED_SERIES");
    map.set(bar.date, bar);
    last = bar.date;
  }
  return map;
}

function alignedSeries(market, anchor, cutoff) {
  const start = ENTRY_POLICY.minBars - 1;
  const spy = indexed(market.benchmarkBars);
  const dates = [...spy.keys()];
  const index = dates.indexOf(anchor);
  requireData(index >= start, "MISSING_HISTORY");
  const window = dates.slice(index - start, index + HORIZON + 1);
  requireData(window.length === start + HORIZON + 1 && window.at(-1) <= cutoff, "INCOMPLETE_HORIZON");
  for (const [i, day] of window.entries()) {
    requireData(lastCompletedSession(closeTime(day)) === day &&
      (!i || lastCompletedSession(day + "T12:00:00Z") === window[i-1]), "MISSING_SESSION");
  }
  function align(map) {
    return window.map(day => {
      const b = map.get(day);
      requireData(b && [b.open, b.close, b.low, b.high, b.volume].every(positive) &&
        b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close), "MISSING_OR_INVALID_BAR");
      return b;
    });
  }
  return { start, stock: align(indexed(market.bars)), sector: align(indexed(market.sectorBars)), spy: align(spy) };
}

function performance(series, start, fillIndex, fee) {
  if (fillIndex === undefined) return { filled: false, delaySessions: null, returnPct: 0, drawdownPct: 0, costPct: 0 };
  const entry = series[fillIndex], end = start + HORIZON;
  let peak = 1, maxDrawdown = 0, wealth = 1;
  for (let i = fillIndex; i <= end; i++) {
    wealth = series[i].close / entry.open * (i === end ? 1 - fee : 1) / (1 + fee);
    peak = Math.max(peak, wealth);
    maxDrawdown = Math.max(maxDrawdown, 1 - wealth / peak);
  }
  return {
    filled: true, fillDate: entry.date, fillPrice: entry.open,
    delaySessions: fillIndex - start - 1, returnPct: 100 * (wealth - 1),
    drawdownPct: 100 * maxDrawdown, costPct: 100 * (series[end].close / entry.open - wealth)
  };
}

async function replay(event, cutoff, fee, seen) {
  const {report: native, availableAfterClose: anchor, market, catalysts, nextEarningsDate} = event || {};
  requireData(dayOf(anchor) && anchor <= cutoff && lastCompletedSession(closeTime(anchor)) === anchor, "INVALID_ANCHOR");
  requireData(native?.schemaVersion === "franklin-fair-value/v3" && native.analysisType === "INITIAL", "ORIGINAL_REPORT_REQUIRED");
  const date = native.reportIdentity?.analysisDate;
  const ref = native.marketPrice;
  requireData(dayOf(date) && date <= anchor && dayOf(ref?.asOf) && ref.asOf <= date &&
    native.sources?.every(s => dayOf(s.date) && s.date <= date) &&
    (native.forecast?.estimateRevisions || []).every(r => [r.previousSnapshotDate, r.updatedSnapshotDate]
      .every(d => d == null || dayOf(d) && d <= date)), "BAD_EVIDENCE_DATE");
  requireData(!nextEarningsDate || dayOf(nextEarningsDate), "BAD_EARNINGS_DATE");
  requireData(Array.isArray(catalysts) && catalysts.every(c => dayOf(c?.knownAfterClose) &&
    dayOf(c.expires) && c.expires >= c.knownAfterClose && typeof c.sourceId === "string" && c.sourceId.trim()), "BAD_CATALYST_ARCHIVE");
  const { report } = await parseExternalAnalysisInput(JSON.stringify(native), { strictJson: true, now: new Date(closeTime(anchor)) });
  const readiness = classifyDecisionReadiness(report);
  requireData(readiness.status === "verified" && ["BUY","ADD"].includes(report.decision?.action), "UNVERIFIED_OR_INELIGIBLE");
  const ticker = report.company.ticker;
  requireData(market?.ticker === ticker && market.currency === "USD" && report.company.currency === "USD" &&
    market.benchmarkSymbol === "SPY" && market.sectorSymbol && ![ticker,"SPY"].includes(market.sectorSymbol) &&
    market.source && (market.adjusted === true || market.priceBasis === "SPLIT_ADJUSTED") &&
    market.adjusted !== false, "WRONG_MARKET_OR_BASIS");
  const key = ticker + ":" + date;
  requireData(!seen.has(key), "DUPLICATE_REPORT");
  const { start, stock, sector, spy } = alignedSeries(market, anchor, cutoff);
  const original = stock.find(b => b.date === ref.asOf);
  requireData(ref.priceType === "LAST_CLOSE" && original && Math.abs(original.close - ref.value) <= 0.011, "PRICE_BASIS_MISMATCH");
  seen.add(key);

  const fills = {};
  for (let i = start; i < start + HORIZON; i++) {
    const day = stock[i].date;
    if (Date.parse(day) - Date.parse(date) > ENTRY_POLICY.reportDays * 86400000) break;
    // Construct an explicit prefix. Never pass the final quote, future news,
    // or a panel-supplied signal or readiness badge to the decision engine.
    const signal = analyzeEntry({ report, readiness: { ...readiness, asOfDate: anchor }, now: closeTime(day),
      market: { ticker, currency: "USD", source: market.source, sectorSymbol: market.sectorSymbol,
        asOf: day, nextEarningsDate, bars: stock.slice(0,i+1), sectorBars: sector.slice(0,i+1),
        benchmarkBars: spy.slice(0,i+1) } });
    requireData(!["missing","stale","blocked"].includes(signal.status), "INCOMPLETE_SIGNAL");
    if (signal.status === "review" || (signal.status === "invalidated" && !signal.triggerDate) || !signal.checks.value) continue;
    // Delay all fills to the next opening auction. A gap outside a pre-announced
    // limit is a missed entry, never a fill at the stale closing price.
    const next = stock[i+1];
    if (Date.parse(next.date) - Date.parse(date) > ENTRY_POLICY.reportDays * 86400000 ||
        nextEarningsDate && Date.parse(nextEarningsDate) - Date.parse(next.date) <= ENTRY_POLICY.earningsBufferDays * 86400000) break;
    if (next.open <= signal.valueCap) fills.discount ??= i+1;
    if (signal.status !== "ready" || next.open <= signal.entryLow || next.open > signal.entryHigh) continue;
    fills.technical ??= i+1;
    if (catalysts.some(c => c.knownAfterClose <= day && next.date <= c.expires)) {
      fills.technicalWithCatalyst = i+1;
      break;
    }
  }
  const benchmark = performance(spy, start, start+1, fee);
  const results = Object.fromEntries(ARMS.map(arm => {
    const p = performance(stock, start, fills[arm], fee);
    return [arm, {...p, excessPct:p.returnPct - benchmark.returnPct}];
  }));
  return { ticker, anchor, end: stock.at(-1).date, benchmark, results };
}

export async function compareEntry(panel, {costBps = 10, now = new Date()} = {}) {
  if (!Array.isArray(panel?.events) || !Number.isFinite(costBps) || costBps < 0 || costBps >= 10000) {
    throw new TypeError("Expected events[] and a one-way cost in basis points between 0 and 9999.");
  }
  const cutoff = lastCompletedSession(now);
  const included = [], excluded = [], seen = new Set();
  for (const [index,event] of panel.events.entries()) {
    try {
      included.push(await replay(event, cutoff, costBps / 10000, seen));
    } catch (error) {
      excluded.push({index, reason: /^[A-Z_]+$/.test(error.message) ? error.message : "INVALID_REPORT"});
    }
  }
  const summary = Object.fromEntries(ARMS.map(arm => {
    const rows = included.map(e => e.results[arm]);
    const fills = rows.filter(r => r.filled);
    return [arm, {
      fills:fills.length, noFills:rows.length - fills.length,
      meanDelaySessions:mean(fills.map(r => r.delaySessions)),
      meanNetReturnPct:mean(rows.map(r => r.returnPct)), meanExcessVsSPYPct:mean(rows.map(r => r.excessPct)),
      worstEventDrawdownPct:rows.length ? rows.reduce((m,r) => Math.max(m,r.drawdownPct), 0) : null,
      meanCostPct:mean(rows.map(r => r.costPct))
    }];
  }));
  return {policy:ENTRY_POLICY.version, horizonSessions:HORIZON, oneWayCostBps:costBps, cutoff,
    total: panel.events.length, matched: included.length, missingOrExcluded: excluded.length,
    note:"Price-only matched events. Cash earns zero. Overlapping cohorts are not portfolio returns. Review every exclusion.",
    summary, excluded, included};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, option, bps, ...extra] = process.argv.slice(2);
  if (!file || option && (option !== "--cost-bps" || !bps) || extra.length) {
    throw new Error("Usage: node scripts/compare-entry.mjs panel.json [--cost-bps 10]");
  }
  const result = await compareEntry(JSON.parse(await readFile(file, "utf8")), {costBps:bps === undefined ? 10 : Number(bps)});
  console.log(JSON.stringify(result, null, 2));
}
