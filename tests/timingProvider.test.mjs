import assert from "node:assert/strict";
import test from "node:test";
import { createAppServer } from "../server.mjs";
import { canFetchTimingMarket, fetchTimingMarket, sectorETF } from "../src/timing/provider.js";
import { compareQuarterlyRevenue } from "../src/financialSafety/sourceEvidence.js";

const env = { APP_ACCESS_PASSWORD: "private-test", FMP_API_KEY: "local-test-secret" };
const eod = "/api/timing-market";
const row = (symbol, date) => ({ symbol, date, open: 9, close: 10, adjClose: 5, high: 11, low: 9, volume: 578 });
const history = sym => ["2026-04-13", "2026-04-10", "2026-04-09"].map(date => row(sym, date));

async function launch(t, { bars = history, profile = {}, config = {}, statements } = {}) {
  let clock = "2026-04-13T19:59:59Z"; // Monday, one second before the US close.
  const calls = [];
  const server = createAppServer({
    env: { ...env, ...config }, now: () => new Date(clock),
    fetch: async target => {
      const url = new URL(target);
      const symbol = url.searchParams.get("symbol");
      calls.push([url.pathname, symbol, url.searchParams.get("to")]);
      if (url.searchParams.get("apikey") !== env.FMP_API_KEY) return Response.json([], { status: 401 });
      if (url.pathname === "/stable/profile") {
        return Response.json([{ symbol, exchange: "NASDAQ", currency: "USD", sector: "Technology", ...profile }]);
      }
      if (url.pathname === "/stable/historical-price-eod/full") return Response.json(bars(symbol));
      if (url.pathname === "/stable/income-statement" && statements) return statements(symbol);
      return Response.json([], { status: 404 });
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, body, cookie = "") => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body)
  });
  const login = await post("/api/login", { password: env.APP_ACCESS_PASSWORD });
  const session = login.headers.get("set-cookie").split(";")[0];
  return {
    calls, move: iso => { clock = iso; },
    load: (ticker = "TEST", extra = {}, auth = true) => post(eod, { ticker, ...extra }, auth ? session : "")
  };
}

test("Authenticated EOD data is bounded by the NY close, split-adjusted and shared across requests", async t => {
  const api = await launch(t);
  assert.equal((await api.load("TEST", {}, false)).status, 401);
  assert.equal((await api.load("BAD!")).status, 400);
  assert.equal((await api.load("TEST", { sectorSymbol: "TEST" })).status, 400);
  assert.equal(api.calls.length, 0);
  const responses = await Promise.all([api.load(), api.load()]);
  const data = await responses[0].json();
  assert.deepEqual(data, await responses[1].json());
  assert.equal(api.calls.length, 4);
  assert.equal(data.asOf, "2026-04-10");
  assert.equal(data.sectorSymbol, "XLK");
  assert.equal(data.benchmarkSymbol, "SPY");
  for (const bars of [data.bars, data.sectorBars, data.benchmarkBars]) {
    assert.deepEqual(bars.map(b => b.date), ["2026-04-09", "2026-04-10"]);
    assert.equal(bars[0].close, 10);
  }
  assert.equal(JSON.stringify(data).includes(env.FMP_API_KEY), false);
  assert.equal((await (await api.load("NEXT", { sectorSymbol: "SOXX" })).json()).sectorSymbol, "SOXX");
  assert.equal(api.calls.filter(x => x[1] === "SPY").length, 1);
  api.move("2026-04-13T20:01:00Z");
  assert.equal((await (await api.load()).json()).asOf, "2026-04-13");
});

test("A failed statement fetch cannot authorize a trade and a same-session retry can recover", async t => {
  const report = {
    reportIdentity: { ticker:"TEST", periodEndDate:"2026-03-31", fiscalYear:2026, fiscalQuarter:"Q1", analysisDate:"2026-04-13" },
    company: { reportingCurrency:"USD", tradingCurrency:"USD" },
    latestQuarter: { coreMetrics: { revenue:{ actualValue:12.5, unit:"USD million" } } }
  };
  let count = 0;
  const api = await launch(t, { statements: symbol => {
    if (!count++) return Response.json([], {status:503});
    return Response.json([{symbol, fiscalYear:"2026", period:"Q1", date:"2026-03-31", filingDate:"2026-04-10",
      reportedCurrency:"USD", revenue:12500000, extraPrivateProviderField:"excluded"}]);
  }});
  const load = async () => (await api.load("TEST", {includeStatements:true})).json();
  const unavailable = await load();
  assert.equal(unavailable.statements, null);
  assert.equal(compareQuarterlyRevenue(report, unavailable), "UNAVAILABLE");
  const current = await load();
  assert.equal(count, 2);
  assert.equal(compareQuarterlyRevenue(report, current), "MATCH");
  assert.equal(JSON.stringify(current).includes("excluded"), false);
  assert.equal(JSON.stringify(current).includes(env.FMP_API_KEY), false);
  assert.equal(compareQuarterlyRevenue(report, {...current, ticker:"OTHER"}), "CONFLICT");
  const invalidDate = { ...current.statements[0], filingDate:"2026-03-32" };
  assert.equal(compareQuarterlyRevenue(report, {...current, statements:[invalidDate]}), "UNAVAILABLE");
});

test("A request for provider evidence must retain provenance, price basis and comparison symbols", async t => {
  const valid = { ticker:"TEST", currency:"USD", bars:history("TEST").reverse(), asOf:"2026-04-13",
    source:"FMP", priceBasis:"SPLIT_ADJUSTED", benchmarkSymbol:"SPY", sectorSymbol:"XLK", benchmarkBars:[], sectorBars:[], statements:null };
  let response;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), { ticker:"TEST", sector:"", sectorSymbol:"XLK", includeStatements:true });
    return Response.json(response);
  });
  const load = () => fetchTimingMarket({ ticker:"TEST", sectorSymbol:"XLK", includeStatements:true, report:{omit:true} });
  for (const bad of [{ source:"import" }, { source:null }, { priceBasis:"RAW" }, { benchmarkSymbol:"IWM" }, {sectorSymbol:"XLI"}]) {
    response = { ...valid, ...bad };
    await assert.rejects(load(), {code:"MARKET_EVIDENCE_INVALID"});
  }
  response = valid;
  assert.deepEqual(await load(), valid);
});

test("Missing comparators are not fabricated, malformed or foreign series are rejected", async t => {
  const api = await launch(t, { bars: sym => {
    if (sym === "XLK" || sym === "SPY") return [];
    if (sym === "BAD") return [row("BAD", "2026-04-10"), row("BAD", "2026-04-10")];
    if (sym === "WRONG") return history("OTHER");
    if (sym === "LOW") return [{ ...row("LOW", "2026-04-10"), low: 13 }];
    return history(sym);
  } });
  const data = await (await api.load()).json();
  assert.deepEqual(data.sectorBars, []);
  assert.deepEqual(data.benchmarkBars, []);
  for (const ticker of ["BAD", "WRONG", "LOW"]) assert.equal((await api.load(ticker)).status, 502);
  const abroad = await launch(t, { profile: { currency: "CAD" } });
  assert.equal((await abroad.load()).status, 422);
  const missing = await launch(t, { config: { FMP_API_KEY: "" } });
  assert.equal((await missing.load()).status, 503);
  assert.equal(missing.calls.length, 0);
});

test("Sector aliases, static fallback, and private API client", async t => {
  for (const [sector, code] of [["تقنية المعلومات", "XLK"], ["الرعاية الصحية", "XLV"], ["Consumer Defensive", "XLP"],
      ["Real Estate", "XLRE"], ["Communication Services", "XLC"], ["unknown", null]]) {
    assert.equal(sectorETF(sector), code);
  }
  const original = globalThis.location, originalUrl = globalThis.FRANKLIN_BACKEND_URL;
  t.after(() => {
    if (original === undefined) delete globalThis.location;
    else globalThis.location = original;
    if (originalUrl === undefined) delete globalThis.FRANKLIN_BACKEND_URL;
    else globalThis.FRANKLIN_BACKEND_URL = originalUrl;
  });
  globalThis.location = { hostname: "aoodycom-cmyk.github.io" };
  globalThis.FRANKLIN_BACKEND_URL = "";
  assert.equal(canFetchTimingMarket(), false);
  await assert.rejects(fetchTimingMarket({ ticker: "TEST" }), { code: "BACKEND_UNAVAILABLE" });
  globalThis.FRANKLIN_BACKEND_URL = "https://server.example";
  assert.equal(canFetchTimingMarket(), true);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://server.example/api/timing-market");
    assert.equal(init.credentials, "include");
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { ticker: "TEST", sector: "Technology", sectorSymbol: null });
    return Response.json({ ticker: "TEST", currency: "USD", bars: history("TEST").reverse(),
      benchmarkBars: [], sectorBars: [], asOf: "2026-04-13" });
  });
  const got = await fetchTimingMarket({ ticker: "test", sector: "Technology", report: { private: "omit" } });
  assert.equal(got.asOf, "2026-04-13");
});
