import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createAppServer } from "../server.mjs";
import { verifiedFixture } from "./launchAuditFinancialVerification.test.mjs";
import { validateFranklinV3Report } from "../src/externalAnalysis/v3Validator.js";
import { parseExternalAnalysisInput } from "../src/externalAnalysis/parser.js";
import { compareQuarterlyRevenue } from "../src/financialSafety/sourceEvidence.js";
import { timingDecision } from "../src/timing/decision.js";

function priceSource(model) {
  return model.sources.find(s => s.id === model.marketPrice.sourceId);
}

test("F11 contradictions remove verified status without treating an unrecognized URL as a different company", () => {
  const validation = model => validateFranklinV3Report(model).financialVerification;
  const base = verifiedFixture();
  assert.equal(validation(base).status, "VERIFIED");
  const setDate = (m, date) => { m.marketPrice.asOf = date; priceSource(m).date = date; };
  for (const [code, edit] of [
    ["PRICE_SYMBOL_MISMATCH", m => { priceSource(m).url = "https://stockanalysis.com/stocks/msft/history/"; }],
    ["PRICE_SYMBOL_MISMATCH", m => { priceSource(m).url = "https://finance.yahoo.com/quote/INTC/"; m.reportIdentity.ticker = "MSFT"; }],
    ["QUOTE_TIME_REQUIRED", m => { m.marketPrice.priceType = "LIVE"; }],
    ["QUOTE_TIME_REQUIRED", m => { m.marketPrice.priceType = "DELAYED"; }],
    ["NON_TRADING_DATE", m => setDate(m, "2026-08-23")],
    ["NON_TRADING_DATE", m => setDate(m, "2026-07-03")],
    ["PRICE_STALE_AT_ANALYSIS", m => setDate(m, "2025-08-21")],
    ["QUARTER_REVENUE_CONFLICT", m => {
      const rev = m.latestQuarter.coreMetrics.revenue;
      rev.actualValue *= 2;
      rev.yoyPct = 100 * (rev.actualValue / rev.priorYearValue - 1);
    }]
  ]) {
    const sample = structuredClone(base);
    edit(sample);
    const result = validation(sample);
    assert.notEqual(result.status, "VERIFIED", code);
    assert.ok(result.findings.some(f => f.code === code), JSON.stringify(result.findings));
  }
  const live = structuredClone(base);
  live.marketPrice.priceType = "LIVE";
  live.marketPrice.asOf = "2026-08-24T14:05:00Z";
  priceSource(live).date = "2026-08-24";
  assert.equal(validation(live).status, "VERIFIED");
  live.marketPrice.asOf = "2026-08-24T22:10:00Z";
  assert.ok(validation(live).findings.some(f => f.code === "OUTSIDE_REGULAR_SESSION"));
});

test("F14 narrower, deeper and crossing losses retain direction and zero is not a denominator", () => {
  for (const [prior, actual, pct] of [[-3.36, -3.23, 3.869048], [-10, -12, -20], [-4, 1, 125], [4, -1, -125], [-8, 0, 100], [10, 11, 10]]) {
    const report = verifiedFixture();
    const metric = report.latestQuarter.coreMetrics.freeCashFlow;
    const estimate = report.forecast.estimateRevisions[0];
    Object.assign(metric, { actualValue: actual, priorYearValue: prior, yoyPct: pct });
    Object.assign(estimate, { updatedEstimate: actual, previousEstimate: prior, changePct: pct });
    const fields = () => validateFranklinV3Report(report).errors.map(e => e.field).filter(f => /yoyPct|changePct/.test(f));
    assert.deepEqual(fields(), []);
    metric.yoyPct = estimate.changePct = -pct;
    assert.equal(fields().length, 2);
    metric.priorYearValue = estimate.previousEstimate = 0;
    assert.equal(fields().length, 2);
    metric.yoyPct = estimate.changePct = null;
    assert.deepEqual(fields(), []);
  }
});

const filing = { symbol: "INTC", date: "2026-06-27", filingDate: "2026-07-25",
  fiscalYear: "2026", period: "Q2", revenue: 16128000000, reportedCurrency: "USD" };

test("F11 compare like periods and units, never accept a restatement or absent reference as checked", async () => {
  const model = verifiedFixture();
  const market = { source:"FMP", ticker:"INTC", currency:"USD", statements: [filing] };
  const compare = (changes = {}) => compareQuarterlyRevenue(model, { ...market, ...changes });
  assert.equal(compare(), "MATCH");
  assert.equal(compare({ source:"import" }), "NOT_PERFORMED");
  assert.equal(compare({ statements:null }), "UNAVAILABLE");
  assert.equal(compare({ statements:[filing, filing] }), "CONFLICT");
  assert.equal(compare({ statements:[{...filing, filingDate:"2026-08-28"}] }), "LATER_FILING");
  const {report} = await parseExternalAnalysisInput(JSON.stringify(model), {strictJson:true, now:new Date("2026-08-24T19:30:00Z")});
  for (const edit of [{revenue:8000000000}, {period:"Q3"}, {reportedCurrency:"CAD"}, {symbol:"MSFT"}]) {
    const statements = [{ ...filing, ...edit }];
    assert.equal(compare({statements}), "CONFLICT");
    const result = timingDecision(report, {market:{...market, statements}, now:new Date("2026-08-25T23:00:00Z")});
    assert.equal(result.verdict, "REVIEW");
    assert.equal(result.entryLow, null);
  }
  Object.assign(model.latestQuarter.coreMetrics.revenue, { unit:"USD million", actualValue:16128 });
  assert.equal(compare(), "MATCH");
  model.latestQuarter.coreMetrics.revenue.actualValue = 10000;
  assert.equal(compare(), "CONFLICT");
});

test("F11 market update obtains quarterly evidence separately, only for an explicit request", async t => {
  const env = { NODE_ENV: "test", APP_ACCESS_PASSWORD: randomUUID(), APP_SESSION_SECRET: randomUUID(), FMP_API_KEY: randomUUID() };
  let requests = 0;
  const server = createAppServer({ env, now:()=>new Date("2026-08-25T23:00:00Z"), fetch: async value => {
    const url = new URL(value);
    const symbol = url.searchParams.get("symbol");
    if (url.pathname.endsWith("/profile")) return Response.json([{symbol, currency:"USD", exchange:"NASDAQ", sector:"Technology"}]);
    if (url.pathname.endsWith("/income-statement")) {
      requests += 1;
      assert.equal(symbol, filing.symbol);
      assert.equal(url.searchParams.get("period"), "quarter");
      return Response.json([{...filing, privateField:"not for client"}]);
    }
    return Response.json([{symbol, date:"2026-08-25", open:85, high:90, low:80, close:86, volume:2700}]);
  }});
  await new Promise(ok=>server.listen(0, "127.0.0.1", ok));
  t.after(()=>new Promise(ok=>server.close(ok)));
  const post = (route,body,cookie = "")=>fetch("http://127.0.0.1:"+server.address().port+"/api/"+route,
    { method:"POST", headers:{cookie, "content-type":"application/json"}, body:JSON.stringify(body) });
  const res = await post("login",{password:env.APP_ACCESS_PASSWORD});
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const load = async includeStatements => (await post("timing-market", {ticker:"INTC",includeStatements},cookie)).json();
  assert.equal((await load(false)).statements, undefined);
  assert.equal(requests,0);
  assert.deepEqual((await load(true)).statements,[filing]);
  assert.equal(requests,1);
});

test("F17 an imported recommendation also requires a review after an insolvency warning", () => {
  const model = verifiedFixture();
  model.thesis.updatedSummary = "أعلنت الشركة تقديم طلب حماية من الإفلاس بعد إعلان النتائج.";
  const financial = validateFranklinV3Report(model).financialVerification;
  assert.notEqual(financial.status, "VERIFIED");
  assert.ok(financial.findings.some(f => f.code === "INSOLVENCY_EVENT_REVIEW"));
  model.thesis.updatedSummary = "لم تعلن الشركة إفلاسها.";
  const denial = validateFranklinV3Report(model).financialVerification;
  assert.equal(denial.findings.some(f => f.code === "INSOLVENCY_EVENT_REVIEW"), false);
});
