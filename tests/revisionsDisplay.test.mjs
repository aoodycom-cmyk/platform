import test from "node:test";
import assert from "node:assert/strict";
import { normalizeExternalAnalysisReport } from "../src/externalAnalysis/schema.js";
import { revisionView } from "../src/timing/revisionView.js";

const item = {
  metric: "EPS", period: "FY2027", previousEstimate: 1, updatedEstimate: 1.04,
  unit: "USD/share", accountingBasis: "GAAP", previousSnapshotDate: "2026-10-01",
  updatedSnapshotDate: "2026-11-01", changePct: 4, sourceId: "C"
};
function project(...revisions) {
  return normalizeExternalAnalysisReport({
    schemaVersion: "franklin-fair-value/v3", reportIdentity: { ticker: "EXAMPLE", analysisDate: "2026-12-01" },
    sources: [{ id: "C", type: "Consensus Data" }, { id: "IR", type: "Investor Relations" }],
    forecast: { estimateRevisions: revisions }
  });
}

test("Preserve different periods, units, and accounting bases regardless of import order", () => {
  const next = { ...item, period: "FY 2028", updatedEstimate: 0.97, changePct: -3 };
  const group = [item, next, { ...item, accountingBasis: "Non-GAAP" }, { ...item, unit: "USD/ADS" }];
  const a = project(...group).estimateRevisions;
  const b = project(...group.reverse()).estimateRevisions;
  assert.deepEqual(a, b);
  assert.equal(a.rows.length, 4);
  assert.equal(a.eps, null);
  assert.equal(a.rows.find(row => row.period === "FY2028").trend, "down");
  const view = revisionView(a, false);
  assert.match(view, /-3%/);
  assert.match(view, /\+4%/);
});

test("Display issuer guidance in Arabic independently of analyst consensus on import and reload", () => {
  const guidance = { ...item, sourceId: "IR", reason: "تغير منتصف توجيه الإدارة", period: "السنة المالية ٢٠٢٧", changePct: 42, updatedEstimate: 1.42 };
  const report = project(item, { ...guidance, metric: "ربح السهم المخفف" }, { ...guidance, metric: "الإيراد" }, { ...guidance, metric: "التدفق الحر" });
  const { rows, eps, revenue } = report.estimateRevisions;
  assert.deepEqual(rows.filter(row => row.kind === "guidance").map(row => row.metric).sort(), ["eps","fcf","revenue"]);
  assert.equal(eps.changePercent, 4);
  assert.equal(revenue, null);
  const view = revisionView(report.estimateRevisions);
  assert.match(view, /توجيهات الإدارة/);
  assert.match(view, /إجماع المحللين/);
  assert.match(view, /\+42%/);
  assert.ok(rows.every(row => row.period === "FY2027"));
  const saved = JSON.parse(JSON.stringify(report));
  saved.estimateRevisions = { revenue: null, eps: null };
  assert.deepEqual(normalizeExternalAnalysisReport(saved).estimateRevisions, report.estimateRevisions);
});

test("Match by period and use the latest snapshot, withholding contradictory or incomplete pairs", () => {
  const older = { ...item, period: "Q1 FY2027", updatedSnapshotDate: "2026-10-11", changePct: -3, updatedEstimate: 0.97 };
  const newer = { ...item, period: "FY2027 Q1" };
  const result = project(older, newer).estimateRevisions;
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].period, "Q1 2027");
  assert.equal(result.eps.trend, "up");
  assert.equal(result.periodDays, 31);
  assert.equal(result.asOfDate, "2026-11-01");
  assert.equal(project(newer, { ...older, updatedSnapshotDate: newer.updatedSnapshotDate }).estimateRevisions.rows[0].conflict, true);
  for (const missing of [{ updatedEstimate: null }, { unit: null }, { sourceId: "other" },
    { previousSnapshotDate: "2026-11-02" }, { updatedSnapshotDate: "2026-12-22" }]) {
    const row = project({ ...item, ...missing }).estimateRevisions.rows[0];
    assert.equal(row.trend, null);
    assert.equal(row.changePercent, null);
  }
});

test("A missing percentage cannot remove a priced revision, including zero and loss baselines", () => {
  for (const [previousEstimate, updatedEstimate, direction, delta] of [
    [2, 1.5, "down", -25], [-2, -1, "up", 50], [-2, -3, "down", -50],
    [0, -1, "down", null], [0, 0, "flat", null], [1, 1.04, "up", 4]
  ]) {
    const row = project({ ...item, previousEstimate, updatedEstimate, changePct: null }).estimateRevisions.rows[0];
    assert.equal(row.trend, direction);
    if (delta === null) assert.equal(row.changePercent, null);
    else assert.ok(Math.abs(row.changePercent - delta) < 1e-9);
  }
  const duplicate = project(item, { ...item, changePct: null }).estimateRevisions.rows[0];
  assert.equal(duplicate.comparable, true);
  assert.equal(duplicate.trend, "up");
});

test("Negative baselines, actual flat readings, markup injection and legacy reports", () => {
  const negative = project({ ...item, previousEstimate: -1, updatedEstimate: -0.5, changePct: -50 }).estimateRevisions;
  assert.equal(negative.eps.trend, "up");
  assert.equal(negative.eps.changePercent, null);
  assert.equal(project({ ...item, updatedEstimate: 1, changePct: 0 }).estimateRevisions.eps.trend, "flat");
  const unsafe = project({ ...item, metric: "<script>alert(1)</script>", unit: '<img src="bad">' });
  assert.doesNotMatch(revisionView(unsafe.estimateRevisions), /<script|<img/);
  const legacy = normalizeExternalAnalysisReport({ estimateRevisions: { eps: { trend: "down", changePercent: -2 } } });
  assert.equal(legacy.estimateRevisions.eps.changePercent, -2);
  assert.equal(legacy.estimateRevisions.rows, undefined);
});
