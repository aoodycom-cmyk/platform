import { ENTRY_POLICY, earningsHold, lastCompletedSession } from "./engine.js";

// Device-local observations, never part of the original report or a cloud export.
// One paper observation per breakout, independent of later recommendations.
const PREFIX = "franklinEntryJournalV1:";
const LIMIT = 100;
const HORIZON = 126;
const STATUSES = new Set(["blocked", "missing", "stale", "review", "watch", "prepare", "ready", "extended", "invalidated", "expired"]);
const OUTCOMES = ["pending", "missed", "open", "failed", "completed", "unknown"];
const ny = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function clock(instant) {
  const parts = Object.fromEntries(ny.formatToParts(instant).map(p => [p.type, p.value]));
  return { day: [parts.year, parts.month, parts.day].join("-"), time: parts.hour + parts.minute };
}
function symbol(value) {
  const s = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(s) ? s : "";
}
function date(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value ? value : null;
}
const positive = v => Number.isFinite(v) && v > 0;
const amount = v => positive(v) ? v : null;
const text = value => typeof value === "string" ? value.slice(0, 360) : "";

function scope() {
  if (globalThis.window?.__FRANKLIN_AUDIT_MODE?.readOnly) return null;
  const session = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1") || "null");
  if (session && !session.user?.id) return null;
  return PREFIX + encodeURIComponent(session?.user?.id || "local") + ":";
}

function load(ticker) {
  const name = symbol(ticker);
  if (!name) return null;
  try {
    const prefix = scope();
    if (!prefix) return null;
    const key = prefix + name;
    const raw = localStorage.getItem(key);
    const saved = raw ? JSON.parse(raw) : { enabled: false, events: [] };
    if (!Array.isArray(saved?.events) || !saved.events.every(e =>
      STATUSES.has(e?.status) && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))
      && (!e.cancelAt || (typeof e.cancelAt === "string" && Number.isFinite(Date.parse(e.cancelAt))))
      && (!e.outcome || OUTCOMES.includes(e.outcome.status)))) return null;
    return { key, raw, enabled: saved.enabled === true, events: saved.events.slice(0, LIMIT) };
  } catch { return null; }
}

function save({ key, raw, enabled, events }) {
  try {
    const next = JSON.stringify({ enabled, events: events.slice(0, LIMIT) });
    if (next === raw) return true;
    if (localStorage.getItem(key) !== raw) return false; // Another tab updated it.
    localStorage.setItem(key, next);
    return true;
  } catch { return false; }
}

export function clearJournal(ticker) {
  try {
    const prefix = scope();
    if (!prefix) return false;
    if (ticker !== undefined) {
      if (!symbol(ticker)) return false;
      localStorage.removeItem(prefix + symbol(ticker));
    } else {
      for (let i = localStorage.length - 1; i >= 0; --i) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) localStorage.removeItem(key);
      }
    }
    return true;
  } catch { return false; }
}

export function getJournal(ticker) { return load(ticker)?.events || []; }
export function alertsEnabled(ticker) { return load(ticker)?.enabled === true; }
export function setAlerts(ticker, enabled) {
  const book = load(ticker);
  if (!book) return false;
  book.enabled = enabled === true;
  if (!book.enabled) for (const e of book.events) e.unread = false;
  return save(book);
}
export function markRead(ticker) {
  const book = load(ticker);
  if (!book) return false;
  for (const e of book.events) e.unread = false;
  return save(book);
}

// Use the SPY sessions as the trading calendar. Do not silently substitute a
// later available opening for a missing opening or use an unfinished session.
function sessionMap(bars, now) {
  if (!Array.isArray(bars)) return null;
  const map = new Map();
  for (const b of bars) {
    if (!date(b?.date) || map.has(b.date)) return null;
    if (b.date > now.day || (b.date === now.day && now.time < "1600")) continue;
    map.set(b.date, b);
  }
  return map;
}

function outcomeFor(event, stock, benchmark, sessionDays, previousSession) {
  const unknown = { status: "unknown" };
  const anchor = event.technicalAsOf;
  const original = stock.get(anchor);
  if (!original || !benchmark.has(anchor) || !benchmark.has(event.triggerDate) || !positive(event.anchorClose) ||
      Math.abs(original.close / event.anchorClose - 1) > 0.0001 ||
      !positive(original.close) || !positive(event.entryLow) || !positive(event.entryHigh) ||
      !positive(event.invalidation) || event.invalidation >= event.entryLow || event.entryLow > event.entryHigh) return unknown;
  const seen = clock(new Date(event.at));
  // A signal first seen after the open cannot claim that morning's fill.
  const eligible = d => d > anchor && (d > seen.day || (d === seen.day && seen.time < "0930"));
  const days = sessionDays.filter(eligible).slice(0, HORIZON);
  if (!days.length) return event.outcome;
  // Detect a missing date even if both series omit the same trading day.
  const entryDate = days[0];
  const untilOpen = sessionDays.filter(d => d > event.triggerDate && d <= entryDate);
  let previous = event.triggerDate;
  for (const day of untilOpen) {
    if (previousSession(day) !== previous) return unknown;
    previous = day;
  }
  const fill = stock.get(entryDate)?.open;
  const spyOpen = benchmark.get(entryDate)?.open;
  if (!positive(fill) || !positive(spyOpen)) return unknown;
  // Evaluate the calendar known at the signal, not the time of the next app
  // visit. An earnings date learned after a fill cannot revise that fill.
  if (earningsHold(event.nextEarningsDate, entryDate)) return { status: "missed", cause: "earnings" };
  if (event.cancelAt && !eligibleBeforeCancel(entryDate, event.cancelAt)) return { status: "missed", cause: "cancelled" };
  if (fill <= event.entryLow || fill > event.entryHigh) return { status: "missed", cause: "outside", entryDate, opening: fill };
  if (untilOpen.length > ENTRY_POLICY.sessions) return { status: "missed", cause: "expired" };
  let exitAtOpen = false;
  for (let i = 0; i < days.length; ++i) {
    const d = days[i];
    if (i && previousSession(d) !== days[i - 1]) return unknown;
    const field = exitAtOpen ? "open" : "close";
    const last = stock.get(d)?.[field];
    const spy = benchmark.get(d)?.[field];
    if (!positive(last) || !positive(spy)) return unknown;
    if (exitAtOpen || i + 1 === days.length) {
      const status = exitAtOpen ? "failed" : i + 1 === HORIZON ? "completed" : "open";
      const returnPct = 100 * (last / fill - 1);
      const spyPct = 100 * (spy / spyOpen - 1);
      if (!Number.isFinite(returnPct) || !Number.isFinite(spyPct)) return unknown;
      return {
        status, entryDate, fill, sessions: i + 1, asOf: d,
        exitDate: status === "open" ? null : d, returnPct, spyPct, excessPct: returnPct - spyPct,
        exitPending: status === "open" && last < event.invalidation
      };
    }
    exitAtOpen = last < event.invalidation;
  }
  return unknown;
}
function eligibleBeforeCancel(day, cancelled) {
  const c = clock(new Date(cancelled));
  return day < c.day || (day === c.day && c.time >= "0930");
}

export function recordEvent({ report, entry, market, now = new Date() } = {}) {
  const ticker = symbol(report?.company?.ticker);
  if (!ticker || ["DEMO", "FQC"].includes(ticker) || !STATUSES.has(entry?.status)) return null;
  const time = new Date(now);
  if (!Number.isFinite(time.getTime())) return null;
  const book = load(ticker);
  if (!book) return null;
  const latest = book.events[0];
  if (latest && Date.parse(latest.at) > time.getTime()) return null;
  const nowNY = clock(time);
  const same = symbol(market?.ticker) === ticker && market?.currency === "USD" && market?.adjusted !== false;
  const stock = same && sessionMap(market.bars, nowNY);
  const benchmark = same && sessionMap(market.benchmarkBars, nowNY);
  const days = benchmark ? [...benchmark.keys()].sort() : [];
  const calendar = new Map();
  const previousSession = d => {
    if (!calendar.has(d)) calendar.set(d, lastCompletedSession(d + "T12:00:00Z"));
    return calendar.get(d);
  };
  const at = time.toISOString();
  for (const e of book.events) {
    if (!e.outcome || !["pending", "open", "unknown"].includes(e.outcome.status)) continue;
    if (e.outcome.status === "pending" && !e.cancelAt && entry.status !== "ready" &&
        !["missing", "stale"].includes(entry.status)) e.cancelAt = at;
    if (stock?.size && days.length && (!e.outcome.asOf || days.at(-1) >= e.outcome.asOf)) {
      e.outcome = outcomeFor(e, stock, benchmark, days, previousSession);
    }
  }

  const triggerDate = date(entry.triggerDate);
  const technicalAsOf = date(entry.technicalAsOf);
  const action = text(entry.action);
  const status = entry.status;
  const isNew = !latest || latest.status !== status || latest.action !== action ||
    (status === "ready" && latest.triggerDate !== triggerDate);
  let added = null;
  if (isNew) {
    const anchorClose = amount(stock && stock.get(technicalAsOf)?.close);
    const track = status === "ready" && !book.events.some(e => e.outcome && e.triggerDate === triggerDate);
    const canTrack = anchorClose && triggerDate && technicalAsOf && triggerDate <= technicalAsOf &&
      benchmark?.has(technicalAsOf) && benchmark.has(triggerDate);
    added = {
      at, status, action, triggerDate, technicalAsOf, anchorClose,
      analysisDate: date(report.analysisDate), asOf: date(entry.asOf), price: amount(entry.price),
      nextEarningsDate: date(entry.nextEarningsDate),
      entryLow: amount(entry.entryLow), entryHigh: amount(entry.entryHigh), invalidation: amount(entry.invalidation),
      reason: text(entry.reason), reasonEn: text(entry.reasonEn),
      unread: Boolean(latest && book.enabled),
      outcome: track ? { status: canTrack ? "pending" : "unknown" } : null
    };
    book.events.unshift(added);
  }
  return save(book) ? added : null;
}

export function getStats(ticker) {
  const events = getJournal(ticker);
  const results = events.map(e => e.outcome).filter(Boolean);
  const closed = results.filter(o => o.status === "failed" || o.status === "completed");
  const mean = key => closed.length && closed.every(o => Number.isFinite(o[key]))
    ? closed.reduce((sum, o) => sum + o[key], 0) / closed.length : null;
  return {
    total: events.length, ready: results.length, unread: events.filter(e => e.unread).length,
    ...Object.fromEntries(OUTCOMES.map(s => [s, results.filter(o => o.status === s).length])),
    averagePct: mean("returnPct"), averageExcessPct: mean("excessPct")
  };
}
