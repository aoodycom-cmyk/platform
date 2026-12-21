// An owner quote is a dated observation. It never certifies or changes a V3 projection.
export function hasV3Price(report) {
  return report?.metadata?.franklinV3Report?.schemaVersion === "franklin-fair-value/v3";
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function day(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d(?:$|T)/.test(value)) return null;
  const date = value.slice(0, 10);
  const d = new Date(date + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === date ? date : null;
}

export function analysisPrice(report = {}) {
  const price = report.metadata?.franklinV3Report?.marketPrice?.value;
  if (positive(price)) return price;
  const fallback = report.fairValueSummary?.currentPrice;
  return positive(fallback) ? fallback : null;
}

function analysisDay(report) {
  return day(report.metadata?.franklinV3Report?.marketPrice?.asOf)
    || day(report.marketPrice?.asOf) || day(report.analysisDate);
}

export function normalizedOwnerQuote(report, now = new Date()) {
  const quote = report.metadata?.ownerMarketPriceOverride;
  if (!positive(quote?.value) || quote.sourceType !== "User Provided") return null;
  const date = day(quote.asOf);
  if (!date || date !== quote.asOf || date > now.toISOString().slice(0, 10)) return null;
  const original = analysisDay(report);
  if (original && date < original) return null;
  return { value: quote.value, asOf: date, sourceType: "User Provided",
    reason: typeof quote.reason === "string" ? quote.reason.slice(0, 160) : "Owner-entered market price" };
}

export function effectivePrice(report = {}) {
  return normalizedOwnerQuote(report)?.value ?? analysisPrice(report);
}

export function priceSnapshot(report = {}) {
  const quote = normalizedOwnerQuote(report);
  const value = quote?.value ?? analysisPrice(report);
  const {fairValueBase: base, upsideDownsidePercent, marginOfSafetyPercent} = report.fairValueSummary || {};
  const updated = quote && positive(base);
  return {
    value,
    asOf: quote?.asOf ?? analysisDay(report),
    source: quote ? "manual" : "report",
    upsidePct: updated ? (base / value - 1) * 100 : upsideDownsidePercent ?? null,
    marginPct: updated ? ((base - value) / base) * 100 : marginOfSafetyPercent ?? null
  };
}

// Recognize only the exact three-field write of the former presentation editor.
// Restore those fields from the source model, then subject the entire report to
// the unchanged projection audit. Never rewrite decisions, valuation or scores.
export function restoreAnalysisSnapshot(input, summary, quote) {
  if (!quote || !hasV3Price(input) || input.metadata.priceSeparated === true ||
      input.metadata.importMethod === "quarterly_earnings_lite") return summary;
  const {marketPrice, valuation} = input.metadata.franklinV3Report;
  const base = valuation?.current?.base;
  if (!positive(marketPrice?.value) || !positive(base) || summary.fairValueBase !== base ||
      !Number.isFinite(valuation.upsideToBasePct) || !Number.isFinite(valuation.marginOfSafetyPct) ||
      summary.currentPrice !== quote.value ||
      summary.upsideDownsidePercent !== (base / quote.value - 1) * 100 ||
      summary.marginOfSafetyPercent !== ((base - quote.value) / base) * 100) return summary;
  return { ...summary, currentPrice: marketPrice.value, upsideDownsidePercent: valuation.upsideToBasePct,
    marginOfSafetyPercent: valuation.marginOfSafetyPct };
}
