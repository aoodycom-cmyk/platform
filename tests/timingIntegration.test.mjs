import test from "node:test";
import assert from "node:assert/strict";
import { verifiedFixture } from "./launchAuditFinancialVerification.test.mjs";
import { parseExternalAnalysisInput } from "../src/externalAnalysis/parser.js";
import { entryCard, timingDecision, decisionText } from "../src/timing/decision.js";
import { timingPanel } from "../src/timing/panel.js";
import { filterExternalReports } from "../src/ui/components.js";
import { lastCompletedSession } from "../src/timing/engine.js";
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
async function fixture(){
  const input = verifiedFixture();
  input.marketPrice.value = 64;
  input.decision.action = "BUY";
  input.decision.rationale = ["Controlled synthetic example below fair value."];
  input.decision.whyNot = [];
  input.valuation.marginOfSafetyPct = (82-64)/82*100;
  input.valuation.upsideToBasePct = (82/64-1)*100;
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
