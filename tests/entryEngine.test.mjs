import assert from "node:assert/strict";
import test from "node:test";
import { analyzeEntry, lastCompletedSession } from "../src/timing/engine.js";

// All series in this unit test are synthetic, never downloaded or committed as market data.
const DAY = 86_400_000;
const date = i => new Date(i).toISOString().slice(0, 10);
const dates = [];
for (let ms = Date.parse("2026-12-21T22:00Z"); dates.length < 270; ms -= DAY) {
  if (lastCompletedSession(ms) === date(ms)) dates.unshift(date(ms));
}
const row = (d, price, volume = 100) =>
  ({ date: d, open: price, close: price, high: price + 0.25, low: price - 0.25, volume });
const signalIndex = 249;
function input(age = 0) {
  const days = dates.slice(0, signalIndex + 1 + age);
  const bars = days.map((d, i) => i < signalIndex ? row(d, 40 + i / 10)
    : row(d, 65.2, i === signalIndex ? 150 : 100));
  return {
    report: { company: {ticker: "TEST", currency: "USD"}, analysisDate: days[225],
      fairValueSummary: { fairValueBase: 100, currentPrice: 62 }, decision: { action: "BUY" } },
    readiness: { status: "verified" }, now: new Date(days.at(-1) + "T22:00Z"),
    market: { ticker: "TEST", currency: "USD", source: "synthetic test fixture", asOf: days.at(-1), bars,
      sectorSymbol: "XLK", sectorBars: days.map((d, i) => row(d, 100 + i / 20)),
      benchmarkBars: days.map((d, i) => row(d, 500 + i / 10)) }
  };
}
const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, String(a) + " vs " + b);

test("US close is DST-aware, respects holidays and weekends and rejects invalid dates", () => {
  for (const [clock, expected] of [
    ["2026-12-21T20:59Z","2026-12-18"], ["2026-12-21T21:00Z","2026-12-21"],
    ["2026-03-09T19:59Z","2026-03-06"], ["2026-03-09T20:00Z","2026-03-09"],
    ["2026-07-05T19:59Z","2026-07-02"], ["2026-12-25T21:01Z","2026-12-24"],
    ["2026-04-03T21:30Z","2026-04-02"], ["2025-04-18T21:00Z","2025-04-17"],
    ["2027-03-26T21:00Z","2027-03-25"], ["2026-11-26T22:00Z","2026-11-25"],
    ["invalid",null]
  ]) assert.equal(lastCompletedSession(clock), expected, clock);
});

test("ready requires entry authorization, prior-bar breakout, volume and aligned excess returns", () => {
  const fixture = input();
  const before = structuredClone(fixture);
  const signal = analyzeEntry(fixture);
  assert.deepEqual(fixture, before);
  assert.equal(signal.status, "ready", signal.reasonEn);
  assert.equal(signal.action, "BUY");
  assert.equal(signal.valueCap, 80);
  approx(signal.marginPct, 34.8);
  approx(signal.upsidePct, (100 / 65.2 - 1) * 100);
  approx(signal.entryLow, 65.05);
  approx(signal.indicators.atr, (13 * 0.5 + 0.65) / 14);
  approx(signal.entryHigh, 65.05 + signal.indicators.atr);
  approx(signal.invalidation, 65.05 - signal.indicators.atr);
  approx(signal.indicators.relativeVolume, 1.5);
  approx(signal.indicators.ma20, 63.965);
  approx(signal.indicators.rsi, 100);
  assert.ok(signal.indicators.macd > signal.indicators.macdSignal);
  assert.equal(signal.indicators.weeklyTrend, "up");
  assert.equal(signal.triggerDate, fixture.market.asOf);
  assert.equal(signal.sessionsLeft, 5);
  assert.ok(Object.values(signal.checks).every(Boolean));
  fixture.report.decision.action = "ADD";
  assert.equal(analyzeEntry(fixture).status, "ready");
  fixture.report.decision.action = "WATCH";
  assert.equal(analyzeEntry(fixture).status, "watch");
  fixture.report.decision.action = "SELL";
  assert.equal(analyzeEntry(fixture).status, "invalidated");
});

test("expires after five sessions, invalidation persists after rebound, levels cannot drift", () => {
  const initial = analyzeEntry(input());
  const later = input(4);
  const retest = analyzeEntry(later);
  assert.equal(retest.status, "ready");
  assert.equal(retest.sessionsLeft, 1);
  assert.equal(retest.entryLow, initial.entryLow);
  assert.equal(retest.invalidation, initial.invalidation);
  assert.equal(analyzeEntry(input(5)).status, "expired");
  later.market.bars[signalIndex + 4] = row(dates[signalIndex + 4], 67, 250);
  assert.equal(analyzeEntry(later).entryHigh, initial.entryHigh);
  assert.equal(analyzeEntry(later).status, "extended");
  later.market.bars[signalIndex + 4] = row(dates[signalIndex + 4], 65.2);
  later.market.bars[signalIndex + 2] = row(dates[signalIndex + 2], 64);
  assert.equal(analyzeEntry(later).status, "invalidated");
  const late = input(2);
  late.report.analysisDate = dates[signalIndex + 1];
  assert.equal(analyzeEntry(late).triggerDate, null);
});

test("manual quote can veto an entry but never manufacture a breakout", () => {
  const data = input();
  data.report.metadata = { ownerMarketPriceOverride: {value: 90, asOf: data.market.asOf, sourceType: "User Provided"} };
  const move = analyzeEntry(data);
  assert.equal(move.status, "extended");
  assert.equal(move.priceSource, "manual");
  assert.equal(move.price, 90);
  data.market.bars.at(-1).volume = 149;
  data.report.metadata.ownerMarketPriceOverride.value = 65.2;
  assert.equal(analyzeEntry(data).status, "prepare");
  const partial = analyzeEntry({...data, market: null});
  assert.equal(partial.status, "missing");
  assert.equal(partial.price, 65.2);
  assert.equal(partial.valueCap, 80);
  assert.equal(partial.triggerDate, null);
  assert.equal(partial.checks.breakout, null);
});

test("missing, stale, future, inconsistent or malformed inputs suppress entries", () => {
  for (const [mutate, status] of [
    [x => x.readiness.status = "blocked", "blocked"],
    [x => x.readiness = null, "review"],
    [x => x.report.analysisDate = "2025-01-02", "review"],
    [x => x.report.presentation = { nextEarningsDate: x.market.asOf }, "review"],
    [x => x.report.metadata = { importMethod: "quarterly_earnings_lite" }, "review"],
    [x => x.report.metadata = {franklinV3Report: {thesis: {status: "BROKEN"}}}, "invalidated"],
    [x => x.report.requirementsAssessment = {overallStatus:"FAILED"}, "review"],
    [x => x.report.guidance = [{direction:"lowered"}], "review"],
    [x => x.report.estimateRevisions = {rows:[{metric:"eps",kind:"consensus",comparable:true,trend:"down",updatedSnapshotDate:x.market.asOf}]}, "review"],
    [x => x.market.ticker = "OTHER", "blocked"],
    [x => x.market.currency = "EUR", "blocked"],
    [x => x.market.adjusted = false, "blocked"],
    [x => x.market.bars.pop(), "stale"],
    [x => x.market.bars = x.market.bars.slice(-199), "missing"],
    [x => x.market.bars.at(-1).volume = null, "missing"],
    [x => x.market.bars.at(-1).low = 900, "missing"],
    [x => x.market.bars.at(-1).date = "2026-11-31", "missing"],
    [x => x.market.bars.push(x.market.bars.at(-1)), "missing"],
    [x => x.market.sectorBars.pop(), "missing"],
    [x => ["bars", "sectorBars", "benchmarkBars"].forEach(name => x.market[name].splice(-6, 1)), "missing"],
    [x => x.market.benchmarkBars.splice(-7, 1), "missing"],
    [x => x.market.sectorBars.at(-1).close *= 1.25, "watch"],
    [x => x.market.benchmarkBars.at(-1).close *= 0.90, "watch"],
    [x => x.report.fairValueSummary.fairValueBase = 72, "extended"]
  ]) {
    const data = input();
    mutate(data);
    const result = analyzeEntry(data);
    assert.equal(result.status, status, String(mutate));
    assert.ok(result.reason && result.reasonEn);
  }
  const data = input();
  data.market.bars.push(row(dates[signalIndex + 1], 500, 100000));
  assert.deepEqual(analyzeEntry(data), analyzeEntry(input()));
  data.now = new Date(data.market.asOf + "T16:30Z");
  assert.equal(analyzeEntry(data).triggerDate, null);
});

test("an edited date cannot renew research and a lower manual quote cannot rescue an extended close", () => {
  const expired = input(1);
  expired.report.analysisDate = "2025-01-02";
  expired.readiness.asOfDate = dates[signalIndex - 1];
  assert.equal(analyzeEntry(expired).status, "review");
  const high = input(1);
  high.market.bars[signalIndex + 1] = row(high.market.asOf, 70);
  high.report.metadata = { ownerMarketPriceOverride: {value:65.2,asOf:high.market.asOf,sourceType:"User Provided"} };
  assert.equal(analyzeEntry(high).status,"extended");
});
