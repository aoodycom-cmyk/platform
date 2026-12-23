import { compareQuarterlyRevenue } from "../financialSafety/sourceEvidence.js";
import { classifyDecisionReadiness } from "../financialSafety/decisionReadinessUi.js";
import { analyzeEntry } from "./engine.js";
import { analysisPrice } from "./price.js";
import { externalAnalysisToHomeCard } from "../externalAnalysis/reportAdapter.js";
import { cachedMarket } from "./marketStore.js";
import { getStats } from "./journal.js";

const translations = {
  blocked: ["معلّق", "Blocked"], review: ["يحتاج مراجعة", "Review"],
  missing: ["بانتظار البيانات", "Awaiting data"], stale: ["حدّث الأسعار", "Stale prices"],
  watch: ["مراقبة", "Watch"], prepare: ["ترقّب الاختراق", "Watch breakout"],
  ready: ["دخول مشروط", "Entry range"], extended: ["فوق نطاق الدخول", "Above range"],
  expired: ["انتهت الإشارة", "Expired"], invalidated: ["أُلغيت الخطة", "Invalidated"],
  archive: ["تقرير سابق", "Past report"]
};
export function statusLabel(status, ar) {
  return (translations[status] || translations.review)[ar ? 0 : 1];
}
export function timingDecision(report, { latest = true, market = cachedMarket(report.company?.ticker), now = new Date() } = {}) {
  const readiness = classifyDecisionReadiness(report);
  const entry = analyzeEntry({ report, readiness, market: latest ? market : null, now });
  if (!latest) return { ...entry, price: analysisPrice(report), asOf: report.metadata?.franklinV3Report?.marketPrice?.asOf || report.analysisDate,
    priceSource: "report", upsidePct: report.fairValueSummary?.upsideDownsidePercent, status: "archive", verdict: "REVIEW" };
  const revenueCheck = compareQuarterlyRevenue(report.metadata?.franklinV3Report, market);
  if (!["MATCH", "NOT_PERFORMED"].includes(revenueCheck) && !["blocked", "review"].includes(entry.status)) {
    const reason = {
      CONFLICT: ["تعارضت بيانات الربع أو إيراداته مع المزوّد. راجع الإفصاح ووحدة القياس.", "Quarter or revenue conflict. Check the filing and units."],
      LATER_FILING: ["يوجد إفصاح أحدث من التحليل. راجع الأرقام قبل الاعتماد عليه.", "The filing postdates this analysis. Review the figures."],
      UNAVAILABLE: ["تعذرت مطابقة إيراد الربع. حدّث البيانات أو راجع الإفصاح.", "Quarterly revenue could not be checked. Refresh or review the filing."]
    }[revenueCheck];
    return { ...entry, verdict: "REVIEW", status: "review", reason: reason[0], reasonEn: reason[1],
      revenueCheck, entryLow: null, entryHigh: null, invalidation: null, triggerDate: null, sessionsLeft: null };
  }
  // Require a current confirmed setup for every buy or add in the hero, list and filters.
  const verdict = ["blocked", "review"].includes(entry.status) ? "REVIEW"
    : ["HOLD", "WATCH", "SELL", "REDUCE"].includes(entry.action) ? entry.action
    : entry.status === "ready" && ["BUY","ADD"].includes(entry.action) ? entry.action : "WATCH";
  return { ...entry, verdict, revenueCheck };
}
export function entryCard(report, options) {
  const card = externalAnalysisToHomeCard(report);
  const entry = timingDecision(report, options);
  return { ...card, currentPrice: entry.price, priceAtAnalysis: analysisPrice(report), priceSource: entry.priceSource,
    priceAsOf: entry.asOf, upsideToBasePct: entry.upsidePct, marginOfSafetyPct: entry.marginPct, verdict: entry.verdict,
    timingStatus: entry.status, unread: getStats(card.ticker).unread };
}
export function decisionText(assessment, ar) {
  const action = assessment.verdict;
  if (action === "REVIEW") return statusLabel(assessment.status || assessment.timingStatus, ar);
  if (action === "WATCH" && (assessment.status || assessment.timingStatus) === "prepare") return statusLabel("prepare", ar);
  return ({BUY: ["شراء مشروط","Conditional buy"], ADD: ["تعزيز مشروط","Conditional add"],
    WATCH:["مراقبة","Watch"], HOLD:["احتفاظ","Hold"], SELL:["بيع","Sell"], REDUCE:["تخفيف","Reduce"]})[action]?.[ar ? 0 : 1] || statusLabel("review", ar);
}
