import test from "node:test";
import assert from "node:assert/strict";
import { verifiedFixture } from "./launchAuditFinancialVerification.test.mjs";
import { parseExternalAnalysisInput } from "../src/externalAnalysis/parser.js";
import { entryCard, timingDecision, decisionText } from "../src/timing/decision.js";
import { timingPanel } from "../src/timing/panel.js";
import { filterExternalReports } from "../src/ui/components.js";
import { analyzeEntry, lastCompletedSession } from "../src/timing/engine.js";
import { parseMarketFiles } from "../src/timing/import.js";
import { recordEvent, getJournal, clearJournal } from "../src/timing/journal.js";
import { normalizeExternalAnalysesCollection, saveExternalAnalysis } from "../src/externalAnalysis/storage.js";
import { saveMarket, clearMarket } from "../src/timing/marketStore.js";

const now = new Date("2026-08-24T22:00:00Z");
const dates=[];
for(let t=+now; dates.length<230; t-=86400000){
  const day = new Date(t).toISOString().slice(0,10);
  if (lastCompletedSession(t)===day) dates.unshift(day);
}
function bar(date, close, volume = 100) {
  return {date, open:close, close, high:close + .25, low:close - .25, volume};
}
const market={ticker:"INTC",currency:"USD",source:"synthetic",adjusted:true,asOf:dates.at(-1),sectorSymbol:"XLK",benchmarkSymbol:"SPY",
  bars:dates.map((d,n) => bar(d,n<229 ? 64+(n-228)*.1 : 64.4,n===229 ? 160 : 100)),
  sectorBars:dates.map((d,n)=>bar(d,100+n*.05)),benchmarkBars:dates.map((d,n)=>bar(d,500+n*.1))};
async function fixture(mutate = () => {}){
  const input = verifiedFixture();
  input.marketPrice.value = 64;
  input.decision.action = "BUY";
  input.decision.rationale = ["Controlled synthetic example below fair value."];
  input.decision.whyNot = [];
  input.valuation.marginOfSafetyPct = (82-64)/82*100;
  input.valuation.upsideToBasePct = (82/64-1)*100;
  mutate(input);
  return (await parseExternalAnalysisInput(JSON.stringify(input),{strictJson:true,now})).report;
}
test("buy filter, library, header and plan agree, including a late quote and stale bars",async()=>{
  const report=await fixture();
  const before=structuredClone(report);
  const ready=entryCard(report,{market,now});
  assert.equal(ready.timingStatus,"ready",timingDecision(report,{market,now}).reasonEn);
  assert.equal(ready.currentPrice,64.4);
  assert.equal(ready.priceAtAnalysis,64);
  assert.equal(decisionText(ready,true),"شراء مشروط");
  const late=entryCard(report,{now,market:{...market,quote:{price:74,asOf:market.asOf}}});
  const stale=entryCard(report,{now:new Date(+now+86400000),market});
  const missing=entryCard(report,{now,market:null});
  const past=entryCard(report,{now,market,latest:false});
  assert.deepEqual([late,stale,missing,past].map(c=>c.timingStatus),["extended","stale","missing","archive"]);
  assert.deepEqual(filterExternalReports([late,stale,ready,missing,past],"INTC","buy"),[ready]);
  assert.deepEqual(report,before);
  const previousStorage=globalThis.localStorage;
  globalThis.localStorage={ getItem:()=>null };
  await saveMarket(market);
  assert.equal(entryCard(report,{now}).verdict,"BUY");
  globalThis.localStorage={ getItem:()=>'{invalid' };
  assert.equal(entryCard(report,{now}).verdict,"WATCH");
  globalThis.localStorage={ getItem:()=>null };
  await clearMarket("INTC");
  globalThis.localStorage=previousStorage;
  assert.equal(entryCard(report,{now}).verdict,"WATCH");
});
test("displaying technicals never promotes an expired report, and markup is escaped",async()=>{
  const report=await fixture();
  report.catalysts=["<script>unsafe</script>"];
  const current = timingDecision(report,{market,now:new Date("2026-12-21T22:00Z")});
  assert.equal(current.verdict,"REVIEW");
  const body=timingPanel(report,current,true,market);
  assert.match(body,/MA 200/);
  assert.match(body,/&lt;script&gt;/);
  assert.doesNotMatch(body,/شراء مشروط|<script>|الدخول فوق/);
  const archive=timingDecision(report,{market,now,latest:false});
  assert.doesNotMatch(timingPanel(report,archive,false,market),/data-entry-action/);
  const older={...market,bars:market.bars.slice(0,-1)};
  assert.equal(timingDecision(report,{market:older,now}).price,64);
});

test("Both split directions, mismatched units and missing anchor sessions withhold comparison", async () => {
  const report = await fixture();
  for (const factor of [0.5, 2]) {
    const split = structuredClone(market);
    for (const row of split.bars) {
      for (const key of ["open", "high", "low", "close"]) row[key] *= factor;
      row.volume /= factor;
    }
    const card = entryCard(report, { market: split, now });
    assert.equal(card.verdict, "REVIEW");
    assert.equal(card.marginOfSafetyPct, null);
    assert.equal(card.upsideToBasePct, null);
    assert.equal(card.priceSource, "report");
    assert.equal(card.currentPrice, 64);
  }
  const missing = { ...market, bars: market.bars.filter(b => b.date !== "2026-08-21") };
  assert.equal(timingDecision(report, { market: missing, now }).status, "review");
  assert.equal(timingDecision(report, { market: { ...market, securityUnit: "ADS" }, now }).status, "blocked");
});

test("Projected guidance, revisions and requirement status cannot override a verified snapshot", async () => {
  const report = await fixture(f => { f.latestQuarter.guidance[0].direction = "lowered"; });
  const collection = JSON.parse(JSON.stringify(saveExternalAnalysis({}, report, { now }).collection));
  collection.INTC[0].guidance = [];
  const stored = normalizeExternalAnalysesCollection(collection).INTC[0];
  assert.equal(timingDecision(stored, { market, now }).status, "blocked");
  const revision = await fixture(f => {
    f.forecast.estimateRevisions = [{ previousEstimate: 2, updatedEstimate: 1.5, changePct: null,
      previousSnapshotDate: "2026-08-01", updatedSnapshotDate: "2026-08-24", sourceId: "S5",
      period: "FY2027", metric: "EPS", unit: "USD/share", accountingBasis: "Non-GAAP", reason: "Issuer guidance" }];
  });
  assert.equal(timingDecision(revision, { market, now }).status, "review");
  revision.estimateRevisions.rows = [];
  assert.equal(timingDecision(revision, { market, now }).status, "blocked");
  const changed = await fixture();
  changed.requirementsAssessment.overallStatus = "PASSED";
  assert.equal(timingDecision(changed, { market, now }).status, "blocked");
});

test("Imported earnings dates survive, invalid dates fail and contradictory dates require review", async () => {
  const report = await fixture();
  const read = nextEarningsDate => parseMarketFiles([
    new File([JSON.stringify({ ...market, nextEarningsDate })], "prices.json")
  ], { ticker: "INTC", sectorSymbol: "XLK", now });
  await assert.rejects(read("2026-02-30"), { code: "IMPORT_EARNINGS" });
  for (const [day, status] of [["2026-08-23", "review"], ["2026-08-27", "review"], ["2026-08-28", "ready"]]) {
    const data = await read(day);
    const assessment = timingDecision(report, { market: data, now });
    assert.equal(assessment.status, status);
    assert.equal(assessment.nextEarningsDate, day);
    assert.ok(timingPanel(report, assessment, false, data).includes(day));
  }
  report.presentation.nextEarningsDate = "2026-09-01";
  assert.equal(timingDecision(report, { market: await read("2026-08-27"), now }).status, "review");
});

test("Exit opinions retain their research date, and a broken thesis invalidates independently of price", async () => {
  for (const action of ["SELL", "REDUCE"]) {
    const sale = await fixture(input => {
      input.marketPrice.value = 140;
      input.valuation.marginOfSafetyPct = (82 - 140) / 82 * 100;
      input.valuation.upsideToBasePct = (82 / 140 - 1) * 100;
      input.decision.action = action;
      input.decision.rationale = ["Price exceeds fair value."];
    });
    assert.equal(timingDecision(sale, { market: null, now }).verdict, "REVIEW");
    const revised = structuredClone(market);
    revised.bars[228] = bar(dates[228], 140);
    assert.equal(timingDecision(sale, { market: revised, now }).verdict, "REVIEW");
    assert.equal(sale.decision.action, action);
    sale.metadata.franklinV3Report.thesis.status = "BROKEN";
    assert.equal(analyzeEntry({ report: sale, market: revised, now, readiness: {status:"verified"} }).status, "invalidated");
  }
});

test("A known earnings hold is applied at the next opening regardless of visit time", async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: k => store.get(k) ?? null, setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k)
  } });
  t.after(() => { if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete globalThis.localStorage; });
  const report = await fixture();
  const first = { ...market, nextEarningsDate: "2026-08-28" };
  const second = structuredClone(first);
  second.asOf = "2026-08-25";
  for (const name of ["bars", "sectorBars", "benchmarkBars"]) second[name].push(bar(second.asOf, second[name].at(-1).close));
  const save = (data, when) => recordEvent({ report, market: data, now: when, entry: timingDecision(report, { market: data, now: when }) });
  for (const hour of [null, "12:00", "16:00"]) {
    clearJournal("INTC");
    assert.equal(save(first, now).status, "ready");
    if (hour) save(first, new Date("2026-08-25T" + hour + "Z"));
    save(second, new Date("2026-08-25T22:00Z"));
    assert.deepEqual(getJournal("INTC").at(-1).outcome, { status: "missed", cause: "earnings" });
  }
});

test("Future New York calendar dates have a distinct message in summer and winter", () => {
  for (const [day, utcHour] of [["2026-12-23",5], ["2026-08-24",4]]) {
    const midnight = Date.parse(day) + utcHour * 3600000;
    const report = { company: {ticker:"TEST"}, analysisDate:day, fairValueSummary:{fairValueBase:100} };
    const read = time => analyzeEntry({ report, readiness: {status:"verified"}, now: new Date(time) });
    assert.match(read(midnight - 1).reason, /نيويورك/);
    assert.equal(read(midnight).status, "missing");
    assert.match(read(midnight + 102 * 86400000).reason, /100/);
  }
});

test("A provider filing conflict, failed lookup or later report suspends a valid breakout", async () => {
  const report = await fixture();
  const statement = { symbol:"INTC", date:"2026-06-27", filingDate:"2026-07-25", fiscalYear:"2026",
    period:"Q2", revenue:16128000000, reportedCurrency:"USD" };
  const inspect = statements => timingDecision(report, { market:{ ...market, source:"FMP", statements }, now });
  assert.equal(inspect([statement]).verdict, "BUY");
  for (const [rows, check] of [[null, "UNAVAILABLE"], [[{...statement, revenue:100}], "CONFLICT"],
    [[{...statement, filingDate:"2026-08-25"}], "LATER_FILING"]]) {
    const assessed = inspect(rows);
    assert.equal(assessed.revenueCheck, check);
    assert.equal(assessed.verdict, "REVIEW");
    assert.equal(assessed.entryLow, null);
    assert.equal(assessed.triggerDate, null);
  }
});

test("A timestamp with an offset uses the US session and cannot authorize a future observation", async () => {
  const report = await fixture();
  const original = report.metadata.franklinV3Report.marketPrice;
  original.asOf = "2026-08-22T02:00:00+06:00"; // New York close on Friday Aug 21.
  const evaluate = () => analyzeEntry({ report, market, now, readiness:{status:"verified"} });
  assert.equal(evaluate().status, "ready");
  report.analysisDate = "2026-08-24T23:00:00Z";
  assert.equal(evaluate().status, "review");
  assert.match(evaluate().reasonEn, /future/);
});
