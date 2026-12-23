import assert from "node:assert/strict";
import test from "node:test";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { once } from "node:events";
import { ALICE, BOB, PASSWORD, cloudLoopback } from "./cloudLoopback.mjs";
import { accountStorage, STATE_KEY, SESSION_KEY } from "../src/state/accountScope.js";
import {
  bootstrapCloudAccount, getCloudSession, restoreCloudToThisDevice, saveCloudState, signInCloud, signOutCloud
} from "../src/cloud/franklinCloud.js";
import { createStore } from "../src/state/store.js";

if (!isMainThread) {
  const data = new Map();
  globalThis.localStorage = {
    get length() { return data.size; },
    key: i => [...data.keys()][i] ?? null, getItem: k => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)), removeItem: k => data.delete(k)
  };
  globalThis.window = { FRANKLIN_SUPABASE_URL: workerData.url, FRANKLIN_SUPABASE_PUBLISHABLE_KEY: workerData.key };
  let store = createStore();
  parentPort.on("message", async ([action, value]) => {
    try {
      if (action === "login") {
        await signInCloud(value, PASSWORD);
        await bootstrapCloudAccount();
        store = createStore();
      } else if (action === "write") {
        store.set({ manualInputs: { ...store.state.manualInputs, notes: value } });
        await saveCloudState();
      } else if (action === "retry") await saveCloudState();
      else if (action === "logout") {
        await signOutCloud();
        parentPort.postMessage({}); return;
      } else if (action === "restore") {
        await restoreCloudToThisDevice();
        store = createStore();
      } else if (action === "refresh") {
        localStorage.setItem(SESSION_KEY, JSON.stringify({ ...getCloudSession(), expires_at: 1 }));
        await bootstrapCloudAccount();
        store = createStore();
      } else throw new Error("Unknown action");
      parentPort.postMessage({
        note: JSON.parse(accountStorage().getItem(STATE_KEY)).manualInputs.notes,
        backups: store.state.localBackupRegistry.length, owner: getCloudSession().user.email
      });
    } catch (error) { parentPort.postMessage({ error: error.message }); }
  });
} else test("F01/F10 two isolated clients over loopback HTTP resolve racing saves, restore, refresh and switch accounts", { timeout: 60_000 }, async t => {
  const server = await cloudLoopback();
  t.after(() => server.close());
  function device() {
    const worker = new Worker(new URL(import.meta.url), { workerData: { url: server.url, key: server.key } });
    t.after(() => worker.terminate());
    return async (...args) => {
      const result = once(worker, "message");
      worker.postMessage(args);
      return (await result)[0];
    };
  }
  const devices = [device(), device()];
  assert.equal((await devices[0]("login", ALICE)).note, "");
  assert.equal((await devices[0]("write", "BASE")).note, "BASE");
  assert.equal((await devices[1]("login", ALICE)).note, "BASE");
  server.raceNextTwoWrites();
  const outcomes = await Promise.all(devices.map((run, i) => run("write", "EDIT" + i)));
  const loser = outcomes.findIndex(o => o.error === "REVISION_CONFLICT");
  assert.notEqual(loser, -1);
  const winner = "EDIT" + (1 - loser);
  assert.equal(outcomes[1 - loser].note, winner);
  assert.equal(server.states.get(ALICE).revision, 2);
  assert.equal(server.states.get(ALICE).state.manualInputs.notes, winner);
  assert.deepEqual(server.writes.map(x => x.expected), [0, 1, 1]);
  assert.equal(new Set(server.writes.map(x => x.device)).size, 2);
  const retry = devices[loser];
  assert.equal((await retry("retry")).error, "REVISION_CONFLICT");
  assert.equal(server.writes.length, 3);
  const restored = await retry("restore");
  assert.equal(restored.note, winner);
  assert.ok(restored.backups > 0);
  assert.equal((await retry("refresh")).note, winner);
  assert.equal(server.refreshes, 1);
  await retry("logout");
  const fresh = await retry("login", BOB);
  assert.deepEqual(fresh, { note: "", backups: 0, owner: BOB });
  assert.equal((await retry("write", "SECOND")).note, "SECOND");
  assert.equal(server.states.get(BOB).revision, 1);
  assert.equal(server.states.get(ALICE).state.manualInputs.notes, winner);
  assert.doesNotMatch(JSON.stringify(server.states.get(BOB)), /BASE|EDIT[01]/);
});
