// Use a fresh, loopback-only server even when the rest of the suite is
// pointed at a hosted URL. No subscriber account or configured provider is used.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { ALICE, BOB, PASSWORD, cloudLoopback } from "./cloudLoopback.mjs";

const modulePath = process.env.FRANKLIN_PLAYWRIGHT_MODULE;
const playwright = await import(modulePath ? pathToFileURL(modulePath).href : "playwright");
const browserName = String(process.env.FRANKLIN_E2E_BROWSER || "chromium").toLowerCase();
const browser = await playwright[browserName].launch({
  headless: true,
  ...(browserName === "chromium" && process.env.FRANKLIN_BROWSER_EXECUTABLE ? { executablePath: process.env.FRANKLIN_BROWSER_EXECUTABLE } : {})
});
const errors = [];
let api;
try {
  api = await cloudLoopback();
  const html = await (await fetch(api.url)).text();
  const version = html.match(/window\.__FRANKLIN_BOOT_VERSION\s*=\s*version/) && html.match(/var version\s*=\s*"([^"]+)"/)?.[1];
  async function device() {
    const context = await browser.newContext({ locale: "ar-SA", serviceWorkers: "block" });
    const origin = new URL(api.url).origin;
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    // Avoid the unrelated, first-visit service worker reset while testing auth reloads.
    if (version) await context.addInitScript(v => sessionStorage.setItem("franklin-cache-reset", v), version);
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(api.url, { waitUntil: "domcontentloaded" });
    await ready(page, null);
    return page;
  }
  async function ready(page, email) {
    await page.waitForFunction(expected => {
      const user = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1"))?.user;
      return (user?.email ?? null) === expected && window.__FRANKLIN_APP_READY && window.__equityResearchStore
        && !!document.querySelector(".franklin-cloud-trigger");
    }, email);
  }
  async function panel(page) {
    // Settings delegates to this same trigger. Opening via the trigger avoids
    // autosaving a navigation change during the concurrent edits below.
    await page.locator(".franklin-cloud-trigger").evaluate(node => node.click());
    await page.locator(".franklin-cloud-backdrop [role=dialog]").waitFor();
  }
  async function login(page, email, signedOut = false) {
    if (signedOut) await page.locator("[data-cloud-login]").click();
    else await panel(page);
    await page.locator("#franklin-cloud-email").fill(email);
    await page.locator("#franklin-cloud-password").fill(PASSWORD);
    await page.locator("[data-cloud-signin]").click();
    await ready(page, email);
  }
  const edit = (page, notes) => page.evaluate(notes => {
    const store = window.__equityResearchStore;
    store.set({ manualInputs: { ...store.state.manualInputs, notes } });
  }, notes);
  const note = page => page.evaluate(() => window.__equityResearchStore.state.manualInputs.notes);
  async function settled(page, revision) {
    const handle = await page.waitForFunction(revision => {
      const user = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1")).user;
      const meta = JSON.parse(localStorage.getItem("franklinAccountV1:" + encodeURIComponent(user.id) + ":franklinCloudMetaV1"));
      if (meta?.lastError === "REVISION_CONFLICT") return "conflict";
      return meta?.revision === revision && meta.lastSyncedAt ? "synced" : null;
    }, revision);
    return handle.jsonValue();
  }

  const devices = await Promise.all([device(), device()]);
  const [one, two] = devices;
  // Either client may lose the race. Both must have an offline workspace
  // to exercise the explicit choice screen after logout.
  await Promise.all(devices.map(page => edit(page, "UNCLAIMED")));
  await login(one, ALICE);
  assert.equal(await note(one), "");
  await edit(one, "BASE");
  assert.equal(await settled(one, 1), "synced");
  await login(two, ALICE);
  assert.equal(await note(two), "BASE");
  assert.doesNotMatch(JSON.stringify(api.states.get(ALICE)), /UNCLAIMED/);

  api.raceNextTwoWrites();
  await Promise.all(devices.map((page, index) => edit(page, "EDIT" + index)));
  const results = await Promise.all(devices.map(page => settled(page, 2)));
  assert.deepEqual([...results].sort(), ["conflict", "synced"]);
  const loser = results.indexOf("conflict");
  const stale = devices[loser];
  const winner = "EDIT" + (1 - loser);
  assert.equal(api.states.get(ALICE).state.manualInputs.notes, winner);
  assert.equal(api.states.get(ALICE).revision, 2);
  assert.deepEqual(api.writes.map(write => write.expected), [0, 1, 1]);
  assert.equal(new Set(api.writes.map(write => write.device)).size, 2);
  assert.equal(await note(stale), "EDIT" + loser);

  await stale.reload({ waitUntil: "domcontentloaded" });
  await ready(stale, ALICE);
  assert.equal(await note(stale), "EDIT" + loser);
  await panel(stale);
  await stale.locator("[data-cloud-sync]").click();
  await stale.locator(".franklin-cloud-status.franklin-cloud-error").waitFor();
  assert.equal(api.writes.length, 3, "the stale retry must stop before POST");
  await stale.locator("[data-cloud-restore]").click();
  await stale.waitForFunction(expected => window.__equityResearchStore?.state.manualInputs.notes === expected, winner);
  await ready(stale, ALICE);
  assert.ok(await stale.evaluate(() => window.__equityResearchStore.state.localBackupRegistry.length > 0));

  await stale.evaluate(() => {
    const key = "franklinSupabaseSessionV1";
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), expires_at: 1 }));
  });
  await stale.reload({ waitUntil: "domcontentloaded" });
  await ready(stale, ALICE);
  assert.equal(api.refreshes, 1);
  assert.equal(await note(stale), winner);

  // Sign out with an unflushed edit. The detached store's timer must not
  // upload under the new identity. The other browser remains on Alice.
  await panel(stale);
  await edit(stale, "PRIVATE-PENDING");
  await stale.locator("[data-cloud-signout]").click();
  await stale.locator("[data-cloud-login]").waitFor();
  assert.doesNotMatch(await stale.locator("body").innerText(), /PRIVATE-PENDING|UNCLAIMED|EDIT[01]/);
  await login(stale, BOB, true);
  assert.equal(await note(stale), "");
  assert.equal(await stale.evaluate(() => window.__equityResearchStore.state.localBackupRegistry.length), 0);
  await edit(stale, "SECOND");
  assert.equal(await settled(stale, 1), "synced");
  assert.equal(api.states.get(BOB).revision, 1);
  assert.equal(api.states.get(BOB).state.manualInputs.notes, "SECOND");
  assert.doesNotMatch(JSON.stringify(api.writes.filter(write => write.user === BOB)), /PRIVATE-PENDING|UNCLAIMED|BASE|EDIT[01]/);
  assert.equal(api.states.get(ALICE).state.manualInputs.notes, winner);
  assert.equal(await note(devices[1 - loser]), winner);
  assert.deepEqual(errors, []);
  console.log(`Franklin cloud device E2E [${browserName}] two clients, two users, stale and concurrent edits: PASS`);
} finally {
  await browser.close();
  await api?.close();
}
