import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseExternalAnalysisInput } from "../src/externalAnalysis/parser.js";
import { normalizeExternalAnalysisReport } from "../src/externalAnalysis/schema.js";
import { getExternalAnalysis, saveExternalAnalysis } from "../src/externalAnalysis/storage.js";
import { classifyDecisionReadiness } from "../src/financialSafety/decisionReadinessUi.js";
import { withCurrentPrice } from "../src/ui/reportPresentationEditor.js";
import { externalAnalysisToHomeCard } from "../src/externalAnalysis/reportAdapter.js";
import { effectivePrice, priceSnapshot } from "../src/timing/price.js";

const raw = readFileSync(new URL("./fixtures/launch-audit/tsla-q1-initial.json", import.meta.url), "utf8");
const { report } = await parseExternalAnalysisInput(raw, {strictJson:true});
const native = JSON.parse(raw), price = 33, asOf = "2026-07-22";
const initial = report.fairValueSummary, base = initial.fairValueBase;

test("A manual quote changes the displayed return and leaves the verified report untouched through save/reload", t => {
  t.mock.timers.enable({apis:["Date"], now: Date.parse("2026-07-22T20:00:00Z")});
  const updated = withCurrentPrice(report, price);
  const saved = saveExternalAnalysis({}, updated);
  const loaded = getExternalAnalysis(JSON.parse(JSON.stringify(saved.collection)), report.company.ticker);
  for (const r of [updated, saved.report, loaded]) {
    const card = externalAnalysisToHomeCard(r);
    assert.equal(card.priceAtAnalysis, native.marketPrice.value);
    assert.equal(card.currentPrice, price);
    assert.equal(card.priceSource,"manual");
    assert.equal(card.priceAsOf,asOf);
    assert.equal(card.upsideToBasePct, (base / price - 1) * 100);
    assert.equal(card.marginOfSafetyPct, ((base - price) / base) * 100);
    assert.deepEqual(r.decision, report.decision);
    assert.deepEqual(r.fairValueSummary, initial);
    assert.deepEqual(r.metadata.franklinV3Report, report.metadata.franklinV3Report);
    assert.equal(classifyDecisionReadiness(r).status,"verified");
  }
  assert.equal(loaded.market.currentPrice, price);
  assert.equal(loaded.market.priceAtAnalysis, initial.currentPrice);
  assert.equal(priceSnapshot(report).source,"report");
  assert.equal(priceSnapshot(report).asOf,native.marketPrice.asOf);
});

test("Only the documented legacy editor triple is migrated and a changed financial projection remains blocked", t => {
  t.mock.timers.enable({apis:["Date"], now:Date.parse("2026-07-23T20:00:00Z")});
  const old = withCurrentPrice(report, price, {asOf});
  delete old.metadata.priceSeparated;
  old.fairValueSummary.currentPrice = price;
  old.fairValueSummary.upsideDownsidePercent = (base / price - 1) * 100;
  old.fairValueSummary.marginOfSafetyPercent = ((base - price) / base) * 100;
  const migrated = normalizeExternalAnalysisReport(old);
  assert.equal(effectivePrice(migrated),price);
  assert.deepEqual(migrated.fairValueSummary, initial);
  assert.equal(classifyDecisionReadiness(migrated).status,"verified");
  for (const corrupt of [
    r => { delete r.metadata.ownerMarketPriceOverride; },
    r => { r.metadata.ownerMarketPriceOverride.sourceType = "FMP"; },
    r => { r.fairValueSummary.marginOfSafetyPercent += 3; },
    r => { r.fairValueSummary.fairValueBase += 30; },
    r => { r.decision.action = "BUY"; },
    r => { r.metadata.priceSeparated = true; }
  ]) {
    const modified = structuredClone(old);
    corrupt(modified);
    assert.equal(classifyDecisionReadiness(normalizeExternalAnalysisReport(modified)).status, "blocked");
  }
});

test("Reject invalid and out-of-order owner prices", t => {
  t.mock.timers.enable({apis:["Date"], now:Date.parse("2026-07-22T20:00:00Z")});
  for (const bad of [0,-1,Infinity,NaN,"NaN",null,"",false,true,[50]]) {
    assert.equal(effectivePrice(withCurrentPrice(report,bad,{asOf})), initial.currentPrice);
  }
  for (const badDate of ["2019-01-01","2026-07-23","2026-02-30","invalid"]) {
    assert.equal(effectivePrice(withCurrentPrice(report,price,{asOf:badDate})), initial.currentPrice);
  }
});
