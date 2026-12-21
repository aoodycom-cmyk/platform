import assert from "node:assert/strict";
import { test } from "node:test";
import { lastCompletedSession } from "../src/timing/engine.js";
import {
  recordEvent, markRead, alertsEnabled, setAlerts, getStats, getJournal, clearJournal
} from "../src/timing/journal.js";

function sandbox(t) {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = {
    getItem: k => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, v),
    removeItem: k => values.delete(k),
    get length() { return values.size; },
    key: i => [...values.keys()][i]
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  return storage;
}

const ticker = "ABC";
const report = { company: { ticker }, analysisDate: "2026-01-02", rawAnalysis: "PRIVATE" };
const entry = {
  status: "ready", action: "BUY", reason: "Sample", reasonEn: "Sample", entryLow: 69, entryHigh: 75,
  triggerDate: "2026-01-05", technicalAsOf: "2026-01-05", asOf: "2026-01-05", price: 72, invalidation: 66
};
const d0 = { date: "2026-01-05", open: 69, close: 72 };
const d1 = { date: "2026-01-06", open: 70, close: 74 };
const d2 = { date: "2026-01-07", open: 72, close: 65 };
const d3 = { date: "2026-01-08", open: 63, close: 60 };
function market(bars) {
  return {
    ticker, currency: "USD", bars,
    benchmarkBars: bars.map((b, i) => ({ date: b.date, open: 100 + 2*i, close: 101 + 2*i }))
  };
}
function save(now, bars = [d0], patch = {}) {
  return recordEvent({ report, entry: { ...entry, ...patch }, market: market(bars), now });
}
const monday = "2026-01-05T21:05:00Z";

test("Only a change after an initial observed state sets an opted-in unread badge", t => {
  sandbox(t);
  assert.equal(setAlerts(ticker, true), true);
  assert.equal(alertsEnabled("abc"), true);
  assert.equal(save(monday, [d0], { status: "watch" }).unread, false);
  assert.equal(save(monday, [d0], { status: "watch", price: 71 }), null);
  assert.equal(save(monday).unread, true);
  assert.equal(getStats(ticker).unread, 1);
  assert.equal(markRead(ticker), true);
  assert.equal(getStats(ticker).unread, 0);
  save(monday, [d0], { status: "extended" });
  assert.equal(save(monday).outcome, null);
  assert.equal(getStats(ticker).ready, 1);
  assert.equal(setAlerts(ticker, false), true);
  assert.equal(getStats(ticker).unread, 0);
  assert.equal(JSON.stringify(getJournal(ticker)).includes(report.rawAnalysis), false);
});

test("No future bar or partial trading day, next-open fill, failed close exits at next opening", t => {
  sandbox(t);
  const bars = [d0,d1,d2,d3];
  assert.equal(save(monday, bars).outcome.status, "pending");
  save("2026-01-06T20:59:00Z", bars);
  assert.equal(getStats(ticker).pending, 1);
  save("2026-01-06T21:01:00Z", bars);
  assert.equal(getStats(ticker).open, 1);
  assert.equal(getStats(ticker).averagePct, null);
  save("2026-01-07T21:01:00Z", bars, { status: "invalidated" });
  assert.equal(getJournal(ticker).at(-1).outcome.exitPending, true);
  save("2026-01-08T21:01:00Z", bars, { status: "invalidated" });
  const result = getJournal(ticker).at(-1).outcome;
  assert.equal(result.status, "failed");
  assert.equal(result.fill, 70);
  assert.equal(result.exitDate, d3.date);
  assert.ok(Math.abs(result.returnPct + 10) < 1e-6);
  assert.ok(Math.abs(result.spyPct - (106/102-1)*100) < 1e-6);
  assert.ok(Math.abs(getStats(ticker).averageExcessPct + 10 + result.spyPct) < 1e-6);
  save("2026-01-08T22:01Z", [d0,d1,d2,{ ...d3, open: 60 }]);
  assert.equal(getStats(ticker).failed, 1);
  assert.deepEqual(getJournal(ticker).at(-1).outcome, result);
});

test("Gaps outside entry, or a cancelled plan before the opening, are missed, not gains", t => {
  sandbox(t);
  save(monday);
  save("2026-01-07T22:00Z", [d0,{ ...d1, open: 77 },d2]);
  assert.equal(getStats(ticker).missed, 1);
  assert.equal(getStats(ticker).averagePct, null);
  clearJournal(ticker);
  save(monday);
  save("2026-01-06T13:00Z", [d0], { status: "review" });
  save("2026-01-06T22:00Z", [d0,d1], { status: "review" });
  assert.equal(getJournal(ticker).at(-1).outcome.cause, "cancelled");
});

test("A late observer cannot use a past open, missing stock session cannot become next entry", t => {
  sandbox(t);
  save("2026-01-06T14:30:00Z");
  save("2026-01-07T22:00Z", [d0,d1,d2]);
  assert.equal(getJournal(ticker)[0].outcome.entryDate, d2.date);
  clearJournal(ticker);
  save(monday);
  recordEvent({ report, entry, market: { ...market([d0,d1,d2]), bars: [d0,d2] }, now: "2026-01-07T22:00Z" });
  assert.equal(getStats(ticker).unknown, 1);
  assert.equal(getStats(ticker).averagePct, null);
});

test("126 sessions use actual closes and the same dates for SPY", t => {
  sandbox(t);
  const bars = [d0];
  const day = new Date(d0.date);
  while (bars.length < 129) {
    day.setUTCDate(day.getUTCDate()+1);
    if (lastCompletedSession(day.toISOString().slice(0,10) + "T22:00Z") === day.toISOString().slice(0,10)) {
      bars.push({ date: day.toISOString().slice(0,10), open: 70, close: bars.length === 126 ? 84 : 71 });
    }
  }
  save(monday);
  save("2026-09-30T22:00Z", bars, { status: "expired" });
  const result = getJournal(ticker).at(-1).outcome;
  assert.equal(getStats(ticker).completed, 1);
  assert.equal(result.sessions, 126);
  assert.equal(result.exitDate, bars[126].date);
  assert.ok(Math.abs(result.returnPct - 20) < 1e-6);
  assert.ok(Math.abs(result.spyPct - (353/102-1)*100) < 1e-6);
});

test("Device scope, cloud separation, storage denial, and corrupt data", t => {
  const storage = sandbox(t);
  save(monday);
  const key = storage.key(0);
  storage.setItem("franklinSupabaseSessionV1", JSON.stringify({ user: { id: "other" } }));
  assert.equal(getJournal(ticker).length, 0);
  save(monday);
  assert.equal(clearJournal(), true);
  assert.equal(getJournal(ticker).length, 0);
  storage.removeItem("franklinSupabaseSessionV1");
  assert.equal(getJournal(ticker).length, 1);
  storage.setItem(key, "bad JSON");
  assert.deepEqual(getJournal(ticker), []);
  assert.equal(save(monday), null);
  assert.equal(storage.getItem(key), "bad JSON");
  clearJournal(ticker);
  storage.setItem = () => { throw new Error("quota"); };
  assert.equal(save(monday), null);
  assert.equal(setAlerts(ticker, true), false);
  storage.getItem = () => { throw new Error("denied"); };
  assert.deepEqual(getJournal(ticker), []);
  assert.equal(getStats(ticker).unread, 0);
});

test("Resistance must be exceeded, and missing stock + SPY sessions cannot fabricate a fill", t => {
  sandbox(t);
  save(monday, [d0], { entryLow: 70 });
  save("2026-01-06T22:00Z", [d0,d1]);
  assert.equal(getStats(ticker).missed, 1);
  clearJournal(ticker);
  save(monday);
  save("2026-01-07T22:00Z", [d0,d2]);
  assert.equal(getStats(ticker).unknown, 1);
  assert.equal(getStats(ticker).open, 0);
});
