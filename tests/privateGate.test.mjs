import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { signOutCloud } from "../src/cloud/franklinCloud.js";
import { installPrivateGate } from "../src/privateGate.js";
import { SESSION_KEY, STATE_KEY } from "../src/state/accountScope.js";

const lockKey = "franklinPrivateLockV1";
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  const original = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, original));
  const data = new Map([[STATE_KEY, "offline notes"], ["franklinAccountV1:a:" + STATE_KEY, "pending"]]);
  const redirects = [], calls = [], retry = new EventTarget();
  globalThis.localStorage = {
    getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k)
  };
  globalThis.sessionStorage = { removeItem() {} };
  globalThis.window = Object.assign(new EventTarget(), {
    __equityResearchStore: {}, FRANKLIN_SUPABASE_URL: "https://test.invalid",
    FRANKLIN_SUPABASE_PUBLISHABLE_KEY: "fixture", location: { replace: url => redirects.push(url) }
  });
  globalThis.document = Object.assign(new EventTarget(), {
    closest: selector => selector === "[data-private-lock]",
    body: { innerHTML: "workspace", replaceChildren() { this.innerHTML = ""; } },
    querySelector: selector => selector === "[data-private-retry]" ? retry : null
  });
  const api = { data, redirects, calls, retry, click: () => document.dispatchEvent(new Event("click")) };
  globalThis.fetch = async (path, options) => {
    calls.push([path, options.method]);
    if (api.offline) throw new TypeError("Offline");
    return Response.json({ ok: true });
  };
  return api;
}

test("private lock retires the workspace before logout and preserves both libraries", async t => {
  const api = fixture(t);
  api.data.set(SESSION_KEY, JSON.stringify({ user: { id: "a" }, access_token: "fixture" }));
  assert.equal(installPrivateGate(signOutCloud), true);
  let reloaded = false;
  window.addEventListener("franklin:account-change", () => { reloaded = true; }, true);
  api.click();
  assert.equal(window.__equityResearchStore, undefined);
  assert.equal(api.data.has(SESSION_KEY), false);
  assert.equal(api.data.get(lockKey), "1");
  assert.equal(reloaded, false, "the cloud logout must not race the private cookie");
  assert.deepEqual(api.redirects, []);
  await tick();
  assert.deepEqual(api.calls, [["https://test.invalid/auth/v1/logout?scope=local", "POST"], ["/api/logout", "POST"]]);
  assert.deepEqual(api.redirects, ["/login.html"]);
  assert.equal(api.data.get(STATE_KEY), "offline notes");
  assert.equal(api.data.get("franklinAccountV1:a:" + STATE_KEY), "pending");
});

test("offline-only lock fails closed and retries server logout without an account", async t => {
  const api = fixture(t);
  api.offline = true;
  installPrivateGate(signOutCloud);
  api.click();
  await tick();
  assert.deepEqual(api.redirects, []);
  assert.equal(api.data.get(lockKey), "1");
  assert.match(document.body.innerHTML, /data-private-retry/);
  assert.equal(window.__equityResearchStore, undefined);
  api.offline = false;
  api.retry.dispatchEvent(new Event("click"));
  await tick();
  assert.deepEqual(api.calls, [["/api/logout", "POST"], ["/api/logout", "POST"]]);
  assert.deepEqual(api.redirects, ["/login.html"]);
});

for (const signal of ["storage", "pageshow", "boot"]) test("lock carries across " + signal, t => {
  const api = fixture(t);
  if (signal !== "boot") installPrivateGate(signOutCloud);
  api.data.set(lockKey, "1");
  if (signal === "boot") assert.equal(installPrivateGate(signOutCloud), false);
  else window.dispatchEvent(new Event(signal));
  assert.equal(window.__equityResearchStore, undefined);
  assert.deepEqual(api.redirects, ["/login.html"]);
  assert.deepEqual(api.calls, []);
});

test("only a confirmed private login releases the lock and preserves audit fragments", async t => {
  const api = fixture(t);
  api.data.set(lockKey, "1");
  window.location.hash = "#audit=synthetic";
  let submit;
  const fields = { loginForm: { addEventListener(name, handler) { submit = handler; } }, password: { value: "fixture" }, error: {} };
  document.getElementById = key => fields[key];
  let success = false;
  const login = await readFile(new URL("../src/login.js", import.meta.url), "utf8");
  runInNewContext(login, { window, document, localStorage, fetch: async () => Response.json({ ok: success }) });
  await submit({ preventDefault() {} });
  assert.equal(api.data.has(lockKey), true);
  assert.deepEqual(api.redirects, []);
  success = true;
  await submit({ preventDefault() {} });
  assert.equal(api.data.has(lockKey), false);
  assert.deepEqual(api.redirects, ["./#audit=synthetic"]);
});
