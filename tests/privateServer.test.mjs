import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { registerServiceWorker } from "../src/pwa.js";
import { createAppServer } from "../server.mjs";

const readSource = name => readFile(new URL("../" + name, import.meta.url), "utf8");

test("private app and recovery page permit only exact bootstrap scripts and never reuse login HTML", async t => {
  const env = {
    NODE_ENV: "production", APP_ACCESS_PASSWORD: "fixture-only", APP_SESSION_SECRET: "ephemeral-test",
    FRANKLIN_SUPABASE_URL: "https://cloud.example.invalid"
  };
  const publicDir = dirname(fileURLToPath(new URL("../index.html", import.meta.url)));
  const server = createAppServer({ env, publicDir });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = async (path, cookie = "") => {
    const response = await fetch(origin + path, { headers: { accept: "text/html", cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("vary"), "Cookie");
    return { body: await response.text(), csp: response.headers.get("content-security-policy") };
  };
  const guest = await get("/");
  assert.equal(guest.body, await readSource("login.html"));
  assert.doesNotMatch(guest.body, /data-franklin-private/);
  assert.doesNotMatch(await readSource("index.html"), /data-franklin-private/);
  assert.match(guest.csp, /script-src 'self';/);
  const login = await fetch(origin + "/api/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: env.APP_ACCESS_PASSWORD })
  });
  assert.equal(login.status, 200);
  const session = login.headers.get("set-cookie");
  assert.match(session, /HttpOnly.*Secure/);
  const cookie = session.split(";")[0];
  for (const [path, count] of [["/", 2], ["/rescue.html", 1]]) {
    const { body, csp } = await get(path, cookie);
    if (path === "/") assert.match(body, /<html data-franklin-private /);
    const hashes = Array.from(body.matchAll(/<script>([\s\S]*?)<\/script>/g), ([, source]) =>
      "'sha256-" + createHash("sha256").update(source.replace(/\r\n?/g, "\n")).digest("base64") + "'");
    assert.equal(hashes.length, count);
    assert.equal(csp.match(/script-src [^;]*/)[0], "script-src 'self' " + hashes.join(" "));
    assert.ok(csp.includes("connect-src 'self' " + env.FRANKLIN_SUPABASE_URL + ";"));
    assert.doesNotMatch(body, /\sonclick="/i);
  }
  const missing = await fetch(origin + "/missing.js", { headers: { cookie } });
  assert.equal(missing.status, 404);
  const worker = await get("/service-worker.js", cookie);
  assert.match(worker.body, /^self\.FRANKLIN_PRIVATE_SERVER = true;/);
  const logout = await fetch(origin + "/api/logout", { method: "POST", headers: { cookie } });
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.deepEqual(await get("/"), guest);
  assert.equal((await fetch(origin + "/src/main.js")).status, 401);
});

async function loadWorker(privateServer) {
  const listeners = {}, installed = [], deleted = [];
  const self = {
    location: { href: "https://site.example/app/service-worker.js" },
    FRANKLIN_PRIVATE_SERVER: privateServer, addEventListener: (name, fn) => { listeners[name] = fn; },
    skipWaiting() {}, clients: { claim() {} }
  };
  const caches = {
    open: async () => ({ addAll: urls => installed.push(...urls) }),
    keys: async () => ["other-product", "franklin-research-old"], delete: key => deleted.push(key),
    match: async url => url
  };
  runInNewContext(await readSource("service-worker.js"), {
    URL, self, caches, fetch: async () => { throw new Error("offline"); }
  });
  for (const action of ["install", "activate"]) {
    await new Promise(resolve => listeners[action]({ waitUntil: resolve }));
  }
  const request = (path, mode = "cors") => {
    let result;
    listeners.fetch({ request: { method: "GET", url: new URL(path, self.location.href).href, mode },
      respondWith: promise => { result = promise; } });
    return result;
  };
  return { installed, deleted, request };
}

test("private worker never serves protected files from Cache Storage after a session ends", async () => {
  const { installed, deleted, request } = await loadWorker(true);
  assert.deepEqual(installed, ["./offline.html", "./assets/apple-touch-icon.png"]);
  assert.deepEqual(deleted, ["franklin-research-old"]);
  for (const path of ["./", "index.html", "src/main.js", "backend-config.js", "api/session", "api/data.json"]) {
    assert.equal(request(path), undefined);
  }
  assert.equal(await request("./", "navigate"), "https://site.example/app/offline.html");
});

test("static Pages still precaches application modules and ignores other scopes, APIs and cloud traffic", async () => {
  const { installed, request } = await loadWorker(false);
  assert.ok(installed.includes("./src/main.js"));
  for (const path of ["/other/app.js", "api/research.json", "https://cloud.example.invalid/app/data.json"]) {
    assert.equal(request(path), undefined);
  }
});

test("late PWA imports register immediately, earlier ones wait for page load", () => {
  for (const readyState of ["complete", "interactive"]) {
    const calls = [];
    const window = new EventTarget();
    const navigator = { serviceWorker: { register: async (url, options) => calls.push([url, options.updateViaCache]) } };
    runInNewContext("(" + registerServiceWorker.toString() + ")()", { window, document: { readyState }, navigator });
    assert.equal(calls.length, readyState === "complete" ? 1 : 0);
    window.dispatchEvent(new Event("load"));
    window.dispatchEvent(new Event("load"));
    assert.deepEqual(calls, [["./service-worker.js", "none"]]);
  }
});
