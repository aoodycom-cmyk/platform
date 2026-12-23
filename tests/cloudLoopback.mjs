// Isolated HTTP fixture for the two-device tests. The app uses its regular
// fetch/auth/REST paths. No project URL, credentials or external services.
import { cloudPostgres } from "./cloudPostgres.mjs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const ALICE = "alpha@example.invalid";
export const BOB = "beta@example.invalid";
export const PASSWORD = "fictional-test-only";

export async function cloudLoopback() {
  const accounts = new Map([ALICE, BOB].map(email => [email, { email, id: randomUUID() }]));
  const database = process.env.FRANKLIN_TEST_POSTGRES === "1" ? await cloudPostgres(accounts) : null;
  const grants = new Map();
  const states = new Map();
  const writes = [];
  const key = randomUUID();
  let pair;
  let refreshes = 0;
  function issue(user) {
    const session = { user, access_token: randomUUID(), refresh_token: randomUUID(), expires_in: 3600 };
    grants.set(session.access_token, session);
    return session;
  }
  async function handle(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = url.pathname;
    function reply(status, value, type = "application/json") {
      response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      response.end(type === "application/json" ? JSON.stringify(value) : value);
    }
    if (path === "/backend-config.js") {
      return reply(200, `window.FRANKLIN_SUPABASE_URL = location.origin; window.FRANKLIN_SUPABASE_PUBLISHABLE_KEY = "${key}";`, "application/javascript");
    }
    if (!path.startsWith("/auth/") && !path.startsWith("/rest/")) {
      // Serve deployment copies only, blocking config, arbitrary filesystem paths and proxies.
      const file = path === "/" ? "index.html" : path.slice(1);
      const type = { ".js":"application/javascript", ".css":"text/css", ".html":"text/html; charset=utf-8",
        ".png":"image/png", ".svg":"image/svg+xml", ".webmanifest":"application/manifest+json" }[extname(file)];
      if (!type || !/^(?:index\.html|manifest\.webmanifest|styles[\w-]*\.css|(?:src|assets)\/[\w./-]+)$/.test(file)
          || file.includes("..")) return reply(404, {});
      const bytes = await readFile(new URL("../public/" + file, import.meta.url)).catch(() => null);
      return bytes ? reply(200, bytes, type) : reply(404, {});
    }
    if (request.headers.apikey !== key) return reply(401, { error: "AUTH_REQUIRED" });
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (path === "/auth/v1/token" && request.method === "POST") {
      if (url.searchParams.get("grant_type") === "refresh_token") {
        const old = [...grants.values()].find(session => session.refresh_token === body.refresh_token);
        if (!old) return reply(401, { error: "AUTH_REQUIRED" });
        grants.delete(old.access_token);
        refreshes++;
        return reply(200, issue(old.user));
      }
      const user = accounts.get(body.email);
      return user && body.password === PASSWORD ? reply(200, issue(user)) : reply(401, { error: "AUTH_REQUIRED" });
    }
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    const session = grants.get(token);
    if (!session) return reply(401, { error: "AUTH_REQUIRED" });
    const user = session.user.email;
    if (path === "/auth/v1/logout") {
      grants.delete(token);
      return reply(200, {});
    }
    if (path === "/rest/v1/franklin_audit_sessions" && request.method === "GET") return reply(200, []);
    if (path === "/rest/v1/franklin_user_state" && request.method === "GET") {
      const row = database ? await database.read(session.user.id) : states.get(user);
      return reply(200, row ? [row] : []);
    }
    if (path !== "/rest/v1/rpc/franklin_save_state" || request.method !== "POST") return reply(404, {});
    if (!body.p_state || typeof body.p_state !== "object" || Array.isArray(body.p_state)) return reply(400, { error: "STATE_MUST_BE_OBJECT" });
    if (pair) {
      const wait = pair;
      if (++wait.count === 2) { pair = null; clearTimeout(wait.timer); wait.resolve(true); }
      if (!(await wait.promise)) return reply(500, { error: "SECOND_WRITE_TIMEOUT" });
    }
    // CI invokes the real save RPC. The fast local test mirrors that contract
    // in memory when Docker isn't selected. The session determines the owner.
    const revision = states.get(user)?.revision ?? 0;
    const expected = body.p_expected_revision;
    const result = database
      ? await database.save(session.user.id, body)
      : revision === expected ? { revision: revision + 1, updated_at: new Date().toISOString() } : null;
    writes.push({ user, expected, accepted: !!result, device: body.p_device_id, state: body.p_state });
    if (!result) return reply(409, { code: "40001", message: "REVISION_CONFLICT" });
    const row = database ? await database.read(session.user.id)
      : { state: body.p_state, device_id: body.p_device_id, ...result };
    states.set(user, row);
    return reply(200, [result]);
  }
  const server = createServer((req, res) => handle(req, res).catch(error => {
    console.error("Cloud test backend:", error.message);
    res.writeHead(500); res.end(JSON.stringify({ error: error.message }));
  }));
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  } catch (error) {
    await database?.close();
    throw error;
  }
  return {
    url: "http://127.0.0.1:" + server.address().port + "/",
    accounts, states, writes, key,
    get refreshes() { return refreshes; },
    // Block the first writer until both clients have completed preflight.
    raceNextTwoWrites() {
      const gate = { count: 0, ...Promise.withResolvers() };
      gate.timer = setTimeout(() => { pair = null; gate.resolve(false); }, 10_000);
      pair = gate;
    },
    async close() {
      clearTimeout(pair?.timer);
      pair?.resolve(false);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await database?.close();
    }
  };
}
