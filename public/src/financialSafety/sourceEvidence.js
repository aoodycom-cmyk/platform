import { lastCompletedSession, marketDate } from "../timing/engine.js";

// Extract a symbol only where the URL format names an instrument explicitly.
// Slugs, news headlines and words in query strings do not prove identity.
function priceSymbol(url) {
  try {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase().replace(/^www\./, "");
    const paths = {
      "stockanalysis.com": /^\/(?:stocks|etf)\/([^/]+)/i,
      "finance.yahoo.com": /^\/quote\/([^/]+)/i,
      "nasdaq.com": /^\/market-activity\/(?:stocks|etf)\/([^/]+)/i,
      "marketwatch.com": /^\/investing\/(?:stock|fund)\/([^/]+)/i,
      "tradingview.com": /^\/symbols\/(?:NASDAQ|NYSE|AMEX)-([^/]+)/i,
      "cnbc.com": /^\/quotes\/([^/]+)/i
    };
    if (!Object.hasOwn(paths, host)) return null;
    const value = decodeURIComponent(pathname.match(paths[host])?.[1] || "");
    return /^[a-z0-9.-]{1,20}$/i.test(value) ? value : null;
  } catch { return null; }
}
const tickerKey = v => String(v || "").toUpperCase().replaceAll("-", ".");
const dayOnly = v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const calendarDay = v => dayOnly(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const dayAtClose = day => new Date(day + "T23:59:59Z");
const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York",
  hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
function scale(unit, currency) {
  const u = String(unit || "").toUpperCase().replace(/[\s_,.-]/g, "");
  if (!currency || !u.startsWith(currency)) return null;
  const suffix = u.slice(currency.length);
  if (!suffix) return 1;
  if (/^(K|THOUSANDS?)$/.test(suffix)) return 1e3;
  if (/^(M|MM|MILLIONS?)$/.test(suffix)) return 1e6;
  if (/^(B|BN|BILLIONS?)$/.test(suffix)) return 1e9;
  return null;
}

// Keep import possible for review, but do not promote contradictions to VERIFIED.
// These checks never fetch user-supplied URLs or interpret linkage as confirmation.
export function validateSourceEvidence(input, add) {
  const {reportIdentity: identity, marketPrice: price} = input;
  if (!identity || !price) return;
  const sources = Array.isArray(input.sources) ? input.sources : [];
  const quote = sources.find(item => item?.id === price.sourceId);
  const symbol = priceSymbol(quote?.url);
  const review = (code, field, message) => add("NEEDS_REVIEW", code, field, message);
  if (symbol && tickerKey(symbol) !== tickerKey(identity.ticker)) {
    review("PRICE_SYMBOL_MISMATCH", "marketPrice.sourceId", "The market source names a different ticker. Check the listing and share class.");
  }
  if (price.currency === "USD" && typeof price.asOf === "string" && Number.isFinite(Date.parse(price.asOf))) {
    const intraday = price.priceType === "LIVE" || price.priceType === "DELAYED";
    const date = dayOnly(price.asOf) ? price.asOf : marketDate(new Date(price.asOf));
    if (lastCompletedSession(dayAtClose(date)) !== date) {
      review("NON_TRADING_DATE", "marketPrice.asOf", "The quoted date is not a scheduled US trading session.");
    }
    if (intraday && dayOnly(price.asOf)) {
      review("QUOTE_TIME_REQUIRED", "marketPrice.asOf", "Live or delayed quotes require a timestamp with a UTC offset. Otherwise use a documented last close.");
    } else if (intraday) {
      const [hour, minute] = eastern.format(new Date(price.asOf)).split(":").map(Number);
      if (hour * 60 + minute < 570 || hour * 60 + minute >= 960) {
        review("OUTSIDE_REGULAR_SESSION", "marketPrice.asOf", "Confirm the price during regular trading or use the last close.");
      }
    }
    // A date-only analysis may be written before the closing bell. Evaluate
    // relative to the report, not today's date, so archived reports still replay.
    const when = identity.analysisDate;
    const earliest = lastCompletedSession(dayOnly(when) ? new Date(when + "T12:00:00Z") : new Date(when));
    if (earliest && date < earliest) {
      review("PRICE_STALE_AT_ANALYSIS", "marketPrice.asOf", "The price predates the last completed session available when this report was written.");
    }
    if (!dayOnly(when) && price.priceType === "LAST_CLOSE" && earliest && date > earliest) {
      review("CLOSE_NOT_AVAILABLE", "marketPrice.asOf", "This session had not closed at the recorded analysis time.");
    }
  }
  const revenue = input.latestQuarter?.coreMetrics?.revenue;
  const requirements = input.nextRequirements?.requirements;
  if (!Number.isFinite(revenue?.actualValue) || !Array.isArray(requirements)) return;
  const currency = input.company?.reportingCurrency;
  const amount = scale(revenue.unit, currency);
  if (!amount) return;
  for (const item of requirements) {
    if (!/^(?:total[ _-]?)?(?:revenue|sales)$/i.test(item?.metric) || !Number.isFinite(item?.baselineValue)) continue;
    const unit = scale(item.unit, currency);
    if (!unit) continue;
    const actual = revenue.actualValue * amount;
    const baseline = item.baselineValue * unit;
    if (Math.abs(baseline - actual) > Math.max(1, Math.abs(actual) * 0.001)) {
      review("QUARTER_REVENUE_CONFLICT", "latestQuarter.coreMetrics.revenue.actualValue",
        "Quarterly revenue disagrees with the revenue baseline. Reconcile the period, currency and units before acting.");
      break;
    }
  }
}

// Compare a separate quarterly statement, never evidence embedded in the analysis.
// A later filing or restatement calls for review, not a retrospective replacement.
export function compareQuarterlyRevenue(native, market) {
  if (!native || market?.source !== "FMP") return "NOT_PERFORMED";
  const id = native.reportIdentity;
  const revenue = native.latestQuarter?.coreMetrics?.revenue;
  const currency = native.company?.reportingCurrency;
  const factor = scale(revenue?.unit, currency);
  if (!id || !factor || !Number.isFinite(revenue?.actualValue) || !Array.isArray(market.statements)) return "UNAVAILABLE";
  if (market.ticker !== id.ticker || market.currency !== native.company?.tradingCurrency) return "CONFLICT";
  const cutoff = String(id.analysisDate).slice(0, 10);
  if (!calendarDay(cutoff) || !calendarDay(id.periodEndDate)) return "UNAVAILABLE";
  const sameEnd = market.statements.filter(s => s?.date === id.periodEndDate);
  if (sameEnd.length !== 1) return sameEnd.length ? "CONFLICT" : "UNAVAILABLE";
  const filing = sameEnd[0];
  if (filing.symbol !== id.ticker || filing.period !== id.fiscalQuarter ||
      String(filing.fiscalYear) !== String(id.fiscalYear) || filing.reportedCurrency !== currency) return "CONFLICT";
  // Check again after local cache hydration, even when a previous server
  // version already normalized the statement. Never certify an impossible date.
  if (market.statements.some(row => !calendarDay(row?.date) || !calendarDay(row?.filingDate) ||
      row.filingDate < row.date || !Number.isFinite(row.revenue))) return "UNAVAILABLE";
  if (market.statements.some(row => row.symbol !== id.ticker)) return "CONFLICT";
  if (filing.filingDate > cutoff || market.statements.some(row =>
      row?.symbol === id.ticker && row.date > id.periodEndDate && dayOnly(row.filingDate))) return "LATER_FILING";
  const actual = revenue.actualValue * factor;
  const tolerance = Math.max(1, Math.abs(filing.revenue) * 0.0001);
  return Math.abs(actual - filing.revenue) <= tolerance ? "MATCH" : "CONFLICT";
}
