import assert from "node:assert/strict";
import test from "node:test";
import { buildMetricSnapshot, calculateMarginOfSafety } from "../src/domain/financialMetrics.js";
import { runValuation } from "../src/engines/valuationEngine.js";
import { runDecision } from "../src/engines/decisionEngine.js";
import { runEquityResearch } from "../src/engines/researchEngine.js";
import { scoreGrowth } from "../src/engines/scoringEngines.js";
import { validateAnalystBrainOutput } from "../src/analystBrain/schemaValidator.js";
import { runAnalystBrainEngine, validateCanonicalReport } from "../src/analystBrain/engine.js";
import {
  approveWorkspaceValuation,
  createValuationWorkspace,
  runInvestmentAnalystBrainValuation,
  updateWorkspaceField
} from "../src/valuationWorkflow/workflow.js";

const close = (a, b) => assert.ok(Number.isFinite(a) && Math.abs(a - b) < 1e-10, String(a) + " vs " + b);

test("F07 research margin and investment decision use the intrinsic-value denominator, even after repricing", () => {
  const score = { score: 90, confidence: 90 };
  for (const [price, discount, label] of [[70, .30, "BUY"], [86, .14, "HOLD"], [100, 0, "HOLD"], [130, -.30, "SELL"]]) {
    const company = { quote: { price }, consensus: { target: 100 } };
    const valuation = runValuation(company, { morningstarFairValue: 100 });
    close(valuation.marginOfSafety, discount);
    close(valuation.output.marginOfSafety, discount);
    const factors = { company, valuation, quality: score, growth: score, management: score, moat: score, risk: score, dataCompleteness: score };
    assert.equal(runDecision(factors).label, label);
    const stale = { ...valuation, marginOfSafety: (100 - price) / price };
    assert.equal(runDecision({ ...factors, valuation: stale }).label, label);
  }
  for (const bad of [null, undefined, NaN, Infinity, 0, -1]) {
    assert.equal(calculateMarginOfSafety(bad, 20), null);
    assert.equal(calculateMarginOfSafety(20, bad), null);
  }
});

test("F08 missing observations have no growth impact, while zero and changes in losses retain their meaning", () => {
  const prior = { year: 2025, revenue: 100, eps: -4, freeCashFlow: -100 };
  const snapshot = (fields = {}) => buildMetricSnapshot({ financials: [{ year: 2026, ...fields }, prior] });
  const missing = snapshot({ eps: null, freeCashFlow: "" });
  for (const key of ["revenueGrowth", "epsGrowth", "fcfGrowth"]) assert.equal(missing[key], null);
  const factors = scoreGrowth({ financials: [{ year: 2026 }, prior] }).factors.slice(0, 3);
  assert.ok(factors.every(f => f.status === "missing" && f.impact === 0));
  const actual = snapshot({ revenue: 0, eps: -3, freeCashFlow: -125 });
  close(actual.revenueGrowth, -1);
  close(actual.epsGrowth, .25);
  close(actual.fcfGrowth, -.25);
});

test("F09 annual growth uses elapsed years and rejects ambiguous fiscal periods", () => {
  const row = (year, value, additions) => ({ year, revenue: value, eps: value, freeCashFlow: value, ...additions });
  const snapshot = (...financials) => buildMetricSnapshot({ financials });
  const gap = snapshot(row(2024, 100), row(2026, 121));
  for (const key of ["revenueCagr", "epsCagr", "fcfCagr"]) close(gap[key], .10);
  for (const key of ["revenueGrowth", "epsGrowth", "fcfGrowth"]) assert.equal(gap[key], null);
  for (const rows of [
    [row(2026, 121), row(2025, 110), row(2025, 100)],
    [row(2026, 121, { period: "quarterly" }), row(2025, 100)],
    [row(2026, 121, { fiscalPeriod: "Q2" }), row(2025, 100)],
    [row(2026, 121, { date: "2026-06-30" }), row(2025, 100, { date: "2025-12-31" })],
    [row(2026, 121), row(null, 100)]
  ]) {
    assert.equal(snapshot(...rows).revenueCagr, null);
    assert.equal(snapshot(...rows).revenueGrowth, null);
  }
  close(snapshot(row(2026, 110, { date: "2026-12-31" }), row(2025, 100, { date: "2025-12-25" })).epsCagr, .10);
});

const core = {
  ticker: "DEMO", companyName: "Example", industry: "Services", currentPrice: 20,
  revenue: 1000, operatingIncome: 200, freeCashFlow: 135, capex: 50, totalDebt: 150,
  cash: 80, netIncome: 150, eps: 1.5, dilutedShares: 100, ebitda: 230, currency: "USD"
};
function evaluate(changes, text = "Test input") {
  const fields = Object.entries({ ...core, ...changes }).map(([fieldId, value]) => ({ fieldId, value, confidence: 1 }));
  const workspace = createValuationWorkspace({ ticker: core.ticker, name: core.companyName });
  const result = runInvestmentAnalystBrainValuation(workspace, { text, parsedFields: fields, language: "en" });
  assert.equal(result.error, undefined);
  assert.equal(result.report.validation.valid, true);
  return result;
}
const growth = { managementGrowthGuidance: "20%" };
test("F07 analyst decision distinguishes upside from the 22% margin requirement", () => {
  const { report } = evaluate({ ...growth, currentPrice: 29 });
  assert.ok(report.executiveDecision.upsideDownside > .22);
  assert.ok(report.executiveDecision.marginOfSafety < .22);
  assert.equal(report.finalDecision.policyGates.marginOfSafety, false);
  assert.equal(report.finalDecision.decision, "HOLD");
  report.finalDecision.decision = "BUY";
  assert.equal(validateAnalystBrainOutput(report).valid, false);
});

function checkSuppressed({ report, workspace }) {
  assert.equal(report.finalDecision.decision, "INSUFFICIENT_DATA");
  assert.equal(report.executiveDecision.fairValue, null);
  assert.equal(report.executiveDecision.upsideDownside, null);
  assert.equal(report.executiveConclusion.maximumUpside, null);
  assert.equal(report.executiveConclusion.rangeFairValue, null);
  assert.equal(report.dashboardExport.fairValue, null);
  assert.equal(report.dashboardExport.rangeFairValue, null);
  assert.ok(Object.values(report.scenarios).every(item => item.fairValue === null));
  assert.doesNotMatch(workspace.renderedReport, /Fair Value (?:null|[0-9])/);
  assert.ok(approveWorkspaceValuation(workspace).error);
  const invalid = structuredClone(report);
  invalid.dashboardExport.fairValue = 12;
  assert.equal(validateCanonicalReport(invalid).valid, false);
  assert.equal(validateAnalystBrainOutput(invalid).valid, false);
}

test("F16 and F17 general research also suspends unsupported activities and insolvency alerts", () => {
  for (const restriction of [{ industry: "Bank" }, { industry: "شركة تأمين" }, { sector: "REIT" },
    { industry: "Holding Company" }, { userNotes: "Chapter 11 filing" }]) {
    const company = { ...restriction, quote: { price: 30 }, consensus: { target: 100 } };
    const result = runValuation(company, { morningstarFairValue: 100 });
    assert.equal(result.compositeFairValue, null);
    assert.equal(result.methods.length, 0);
    assert.ok(result.blocked);
    assert.equal(result.reverseDcf.impliedGrowth, null);
    const research = runEquityResearch({ ticker: "DEMO", ...company });
    assert.equal(research.decision.label, "INSUFFICIENT_DATA");
    assert.equal(research.decision.positionSize, 0);
  }
});

test("F16 unsupported sectors, pre-revenue losses and external references alone cannot produce publishable values", () => {
  for (const industry of ["Banking", "Insurance", "Equity REIT", "Holding Company"]) {
    checkSuppressed(evaluate({ industry, morningstarFairValue: 150, analystTargetAverage: 170 }));
  }
  const preRevenue = evaluate({ industry: "Biotechnology", revenue: 0, operatingIncome: -45, freeCashFlow: -32,
    netIncome: -40, eps: -0.4, ebitda: -36, totalDebt: 0, analystTargetAverage: 50 });
  assert.equal(preRevenue.workspace.inputs.revenue.value, 0);
  assert.equal(preRevenue.workspace.inputs.totalDebt.value, 0);
  assert.equal(preRevenue.report.classification.classification, "Early Stage / Pre-Profit");
  checkSuppressed(preRevenue);
});

test("F17 filing alerts suspend a would-be buy, including at the approval boundary", () => {
  const control = evaluate(growth);
  assert.equal(control.report.finalDecision.decision, "BUY");
  assert.ok(approveWorkspaceValuation(control.workspace).evaluatedCompany);
  for (const userNotes of ["Filed for bankruptcy under Chapter 11.", "إشهار إفلاس الشركة", "طلب إعسار", "Chapter ١١", "No bankruptcy previously. Now insolvent."]) {
    const result = evaluate({ ...growth, userNotes });
    checkSuppressed(result);
    assert.equal(result.report.dataQuality.insolvencyReview.status, "REVIEW_REQUIRED");
    assert.equal(result.report.executiveDecision.confidence, 0);
    assert.match(result.report.executiveDecision.why, /insolvency/);
  }
  checkSuppressed(evaluate(growth, "أعلنت الشركة إفلاسها"));
  for (const userNotes of ["No bankruptcy filing.", "The company is not insolvent.", "لم تعلن الشركة إفلاسها"]) {
    assert.equal(evaluate({ ...growth, userNotes }).report.finalDecision.decision, "BUY");
  }
  const pending = updateWorkspaceField(control.workspace, "managementNotes", "Potential bankruptcy");
  assert.ok(approveWorkspaceValuation(pending).error);
  assert.ok(approveWorkspaceValuation(control.workspace, "Filed for bankruptcy").error);
});

test("F18 retail labels remain comparable, with a stand-alone AI token still recognized", () => {
  const base = evaluate({ industry: "Store Operations" });
  for (const industry of ["Retail", "Specialty Retail", "Retailer"]) {
    const item = evaluate({ industry });
    assert.equal(item.report.classification.classification, "Mature Cash Generator");
    close(item.report.executiveDecision.fairValue, base.report.executiveDecision.fairValue);
  }
  const ai = updateWorkspaceField(base.workspace, "industry", "AI Services");
  assert.equal(runAnalystBrainEngine(ai).report.classification.classification, "High Growth — Profitable");
});
