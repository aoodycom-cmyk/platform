// Run via CI in a new, unlinked local Supabase project. Exercise the private
// server, browser CSP, GoTrue, PostgREST and database policies in one journey.
// Nothing in this test can select a hosted Supabase instance or an existing user.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, webkit } from "playwright";
import { DatabaseSync } from "node:sqlite";
import { subscriptionLedger } from "../billing/subscriptions.mjs";
import { createSubscriberResolver } from "../billing/supabaseIdentity.mjs";
import { createAppServer } from "../server.mjs";

const local = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { encoding: "utf8" }));
assert.match(local.API_URL, /^http:\/\/(127\.0\.0\.1|localhost):54321\/?$/);
const key = local.PUBLISHABLE_KEY;
assert.ok(key);
const temp = await mkdtemp(path.join(tmpdir(), "franklin-devices-"));
const publicDir = path.join(temp, "public");
const gate = randomBytes(24).toString("hex");
const password = randomBytes(18).toString("hex") + "Aa!2";
const alice = randomUUID() + "@example.com", bob = randomUUID() + "@example.com";
const servers = [], browsers = [], errors = [];
const authResponses = new Map();
const db = new DatabaseSync(":memory:");
const events = new Map();
const ledger = subscriptionLedger({
  db, provider: { readEvent: async id => events.get(id) },
  plan: { id: "sandbox", currency: "SAR", priceMinor: 5000 }
});
let appOrigin, cloudOrigin, tls, stage;
const step = value => { stage = value; console.log("Private cloud check | " + value); };

async function listen(handler) {
  const server = https.createServer(tls, handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "https://127.0.0.1:" + server.address().port;
}

// TLS termination for the local-only Supabase gateway. Forward CORS preflights
// and responses as-is. No mocked API payloads, privileged keys or remote hosts.
function gateway(req, res) {
  if (!/^\/(auth|rest)\/v1\//.test(req.url) || req.headers.origin !== appOrigin) {
    res.writeHead(403).end();
    return;
  }
  const upstream = http.request({
    hostname: "127.0.0.1", port: 54321, path: req.url, method: req.method,
    headers: { ...req.headers, host: "127.0.0.1:54321" }
  }, response => {
    if (req.method === "POST" && req.url.startsWith("/auth/v1/")) authResponses.set(req.url, response.statusCode);
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
}

// A navigation may replace the frame before Playwright sees a keepalive
// response. Observe the actual Auth server response at the local gateway.
async function authSucceeded(endpoint) {
  for (let n = 0; n < 100 && !authResponses.has(endpoint); n++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const status = authResponses.get(endpoint);
  assert.ok(status >= 200 && status < 300, "Supabase Auth did not confirm " + endpoint);
}
async function subscription(page, includeToken = true) {
  return page.evaluate(async include => {
    const session = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1"));
    const headers = include ? { Authorization: "Bearer " + session.access_token } : {};
    const result = await fetch("/api/subscription", { headers, cache: "no-store" });
    if (!result.ok) return [result.status];
    const { active, invoices } = await result.json();
    return [result.status, active, invoices.map(item => item.id)];
  }, includeToken);
}

async function ready(page, email) {
  await page.waitForFunction(expected => {
    const user = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1"))?.user;
    return (user?.email ?? null) === expected && window.__FRANKLIN_APP_READY &&
      window.__FRANKLIN_BOOT_VERSION && window.__equityResearchStore &&
      !!document.querySelector(".franklin-cloud-trigger");
  }, email);
}

async function device(engine, viewport) {
  const browser = await engine.launch();
  browsers.push(browser);
  const context = await browser.newContext({ locale: "ar-SA", viewport, ignoreHTTPSErrors: true, serviceWorkers: "block" });
  await context.route("**/*", route => [appOrigin, cloudOrigin].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => errors.push(error.name));
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === cloudOrigin && response.status() >= 400) {
      console.log("Local API", response.status(), url.pathname);
    }
  });
  await page.goto(appOrigin + "/");
  assert.equal(await page.locator("#loginForm").count(), 1);
  assert.equal(await page.evaluate(async () => (await fetch("/src/main.js")).status), 401);
  await page.locator("#password").fill(gate);
  await page.locator("#loginForm button").click();
  await ready(page, null);
  assert.ok((await context.cookies()).some(cookie => cookie.name === "franklin_research_session" && cookie.secure && cookie.httpOnly));
  await edit(page, "OFFLINE-ONLY");
  return page;
}

async function panel(page) {
  await page.locator(".franklin-cloud-trigger").evaluate(node => node.click());
  await page.locator(".franklin-cloud-backdrop [role=dialog]").waitFor();
}
async function authenticate(page, email, action, signedOut = false) {
  if (signedOut) await page.locator("[data-cloud-login]").click();
  else await panel(page);
  await page.locator("#franklin-cloud-email").fill(email);
  await page.locator("#franklin-cloud-password").fill(password);
  await page.locator("[data-cloud-" + action + "]").click();
  await ready(page, email);
}
async function edit(page, notes) {
  await page.evaluate(notes => {
    const store = window.__equityResearchStore;
    store.set({ manualInputs: { ...store.state.manualInputs, notes } });
  }, notes);
}
const note = page => page.evaluate(() => window.__equityResearchStore.state.manualInputs.notes);
async function waitForMeta(page, state, revision) {
  await page.waitForFunction(({ state, revision }) => {
    const user = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1"))?.user;
    if (!user) return false;
    const meta = JSON.parse(localStorage.getItem("franklinAccountV1:" + encodeURIComponent(user.id) + ":franklinCloudMetaV1"));
    return meta?.syncStatus === state && meta.revision === revision && (state !== "synced" || !meta.pending);
  }, { state, revision });
}
async function verifyRemote(page, expected, revision) {
  const result = await page.evaluate(async () => {
    const session = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1"));
    const response = await fetch(window.FRANKLIN_SUPABASE_URL + "/rest/v1/franklin_user_state?select=user_id,state,revision", {
      cache: "no-store",
      headers: { apikey: window.FRANKLIN_SUPABASE_PUBLISHABLE_KEY, Authorization: "Bearer " + session.access_token }
    });
    const rows = await response.json();
    return rows.map(row => [row.user_id === session.user.id, row.state.manualInputs.notes, row.revision]);
  });
  assert.deepEqual(result, [[true, expected, revision]]);
}

try {
  step("isolated TLS and private access");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", "key.pem", "-out", "cert.pem", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { cwd: temp, stdio: "ignore" });
  tls = { key: await readFile(path.join(temp, "key.pem")), cert: await readFile(path.join(temp, "cert.pem")) };
  cloudOrigin = await listen(gateway);
  await cp(new URL("../public/", import.meta.url), publicDir, { recursive: true });
  const configPath = path.join(publicDir, "backend-config.js");
  const config = (await readFile(configPath, "utf8"))
    .replace(/^window\.FRANKLIN_SUPABASE_URL = .*;$/m, () => "window.FRANKLIN_SUPABASE_URL = " + JSON.stringify(cloudOrigin) + ";")
    .replace(/^window\.FRANKLIN_SUPABASE_PUBLISHABLE_KEY = .*;$/m, () => "window.FRANKLIN_SUPABASE_PUBLISHABLE_KEY = " + JSON.stringify(key) + ";");
  assert.ok(!config.includes("supabase.co") && config.includes(cloudOrigin) && config.includes(key));
  await writeFile(configPath, config);
  const env = { NODE_ENV: "production", APP_ACCESS_PASSWORD: gate, APP_SESSION_SECRET: randomBytes(40).toString("hex"),
    FRANKLIN_SUPABASE_URL: cloudOrigin };
  env.FRANKLIN_REQUIRE_SUBSCRIPTION = "true";
  const resolveSubscriber = createSubscriberResolver({ url: "http://127.0.0.1:54321", key });
  const [handle] = createAppServer({ env, publicDir, resolveSubscriber, subscriptionLedger: ledger }).listeners("request");
  appOrigin = await listen((req, res) => {
    req.headers["x-forwarded-proto"] = "https";
    return handle(req, res);
  });
  const one = await device(chromium, { width: 1280, height: 850 });
  const two = await device(webkit, { width: 390, height: 844 });
  step("signup and first save in Chromium");
  await authenticate(one, alice, "signup");
  assert.equal(await note(one), "");
  await edit(one, "FIRST");
  await waitForMeta(one, "synced", 1);
  await verifyRemote(one, "FIRST", 1);
  step("server-verified subscriber identity with in-memory payment fixture");
  assert.deepEqual(await subscription(one, false), [401]);
  assert.deepEqual(await subscription(one), [200, false, []]);
  const owner = await one.evaluate(() => JSON.parse(localStorage.getItem("franklinSupabaseSessionV1")).user.id);
  ledger.bind({ owner, subscriptionId: "local-plan" });
  const paid = { owner, kind: "paid", id: "e1", planId: "sandbox", subscriptionId: "local-plan",
    invoice: "local-invoice", payment: "fixture", sequence: 1, currency: "SAR", amount: 5000,
    starts: Date.now() - 1000, ends: Date.now() + 3600000 };
  events.set(paid.id, paid);
  await ledger.reconcile(paid.id);
  assert.deepEqual(await subscription(one), [200, true, ["local-invoice"]]);
  step("restore on WebKit and save after connection loss");
  await authenticate(two, alice, "signin");
  assert.equal(await note(two), "FIRST");
  const outage = cloudOrigin + "/rest/**";
  await two.route(outage, route => route.abort("internetdisconnected"));
  await edit(two, "RETRY");
  await waitForMeta(two, "error", 1);
  await two.unroute(outage);
  await waitForMeta(two, "synced", 2);
  await verifyRemote(two, "RETRY", 2);
  step("offline queue persists across WebKit reload");
  await edit(two, "SECOND");
  await waitForMeta(two, "pending", 2);
  await two.reload();
  await ready(two, alice);
  assert.equal(await note(two), "SECOND");
  await waitForMeta(two, "synced", 3);
  await verifyRemote(two, "SECOND", 3);
  step("stale edit, explicit restore and local backup");
  await edit(one, "STALE");
  await waitForMeta(one, "conflict", 1);
  assert.equal(await note(one), "STALE");
  await verifyRemote(one, "SECOND", 3);
  await panel(one);
  await one.locator("[data-cloud-restore]").click();
  await one.waitForFunction(() => window.__equityResearchStore?.state.manualInputs.notes === "SECOND");
  await ready(one, alice);
  assert.ok(await one.evaluate(() => window.__equityResearchStore.state.localBackupRegistry.length > 0));
  step("sign out one device, isolate second user and refresh first user");
  await panel(one);
  authResponses.delete("/auth/v1/logout?scope=local");
  await one.locator("[data-cloud-signout]").click();
  await one.locator("[data-cloud-login]").waitFor();
  await authSucceeded("/auth/v1/logout?scope=local");
  await authenticate(one, bob, "signup", true);
  assert.equal(await note(one), "");
  await edit(one, "BOB");
  await waitForMeta(one, "synced", 1);
  await verifyRemote(one, "BOB", 1);
  await two.evaluate(() => {
    const key = "franklinSupabaseSessionV1";
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), expires_at: 1 }));
  });
  assert.deepEqual(await subscription(one), [200, false, []]);
  authResponses.delete("/auth/v1/token?grant_type=refresh_token");
  await two.reload();
  await ready(two, alice);
  await authSucceeded("/auth/v1/token?grant_type=refresh_token");
  await verifyRemote(two, "SECOND", 3);
  assert.deepEqual(await subscription(two), [200, true, ["local-invoice"]]);
  events.set("e2", { ...paid, id: "e2", kind: "refunded", sequence: 2 });
  await ledger.reconcile("e2");
  assert.deepEqual(await subscription(two), [200, false, ["local-invoice"]]);

  step("lock every tab on one device and retain the other session");
  const sibling = await one.context().newPage();
  await sibling.goto(appOrigin);
  await ready(sibling, bob);
  await panel(one);
  await one.locator("[data-private-lock]").click();
  for (const page of [one, sibling]) {
    await page.locator("#loginForm").waitFor({ timeout: 12000 });
    assert.equal(await page.evaluate(() => localStorage.getItem("franklinSupabaseSessionV1")), null);
    assert.equal(await page.evaluate(async () => (await (await fetch("/api/session")).json()).authenticated), false);
  }
  assert.equal(await two.evaluate(async () => (await (await fetch("/api/session")).json()).authenticated), true);
  await one.locator("#password").fill(gate);
  await one.locator("#loginForm button").click();
  await one.locator("[data-cloud-login]").waitFor();
  await authenticate(one, bob, "signin", true);
  assert.equal(await note(one), "BOB");
  assert.deepEqual(errors, []);
  step("PASS | private Chromium + WebKit, Supabase Auth + REST + PostgreSQL");
} catch (error) {
  console.error("Failed stage:", stage);
  throw error;
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()));
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  db.close();
  await rm(temp, { recursive: true, force: true });
}
