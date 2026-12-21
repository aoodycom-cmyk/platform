import test from "node:test";
import assert from "node:assert/strict";
import { parseMarketFiles, importTemplate } from "../src/timing/import.js";

const opt = { ticker: "AAPL", sectorSymbol: "XLK", now: new Date("2026-12-21T15:00:00Z"), ar: false };
const bar = { date: "2026-12-18", open: 23, high: 26, low: 20, close: 25, volume: 2000 };
const row = Object.values(bar).join(",");
const header = "Date,Open,High,Low,Close,Volume\r\n";
const file = (name, data) => new File([data], name);
const stock = (symbol = "AAPL", values = row) => file(symbol + ".csv", header + values);
const market = { ticker: "AAPL", currency: "USD", bars: [bar], benchmarkSymbol: "SPY", sectorSymbol: "XLK",
  sectorBars: [bar], benchmarkBars: [bar], asOf: bar.date };
const imported = (fields = {}) => file("combined.json", JSON.stringify({ ...market, ...fields }));
const expectCode = (items, code, options = opt) => assert.rejects(parseMarketFiles(items, options), error =>
  error.code === "IMPORT_" + code && !!error.userMessage && !error.message.includes("<"));

test("Sort real OHLCV fields from symbol-named CSV files and support partial imports without inventing data", async () => {
  const first = stock("aapl", row + "\n" + row.replace("12-18", "12-17"));
  const data = await parseMarketFiles([stock("spy"), first, stock("XLK")], opt);
  assert.deepEqual(data.bars, [{ ...bar, date: "2026-12-17" }, bar]);
  assert.deepEqual(data.sectorBars, [bar]);
  assert.deepEqual(data.benchmarkBars, [bar]);
  assert.equal(data.source, "import");
  assert.equal(data.asOf, bar.date);
  const minimal = await parseMarketFiles([stock()], { ...opt, sectorSymbol: null });
  assert.deepEqual(minimal.sectorBars, []);
  assert.deepEqual(minimal.benchmarkBars, []);
  assert.equal(minimal.sectorSymbol, null);
});

test("A combined file allows explicit symbols, UTF-8 BOM, quoted values or JSON, never embedded markup", async () => {
  const template = importTemplate(opt.ticker, opt.sectorSymbol);
  assert.equal(template, "Symbol," + header);
  const combined = "\ufeff" + template + ["AAPL", "XLK", "SPY"].map(s => '"' + s + '",' + row).join("\r\n");
  const result = await parseMarketFiles([file("history.csv", combined)], opt);
  const json = await parseMarketFiles([imported({ source: "<img>", quote: { value: 1000 },
    bars: [{ ...bar, extra: "discard" }], priceBasis: "SPLIT_ADJUSTED" })], { ...opt, sectorSymbol: null });
  assert.deepEqual(result, json);
  assert.equal(json.quote, undefined);
  assert.deepEqual(json.bars, [bar]);
  assert.equal(json.source, "import");
  assert.equal(json.sectorSymbol, "XLK");
});

test("Reject ambiguous data, mislabelled securities, currency mismatches and duplicate bars across files", async () => {
  await expectCode([stock("NVDA")], "TICKER");
  await expectCode([stock(), stock()], "DUPLICATE");
  await expectCode([stock("SPY")], "MISSING");
  await expectCode([stock(), imported()], "FILES");
  await expectCode([imported({ ticker: "MSFT" })], "TICKER");
  await expectCode([imported({ benchmarkSymbol: "QQQ" })], "TICKER");
  await expectCode([imported({ sectorSymbol: "XLV" })], "TICKER");
  await expectCode([imported({ sectorSymbol: null })], "TICKER");
  await expectCode([imported({ sectorBars: [{ ...bar, ticker: "SPY" }] })], "TICKER");
  await expectCode([imported({ currency: "EUR" })], "CURRENCY");
  await expectCode([imported({ adjusted: false })], "CURRENCY");
  await expectCode([imported({ priceBasis: "RAW" })], "CURRENCY");
  await expectCode([imported({ asOf: "2026-12-17" })], "DATE");
  await expectCode([imported({ sectorBars: [bar, bar] })], "DUPLICATE");
  await expectCode([imported({ benchmarkBars: {} })], "JSON");
});

test("Reject invalid or unfinished US sessions, bad OHLCV, formulas and malformed files", async () => {
  for (const date of ["2026-12-21", "2026-12-22", "2026-12-19", "2026-02-30", "2026-07-03", "12/18/2026"]) {
    await expectCode([stock("AAPL", row.replace(bar.date, date))], "DATE");
  }
  for (const bad of [{ open: "23" }, { close: null }, { low: 24 }, { high: 24 }, { volume: 0 }, { volume: -1 }]) {
    await expectCode([imported({ bars: [{ ...bar, ...bad }] })], "BAR");
  }
  await expectCode([file("aapl.csv", header.replace("Volume", "Close") + row)], "CSV");
  await expectCode([stock("AAPL", row.replace("23", "=20+3"))], "BAR");
  await expectCode([stock("AAPL", row + ",9")], "CSV");
  await expectCode([stock("AAPL", "")], "MISSING");
  await expectCode([file("prices.json", "{bad}")], "JSON");
  await expectCode([file("prices.csv", "Symbol," + header + "<script>," + row)], "TICKER");
});

test("Limit size before any file reads and localize failures", async () => {
  let read = false;
  const large = { name: "AAPL.csv", size: 2 * 1024 * 1024, text() { read = true; } };
  await expectCode([large, large], "SIZE");
  assert.equal(read, false);
  await assert.rejects(parseMarketFiles([], { ...opt, ar: true }), /اختر/);
  await assert.rejects(parseMarketFiles([], opt), /Choose/);
});
