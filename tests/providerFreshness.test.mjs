import assert from "node:assert/strict";
import test from "node:test";
import { buildUnifiedDataCompany } from "../src/dataPlatform/dataPlatform.js";
import { SOURCES } from "../src/dataPlatform/fields.js";
import { fetchResearchData } from "../src/providers/apiClient.js";
import { runEquityResearch } from "../src/engines/researchEngine.js";
import { buildInstitutionalResearch } from "../src/research/institutionalResearch.js";
import { confirmWorkspaceField, createValuationWorkspace } from "../src/valuationWorkflow/workflow.js";

test("unconfigured market data leaves a blank, undated valuation with no price to confirm", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: { code: "FMP_NOT_CONFIGURED" } }, { status: 503 }
  ));
  await assert.rejects(fetchResearchData("TEST"), { code: "FMP_NOT_CONFIGURED" });
  const company = buildUnifiedDataCompany(null, { ticker: "TEST" });
  assert.equal(company.quote.updatedAt, null);
  assert.equal(company.dataPlatform.updatedAt, null);
  assert.equal(company.dataPlatform.health.overallScore, 0);
  const workspace = createValuationWorkspace(company);
  for (const field of ["currentPrice", "marketCap", "enterpriseValue", "analystTargetAverage"]) {
    assert.equal(workspace.inputs[field], undefined);
  }
  // A saved legacy workspace can still contain wrapped nulls.
  workspace.inputs.currentPrice = { value: company.quote.price, mode: "Automatic", userConfirmed: true };
  const review = confirmWorkspaceField(workspace, "currentPrice").dataReview;
  assert.ok(review.missing.some(({ fieldId }) => fieldId === "currentPrice"));
  assert.equal(review.requiredConfirmed, 0);
  assert.equal(review.canRun, false);
});

test("empty or mismatched success responses cannot load another issuer", async (t) => {
  let payload = {};
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  await assert.rejects(fetchResearchData("TEST"), /MALFORMED_PROVIDER_RESPONSE/);
  payload = { company: { ticker: "OTHER", quote: { price: 50 } } };
  await assert.rejects(fetchResearchData("TEST"), /MALFORMED_PROVIDER_RESPONSE/);
});

test("only the same ticker can inherit financial history", () => {
  const previousCompany = buildUnifiedDataCompany({ ticker: "AAA", financials: [{ year: 2024, revenue: 10 }] });
  const reload = (ticker) => buildUnifiedDataCompany(null, { ticker, previousCompany });
  assert.equal(reload("AAA").dataPlatform.health.timelinePeriods.annual, 1);
  assert.equal(reload("BBB").dataPlatform.health.timelinePeriods.annual, 0);
});

test("undated and future quotes stay unverified and zero remains a valid value", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    company: { ticker: "TEST", quote: { price: 50, changePercent: 0, marketCap: "   ", enterpriseValue: "N/A" } }
  }));
  const company = await fetchResearchData("TEST");
  assert.equal(company.quote.updatedAt, null);
  assert.equal(company.quote.price.updateStatus, "outdated");
  assert.equal(company.quote.marketCap.updateStatus, "missing");
  assert.equal(company.quote.enterpriseValue.updateStatus, "missing");
  const workspace = createValuationWorkspace(company);
  assert.equal(workspace.inputs.currentPrice.sourceDate, "");
  assert.ok(workspace.dataReview.outdated.some(({ fieldId }) => fieldId === "currentPrice"));
  assert.equal(company.quote.changePercent.value, 0);
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const next = buildUnifiedDataCompany({ ticker: "TEST", quote: { price: 55, updatedAt: future } }, { source: SOURCES.FMP });
  assert.equal(next.quote.price.updateStatus, "outdated");
});

test("reloading preserves source, original date, conflicts, confidence and missing status", () => {
  const now = new Date().toISOString();
  const old = "2020-01-01T00:00:00.000Z";
  const saved = buildUnifiedDataCompany({
    ticker: "TEST", quote: { price: 40, marketCap: 200 }, financials: [{ year: 2024, debt: 0 }]
  }, { source: SOURCES.FMP, timestamp: now });
  assert.equal(saved.quote.price.updateStatus, "fresh");
  saved.quote.price.timestamp = old;
  saved.quote.price.confidence = 36;
  saved.quote.marketCap.updateStatus = "missing";
  const conflicts = [{ value: 2, source: SOURCES.MANUAL }];
  Object.assign(saved.financials[0].debt, { updateStatus: "conflict", conflicts });
  const company = buildUnifiedDataCompany(JSON.parse(JSON.stringify(saved)));
  assert.equal(company.quote.price.source, SOURCES.FMP);
  assert.equal(company.quote.price.updateStatus, "outdated");
  assert.equal(company.quote.price.confidence, 36);
  assert.equal(company.quote.marketCap.value, null);
  assert.deepEqual(company.financials[0].debt.conflicts, conflicts);
  const workspace = createValuationWorkspace(company);
  assert.equal(workspace.inputs.currentPrice.value, 40);
  assert.equal(workspace.inputs.currentPrice.sourceDate, "2020-01-01");
  assert.equal(workspace.inputs.currentPrice.confidence, 0.36);
  assert.equal(workspace.inputs.totalDebt.value, 0);
  assert.ok(workspace.dataReview.conflicting.some(({ fieldId }) => fieldId === "totalDebt"));
});

test("a market cap alone does not supply an enterprise value for research multiples", () => {
  const result = runEquityResearch({
    ticker: "TEST", quote: { marketCap: 300 }, financials: [{ year: 2024, revenue: 10, ebitda: 5 }]
  });
  const { metrics } = buildInstitutionalResearch(result).historicalValuation;
  for (const label of ["EV/EBITDA", "EV/Sales"]) {
    assert.equal(metrics.find((item) => item.label === label).current, null);
  }
});
