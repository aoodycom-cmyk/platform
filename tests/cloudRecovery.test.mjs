import test from "node:test";
import assert from "node:assert/strict";
import { accountStorage, SESSION_KEY, STATE_KEY } from "../src/state/accountScope.js";
import { createStore } from "../src/state/store.js";
import {
  bindCloudSync, bootstrapCloudAccount, getCloudSession, loadCloudState, restoreCloudToThisDevice,
  saveCloudState, signInCloud, signOutCloud
} from "../src/cloud/franklinCloud.js";

const META = "franklinCloudMetaV1";
const meta = () => JSON.parse(accountStorage().getItem(META)) ?? {};
const close = () => window.dispatchEvent(new Event("franklin:workspace-closing"));
const online = () => window.dispatchEvent(new Event("online"));
function open() {
  const store = createStore();
  bindCloudSync(store);
  return notes => store.set({ manualInputs: { ...store.state.manualInputs, notes } });
}

async function fixture(t) {
  const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => { close(); Object.assign(globalThis, previous); });
  const data = new Map();
  globalThis.localStorage = {
    get length() { return data.size; },
    key(i) { return [...data.keys()][i] ?? null; },
    getItem(k) { return data.get(k) ?? null; },
    setItem(k, v) { data.set(k, String(v)); },
    removeItem(k) { data.delete(k); }
  };
  globalThis.window = Object.assign(new EventTarget(), {
    FRANKLIN_SUPABASE_URL: "https://cloud.test.invalid",
    FRANKLIN_SUPABASE_PUBLISHABLE_KEY: "local-fixture"
  });
  globalThis.document = new EventTarget();
  const api = {
    writes: [], rows: new Map(), errors: [], readCount: 0,
    async tick(ms) {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  document.addEventListener("franklin:cloud-sync-error", ({ detail }) => api.errors.push(detail));
  const login = id => Response.json({ user: { id }, access_token: id, refresh_token: id, expires_in: 3600 });
  globalThis.fetch = async (url, opts) => {
    if (url.includes("grant_type=password")) return login(JSON.parse(opts.body).email);
    if (url.includes("grant_type=refresh_token")) {
      if (api.refreshFailure) return api.refreshFailure();
      return login(JSON.parse(opts.body).refresh_token);
    }
    const owner = opts.headers.Authorization.split(" ")[1];
    if (url.includes("/logout")) {
      api.logout = { url, owner, method: opts.method };
      return Response.json({});
    }
    if (url.includes("franklin_user_state?")) {
      api.readCount++;
      if (api.offline) throw new TypeError("Failed to fetch");
      const response = Response.json(api.rows.has(owner) ? [api.rows.get(owner)] : []);
      if (api.delayRead) await api.delayRead;
      return response;
    }
    assert.ok(url.endsWith("/rpc/franklin_save_state"));
    const { p_expected_revision: revision, p_state: state, p_device_id: device_id } = JSON.parse(opts.body);
    api.writes.push([owner, revision, state.manualInputs.notes]);
    if (api.delay) await api.delay;
    if (api.status) return Response.json({ error: "server unavailable" }, { status: api.status });
    if ((api.rows.get(owner)?.revision ?? 0) !== revision) {
      return Response.json({ message: "REVISION_CONFLICT" }, { status: 409 });
    }
    api.rows.set(owner, { revision: revision + 1, state, device_id });
    if (api.loseAck) throw new TypeError("Network error");
    if (api.ack) return api.ack(api.rows.get(owner));
    return Response.json([{ revision: revision + 1 }]);
  };
  await signInCloud("a", "fixture");
  return api;
}

test("a reload during debounce resumes only the original owner's latest edit", async t => {
  const api = await fixture(t);
  const edit = open();
  edit("first");
  edit("last");
  assert.equal(meta().pending, true);
  close();
  await signOutCloud();
  assert.deepEqual(api.logout, { url: "https://cloud.test.invalid/auth/v1/logout?scope=local", owner: "a", method: "POST" });
  await signInCloud("b", "fixture");
  open();
  online();
  await api.tick(5000);
  assert.equal(api.readCount, 0);
  close();
  await signInCloud("a", "fixture");
  await bootstrapCloudAccount();
  open();
  await api.tick(1);
  assert.deepEqual(api.writes, [["a", 0, "last"]]);
  assert.equal(meta().pending, false);
  close();
  open();
  online();
  await api.tick(30000);
  assert.equal(api.writes.length, 1);
});

test("a failed network preflight retries immediately on reconnect, then backs off on 503", async t => {
  const api = await fixture(t);
  api.offline = true;
  open()("offline notes");
  await api.tick(1800);
  assert.equal(api.errors[0].retryable, true);
  assert.equal(api.writes.length, 0);
  api.offline = false;
  api.status = 503;
  online();
  await api.tick(1);
  assert.equal(api.writes.length, 1);
  api.status = 0;
  await api.tick(5000);
  assert.equal(api.writes.length, 1);
  await api.tick(1000);
  assert.equal(api.writes.length, 2);
  assert.equal(api.rows.get("a").state.manualInputs.notes, "offline notes");
  assert.equal(meta().pending, false);
  assert.equal(meta().syncStatus, "synced");
});

for (const [failure, refreshFailure] of [
  ["HTTP 503", () => Response.json({}, { status: 503 })],
  ["truncated response", () => new Response('{"access_token":')],
  ["timeout", () => { throw new DOMException("timeout", "TimeoutError"); }]
]) test(`temporary refresh failure (${failure}) preserves edits and never sends an expired token`, async t => {
  const api = await fixture(t);
  const edit = open();
  localStorage.setItem(SESSION_KEY, JSON.stringify({ ...getCloudSession(), expires_at: 1 }));
  api.refreshFailure = refreshFailure;
  edit("local");
  await api.tick(1800);
  assert.equal(getCloudSession().user.id, "a");
  assert.equal(api.readCount, 0);
  assert.equal(api.errors[0].retryable, true);
  api.refreshFailure = false;
  online();
  await api.tick(1);
  assert.deepEqual(api.writes, [["a", 0, "local"]]);
});

test("edits during a slow POST are queued behind it, not sent as a second stale save", async t => {
  const api = await fixture(t);
  const post = Promise.withResolvers();
  api.delay = post.promise;
  const edit = open();
  edit("one");
  await api.tick(1800);
  edit("two");
  await api.tick(2000);
  assert.equal(api.writes.length, 1);
  post.resolve();
  await api.tick(1);
  assert.equal(meta().pending, true);
  await api.tick(1800);
  assert.deepEqual(api.writes, [["a", 0, "one"], ["a", 1, "two"]]);
  assert.equal(meta().pending, false);
  assert.deepEqual(api.errors, []);
});

test("lost response is reconciled only for this exact state and device, without duplicate upload", async t => {
  const api = await fixture(t);
  api.loseAck = true;
  open()("unchanged");
  await api.tick(1800);
  const remote = api.rows.get("a");
  remote.state = Object.fromEntries(Object.entries(remote.state).reverse());
  api.loseAck = false;
  await api.tick(3000);
  assert.equal(meta().revision, 1);
  assert.equal(meta().pending, false);
  assert.equal(api.writes.length, 1);
});

for (const field of ["state", "device"]) test("a different " + field + " blocks retry and preserves edits until explicit restore", async t => {
  const api = await fixture(t);
  api.loseAck = true;
  open()("preserved");
  await api.tick(1800);
  const remote = api.rows.get("a");
  if (field === "state") remote.state.manualInputs.notes = "different edit";
  else remote.device_id = "another-device";
  await api.tick(3000);
  assert.equal(meta().syncStatus, "conflict");
  assert.equal(meta().revision, undefined);
  const reads = api.readCount;
  close();
  open();
  online();
  await api.tick(8000);
  assert.equal(api.readCount, reads);
  assert.equal(JSON.parse(accountStorage().getItem(STATE_KEY)).manualInputs.notes, "preserved");
  await assert.rejects(saveCloudState(), /REVISION_CONFLICT/);
  assert.equal(api.writes.length, 1);
  await restoreCloudToThisDevice();
  assert.equal(meta().pending, false);
  assert.equal(meta().syncStatus, "synced");
});


test("manual sync shares an in-flight autosave instead of racing its revision", async t => {
  const api = await fixture(t);
  const post = Promise.withResolvers();
  api.delay = post.promise;
  open()("saved once");
  await api.tick(1800);
  const manual = saveCloudState();
  await api.tick(1);
  assert.equal(api.writes.length, 1);
  post.resolve();
  assert.equal((await manual).revision, 1);
  assert.equal(meta().syncStatus, "synced");
  assert.deepEqual(api.errors, []);
});

test("restore rejects an older response than a previously observed cloud revision", async t => {
  const api = await fixture(t);
  open()("keep local");
  const raw = accountStorage().getItem(STATE_KEY);
  api.rows.set("a", { revision: 4, state: { manualInputs: { notes: "newer" } } });
  await loadCloudState();
  api.rows.set("a", { revision: 3, state: { manualInputs: { notes: "stale" } } });
  await assert.rejects(restoreCloudToThisDevice(), /REVISION_CONFLICT/);
  assert.equal(accountStorage().getItem(STATE_KEY), raw);
  assert.equal(meta().observedRevision, 4);
  assert.equal(meta().pending, true);
  assert.deepEqual(api.writes, []);
});

for (const withLocks of [true, false]) test("same-owner tabs resume the same edit without a false conflict, Web Locks " + withLocks, async t => {
  const api = await fixture(t);
  // Separate module instances model browser tabs with shared account storage.
  const other = await import("../src/cloud/franklinCloud.js?other-tab");
  if (withLocks) {
    let queue = Promise.resolve();
    window.navigator = { locks: { request(name, fn) {
      assert.equal(name, "franklin-cloud-save:a");
      return queue = queue.then(fn);
    } } };
  }
  const edit = open();
  edit("pending");
  const post = Promise.withResolvers();
  api.delay = post.promise;
  other.bindCloudSync(createStore());
  online();
  await api.tick(1);
  assert.equal(api.writes.length, withLocks ? 1 : 2);
  post.resolve();
  await api.tick(1);
  assert.equal(api.rows.get("a").revision, 1);
  assert.equal(meta().pending, false);
  assert.equal(meta().syncStatus, "synced");
  assert.deepEqual(api.errors, []);
  edit("next");
  await api.tick(1800);
  assert.equal(api.rows.get("a").revision, 2);
  assert.equal(api.rows.get("a").state.manualInputs.notes, "next");
});

test("a delayed preflight in another tab cannot undo an exact acknowledgement", async t => {
  const api = await fixture(t);
  const other = await import("../src/cloud/franklinCloud.js?other-tab");
  open()("same edit");
  const delayed = Promise.withResolvers();
  api.delayRead = delayed.promise;
  const pending = other.saveCloudState();
  await api.tick(1);
  api.delayRead = null;
  await saveCloudState();
  delayed.resolve();
  assert.equal((await pending).revision, 1);
  assert.equal(meta().syncStatus, "synced");
  assert.equal(api.writes.length, 1);
});

test("a truncated successful RPC receipt is verified with one read, never a second write", async t => {
  const api = await fixture(t);
  api.ack = () => new Response('[{"revision":');
  open()("persisted");
  await api.tick(1800);
  assert.equal(api.readCount, 2);
  assert.equal(meta().revision, 1);
  assert.equal(meta().pending, false);
  assert.deepEqual(api.errors, []);
  await api.tick(60_000);
  assert.equal(api.writes.length, 1);
});

for (const field of ["state", "device", "revision", "invalid"]) test("missing receipt cannot acknowledge unrelated " + field, async t => {
  const api = await fixture(t);
  api.ack = remote => {
    if (field === "state") remote.state.manualInputs.notes = "different edit";
    if (field === "device") remote.device_id = "another-device";
    if (field === "revision") remote.revision++;
    if (field === "invalid") remote.state = null;
    return new Response("");
  };
  open()("original");
  await api.tick(1800);
  assert.equal(meta().revision, undefined);
  assert.equal(meta().pending, true);
  assert.equal(meta().lastError, field === "invalid" ? "INVALID_CLOUD_STATE" : "REVISION_CONFLICT");
  assert.equal(api.errors[0].retryable, false);
  await api.tick(60_000);
  assert.equal(api.writes.length, 1);
  assert.equal(api.readCount, 2);
  assert.equal(JSON.parse(accountStorage().getItem(STATE_KEY)).manualInputs.notes, "original");
});

test("cloud signout retires the local session now and lets the host await revocation before reload", async t => {
  await fixture(t);
  let release, beforeReload;
  globalThis.fetch = async url => {
    assert.ok(url.endsWith("/auth/v1/logout?scope=local"));
    await new Promise(resolve => { release = resolve; });
    return new Response(null, { status: 204 });
  };
  window.addEventListener("franklin:account-change", event => { beforeReload = event.detail?.beforeReload; });
  const done = signOutCloud();
  assert.equal(getCloudSession(), null);
  assert.ok(beforeReload instanceof Promise);
  let settled = false;
  beforeReload.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  release();
  await done;
  assert.equal(settled, true);
});
