import test from "node:test";
import assert from "node:assert/strict";
import {
  bootstrapCloudAccount, ensureCloudSession, getCloudSession, initializeCloudFromLocal,
  loadCloudState, restoreCloudToThisDevice, saveCloudState, showOfflineChoice, signInCloud, signOutCloud
} from "../src/cloud/franklinCloud.js";
import { accountStorage, SESSION_KEY, STATE_KEY } from "../src/state/accountScope.js";
import { createStore } from "../src/state/store.js";
import { createLocalStateBackup, findLocalFranklinBackups } from "../src/state/migration.js";

const META = "franklinCloudMetaV1";
const state = ticker => ({
  stateSchemaVersion: 2,
  watchList: [{ ticker }],
  externalAnalyses: { [ticker]: [{ id: "report-" + ticker, analysisOrigin: "external_chatgpt", company: { ticker } }] }
});
function install(t) {
  const map = new Map();
  const previous = { fetch: globalThis.fetch, localStorage: globalThis.localStorage, window: globalThis.window };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.localStorage = {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(key) { return map.get(key) ?? null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); }
  };
  globalThis.window = { FRANKLIN_SUPABASE_URL: "https://example.invalid", FRANKLIN_SUPABASE_PUBLISHABLE_KEY: "test" };
  const api = { writes: [], read: () => [], refresh: () => { throw new Error("expired"); } };
  globalThis.fetch = async (url, options) => {
    if (url.includes("grant_type=password")) {
      const user = JSON.parse(options.body).email;
      return Response.json({ user: { id: user }, access_token: user, refresh_token: user, expires_in: 3600 });
    }
    if (url.includes("grant_type=refresh_token")) return api.refresh();
    if (url.endsWith("/logout?scope=local")) return Response.json({});
    if (url.includes("franklin_user_state?")) return Response.json(await api.read());
    if (url.endsWith("/rpc/franklin_save_state")) {
      const body = JSON.parse(options.body);
      api.writes.push({ ...body, bearer: options.headers.Authorization });
      return Response.json([{ revision: body.p_expected_revision + 1 }]);
    }
    throw new Error("Unexpected request");
  };
  return api;
}

test("F01 profiles keep research and local backups separate, including offline and renewed sessions", async t => {
  const api = install(t);
  const guest = JSON.stringify(state("OFFLINE"));
  localStorage.setItem(STATE_KEY, guest);
  createLocalStateBackup(localStorage, guest);
  await signInCloud("user-a", "test");
  assert.equal((await initializeCloudFromLocal()).mode, "empty-account");
  const a = createStore();
  assert.deepEqual(a.state.watchList, []);
  assert.deepEqual(a.state.localBackupRegistry, []);
  a.set(state("FIRST"));
  const storageA = accountStorage();
  const snapshotA = storageA.getItem(STATE_KEY);
  const keyA = createLocalStateBackup(storageA, snapshotA);
  assert.equal(findLocalFranklinBackups(storageA).length, 1);
  await signOutCloud();
  assert.equal(localStorage.getItem(STATE_KEY), guest);
  assert.equal(localStorage.getItem(SESSION_KEY), null);
  assert.throws(() => a.set({ notice: "stale" }), /ACCOUNT_CHANGED/);
  await signInCloud("user-b", "test");
  await initializeCloudFromLocal();
  const b = createStore();
  assert.deepEqual(b.state.externalAnalyses, {});
  assert.equal(b.state.localBackupRegistry.length, 0);
  b.previewLocalBackupRestore(keyA);
  assert.equal(b.state.restorePreview.valid, false);
  await assert.rejects(saveCloudState(JSON.parse(snapshotA)), /SNAPSHOT_NOT_CURRENT/);
  assert.equal(api.writes.length, 0);
  b.set(state("SECOND"));
  await saveCloudState();
  assert.equal(api.writes.length, 1);
  assert.equal(api.writes[0].bearer, "Bearer user-b");
  assert.deepEqual(Object.keys(api.writes[0].p_state.externalAnalyses), ["SECOND"]);
  assert.doesNotMatch(JSON.stringify(api.writes), /FIRST|OFFLINE/);
  await signInCloud("user-a", "test");
  assert.throws(() => a.set({ notice: "stale" }), /ACCOUNT_CHANGED/);
  assert.equal(accountStorage().getItem(STATE_KEY), snapshotA);
  assert.equal(createStore().state.watchList[0].ticker, "FIRST");
});

test("F01 pending preflight never posts after switching accounts", async t => {
  const api = install(t);
  await signInCloud("user-a", "test");
  accountStorage().setItem(STATE_KEY, JSON.stringify(state("FIRST")));
  const start = Promise.withResolvers(), pending = Promise.withResolvers();
  api.read = () => { start.resolve(); return pending.promise; };
  const save = saveCloudState();
  await start.promise;
  await signInCloud("user-b", "test");
  pending.resolve([]);
  await assert.rejects(save, /ACCOUNT_CHANGED/);
  assert.equal(api.writes.length, 0);
  assert.equal(accountStorage().getItem(META), null);
});

test("F01 old refresh cannot resurrect a signed-out user or expire the new account", async t => {
  const api = install(t);
  await signInCloud("user-a", "test");
  const old = getCloudSession();
  localStorage.setItem(SESSION_KEY, JSON.stringify({ ...old, expires_at: 1 }));
  const pending = Promise.withResolvers();
  api.refresh = () => pending.promise;
  const refresh = ensureCloudSession();
  await signOutCloud();
  await signInCloud("user-b", "test");
  pending.resolve(Response.json({ ...old, expires_in: 3600 }));
  assert.equal(await refresh, null);
  assert.equal(getCloudSession().user.id, "user-b");
});

test("F10 reading remote 8 never advances local base 7, even with equal report counts", async t => {
  const api = install(t);
  await signInCloud("user-a", "test");
  const scope = accountStorage();
  api.read = () => [{ revision: 7, state: state("BASE") }];
  await bootstrapCloudAccount();
  assert.equal(JSON.parse(scope.getItem(META)).revision, 7);
  scope.setItem(STATE_KEY, JSON.stringify(state("LOCAL")));
  api.read = () => [{ revision: 8, state: state("REMOTE") }];
  await loadCloudState();
  await assert.rejects(saveCloudState(), /REVISION_CONFLICT/);
  await assert.rejects(saveCloudState(undefined, { allowDestructiveOverwrite: true }), /REVISION_CONFLICT/);
  assert.equal(api.writes.length, 0);
  assert.equal(JSON.parse(scope.getItem(META)).revision, 7);
  assert.equal(JSON.parse(scope.getItem(META)).observedRevision, 8);
  assert.ok(JSON.parse(scope.getItem(STATE_KEY)).externalAnalyses.LOCAL);
  await restoreCloudToThisDevice();
  assert.equal(JSON.parse(scope.getItem(META)).revision, 8);
  assert.ok(JSON.parse(scope.getItem(STATE_KEY)).externalAnalyses.REMOTE);
  assert.equal(findLocalFranklinBackups(scope).length, 1);
  await saveCloudState();
  assert.equal(api.writes[0].p_expected_revision, 8);
  assert.equal(JSON.parse(scope.getItem(META)).revision, 9);
});

test("F10 restore never overwrites a local edit made while waiting", async t => {
  const api = install(t);
  await signInCloud("user-a", "test");
  const scope = accountStorage();
  const pending = Promise.withResolvers();
  api.read = () => pending.promise;
  const restore = restoreCloudToThisDevice();
  const local = JSON.stringify(state("UNSYNCED"));
  scope.setItem(STATE_KEY, local);
  pending.resolve([{ revision: 13, state: state("REMOTE") }]);
  await assert.rejects(restore, /LOCAL_STATE_CHANGED/);
  assert.equal(scope.getItem(STATE_KEY), local);
  assert.equal(JSON.parse(scope.getItem(META)).revision, undefined);
});

test("F01 logout asks before opening unclaimed device data and never uploads it", async t => {
  const api = install(t);
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  globalThis.document = { getElementById: () => ({}) };
  const callbacks = {};
  const root = { querySelector: selector => ({ addEventListener: (_, callback) => { callbacks[selector] = callback; } }) };
  localStorage.setItem(STATE_KEY, JSON.stringify(state("UNCLAIMED")));
  await signInCloud("user-a", "test");
  await signOutCloud();
  assert.equal(showOfflineChoice(root), true);
  assert.doesNotMatch(root.innerHTML, /UNCLAIMED/);
  let reloads = 0;
  window.location = { reload() { reloads++; } };
  callbacks["[data-open-offline]"]();
  assert.equal(reloads, 1);
  assert.equal(showOfflineChoice(root), false);
  assert.equal(createStore().state.watchList[0].ticker, "UNCLAIMED");
  assert.equal(api.writes.length, 0);
});

test("F10 another tab editing during preflight cancels the stale upload", async t => {
  const api = install(t);
  await signInCloud("user-a", "test");
  const scope = accountStorage();
  scope.setItem(STATE_KEY, JSON.stringify(state("BEFORE")));
  const start = Promise.withResolvers(), pending = Promise.withResolvers();
  api.read = () => { start.resolve(); return pending.promise; };
  const save = saveCloudState();
  await start.promise;
  scope.setItem(STATE_KEY, JSON.stringify(state("AFTER")));
  pending.resolve([]);
  await assert.rejects(save, /LOCAL_STATE_CHANGED/);
  assert.equal(api.writes.length, 0);
  assert.ok(JSON.parse(scope.getItem(STATE_KEY)).externalAnalyses.AFTER);
});
