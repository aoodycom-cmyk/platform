import test from "node:test";
import assert from "node:assert/strict";
import { verifiedFixture } from "./launchAuditFinancialVerification.test.mjs";
import { compareEntry } from "../scripts/compare-entry.mjs";
import { lastCompletedSession } from "../src/timing/engine.js";

const anchor = "2026-08-24";
const options = { now: new Date("2027-03-30T22:00:00Z"), costBps: 10 };
const dates = [];
for (let t = Date.parse("2025-10-01T22:00:00Z"); t < Date.parse(options.now); t += 86400000) {
  const d = new Date(t).toISOString().slice(0,10);
  if (lastCompletedSession(t) === d) dates.push(d);
}
const i = dates.indexOf(anchor);
function bar(date, close, volume = 100) {
  return {date, open:close, close, high:close + .25, low:close - .25, volume};
}
function fixture() {
  const report = verifiedFixture();
  report.marketPrice.value = 64;
  report.decision.action = "BUY";
  report.decision.rationale = ["Controlled synthetic example below fair value."];
  report.decision.whyNot = [];
  report.valuation.marginOfSafetyPct = (82-64)/82*100;
  report.valuation.upsideToBasePct = (82/64-1)*100;
  return {report, availableAfterClose:anchor, catalysts:[{knownAfterClose:dates[i+2],expires:dates[i+6],sourceId:"test-event"}],
    market:{ticker:"INTC",currency:"USD",source:"synthetic test only",adjusted:true,sectorSymbol:"XLK",benchmarkSymbol:"SPY",
      bars:dates.map((d,n) => bar(d,n < i ? 64+(n-i+1)*.1 : n >= i+8 ? 68 : 64.4,n === i ? 160 : 100)),
      sectorBars:dates.map((d,n)=>bar(d,100+n*.05)),benchmarkBars:dates.map((d,n)=>bar(d,500+n*.1))}};
}

test("paired forward study uses archived evidence, NY sessions, next open, both fees and delayed catalysts", async () => {
  const event = fixture(), original = structuredClone(event);
  const result = await compareEntry({events:[event]},options);
  assert.equal(result.matched,1,JSON.stringify(result.excluded));
  const {results, end} = result.included[0];
  assert.equal(end,dates[i+126]);
  assert.equal(results.discount.fillDate, dates[i+1]);
  assert.equal(results.technical.fillDate, dates[i+1]);
  assert.equal(results.technicalWithCatalyst.fillDate,dates[i+3]);
  assert.equal(results.technicalWithCatalyst.delaySessions,2);
  assert.ok(Math.abs(results.discount.returnPct - 100*(68*.999/(64.4*1.001)-1)) < 1e-8);
  assert.ok(results.discount.costPct > 0);
  assert.deepEqual(event, original);
  event.market.bars[i+40] = bar(dates[i+40],32);
  const replay = await compareEntry({events:[event]}, options);
  assert.ok(replay.summary.technical.worstEventDrawdownPct > 50);
  assert.equal(replay.included[0].results.technical.fillDate,results.technical.fillDate);
});

test("no fill stays in the average as cash, no retrospective fills across overnight gaps", async () => {
  const event = fixture();
  event.catalysts = [];
  event.market.bars[i+1] = bar(dates[i+1],78);
  const r = await compareEntry({events:[event]},options);
  assert.equal(r.included[0].results.discount.fillDate,dates[i+3]);
  assert.equal(r.summary.technicalWithCatalyst.noFills,1);
  assert.equal(r.summary.technicalWithCatalyst.meanNetReturnPct,0);
  assert.equal(r.summary.technicalWithCatalyst.meanDelaySessions,null);
  assert.equal(r.summary.technicalWithCatalyst.meanExcessVsSPYPct,-r.included[0].benchmark.returnPct);
});

test("rejects forged, duplicate, future, non-aligned and split-mismatched archives", async () => {
  const invalid = [x=>x.report.valuation.current.base=1000, x=>x.report.sources[0].date="2027-03-01",
    x=>x.market.bars.splice(i+1,1), x=>x.market.benchmarkBars.splice(i+55,1), x=>x.market.bars[i-1].close=63.9,
    x=>x.market.adjusted=false, x=>x.market.benchmarkBars.splice(i+110), x=>delete x.catalysts].map(change=>{
    const x=fixture();change(x);return x;
  });
  const r = await compareEntry({events:[...invalid,fixture(),fixture()]},options);
  assert.equal(r.matched,1);
  assert.equal(r.missingOrExcluded,invalid.length+1);
  assert.equal(r.excluded.at(-1).reason,"DUPLICATE_REPORT");
  const early=await compareEntry({events:[fixture()]},{now:anchor+"T22:00:00Z"});
  assert.equal(early.excluded[0].reason,"INCOMPLETE_HORIZON");
  assert.equal(early.summary.discount.meanNetReturnPct,null);
});
