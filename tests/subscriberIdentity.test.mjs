import assert from "node:assert/strict";
import test from "node:test";
import { createSubscriberResolver } from "../billing/supabaseIdentity.mjs";

const url = "https://abcdefghijklmnopqrst.supabase.co";
const key = "sb_publishable_offline_test";
const user = {
  id: "be913204-a2de-401b-9513-45ceb0f76a1e",
  email_confirmed_at: "2020-06-01T00:00:00Z",
  is_anonymous: false
};
const request = { headers: { authorization: "Bearer local.fixture.token" } };
const resolver = (fetchImpl) => createSubscriberResolver({ url, key, fetchImpl });

test("subscriber identity uses only the configured Auth origin and the verified account on every request", async () => {
  for (const origin of [url, "http://127.0.0.1:54321"]) {
    let calls = 0;
    const resolve = createSubscriberResolver({ url: origin + "/", key, async fetchImpl(endpoint, init) {
      assert.equal(endpoint, origin + "/auth/v1/user");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.credentials, "omit");
      assert.ok(init.signal instanceof AbortSignal);
      assert.deepEqual(init.headers, { apikey: key, Authorization: request.headers.authorization, Accept: "application/json" });
      calls++;
      return calls === 1 ? Response.json(user) : Response.json(user, { status: 401 });
    } });
    const incoming = {
      headers: { ...request.headers, host: "other.invalid", "x-owner": "other", cookie: "owner=other", apikey: "other" },
      rawHeaders: ["Authorization", request.headers.authorization, "Host", "other.invalid"],
      url: "/api/subscription?owner=other", body: { owner: "other", id: "other" }
    };
    assert.equal(await resolve(incoming), user.id);
    assert.equal(await resolve(incoming), null);
    assert.equal(calls, 2);
  }
});

test("subscriber identity rejects unsupported origins and non-publishable keys at setup", () => {
  const reject = (config) => assert.throws(() => createSubscriberResolver({
    url, key, fetchImpl: assert.fail, ...config
  }), /SUBSCRIBER_AUTH_CONFIG_REQUIRED/);
  for (const invalid of [
    undefined, "https://supabase.co", "https://other.invalid", url + ".other.invalid",
    url + ":1234", url + "/auth", url + "?owner=x", url + "#x", url.replace("//", "//x@"),
    url.replace("https:", "http:"), "http://localhost:54321", "http://127.0.0.1:54322", "http://127.0.0.1:54321/other"
  ]) reject({ url: invalid });
  for (const invalid of [undefined, "", "sb_secret_fixture", "legacy.anon.jwt", "sb_publishable_", key + "\n"]) {
    reject({ key: invalid });
  }
});

test("missing, duplicate and malformed authorization headers never reach Auth", async () => {
  let calls = 0;
  const resolve = resolver(async () => { calls++; return Response.json(user); });
  for (const authorization of [
    undefined, ["Bearer a"], "Basic a", "Bearer ", "Bearer a,b", "Bearer a Bearer b",
    "Bearer a\r\nb", "Bearer  token", "Bearer " + "x".repeat(8192)
  ]) assert.equal(await resolve({ headers: { authorization } }), null);
  assert.equal(await resolve({ headers: { ...request.headers, Authorization: "Bearer another" } }), null);
  assert.equal(await resolve({ ...request, headersDistinct: { authorization: ["Bearer a", "Bearer b"] } }), null);
  assert.equal(await resolve({ ...request, rawHeaders: ["Authorization", "Bearer different"] }), null);
  assert.equal(await resolve({ ...request, rawHeaders: ["Authorization", request.headers.authorization, "authorization", "Bearer another"] }), null);
  assert.equal(calls, 0);
});

test("only confirmed non-anonymous Supabase users with valid IDs can own a subscription", async () => {
  for (const patch of [
    { id: "other" }, { id: null }, { id: "00000000-0000-0000-0000-000000000000" },
    { is_anonymous: true }, { is_anonymous: undefined }, { email_confirmed_at: null },
    { email_confirmed_at: "invalid" }, { email_confirmed_at: "2999-01-01T00:00:00Z" }
  ]) assert.equal(await resolver(async () => Response.json({ ...user, ...patch }))(request), null);
  const phone = { ...user, email_confirmed_at: null, phone_confirmed_at: user.email_confirmed_at };
  assert.equal(await resolver(async () => Response.json(phone))(request), user.id);
  for (const status of [400, 401, 403, 422]) {
    assert.equal(await resolver(async () => Response.json(user, { status }))(request), null);
  }
});

test("redirects, malformed replies and outages fail closed without disclosing provider details", async () => {
  for (const fetchImpl of [
    async () => { throw new Error(request.headers.authorization); },
    async () => new Response("malformed"),
    async () => ({ status: 200, redirected: true, json: async () => user }),
    ...[302, 429, 500, 503].map(status => async () => Response.json(user, { status }))
  ]) await assert.rejects(resolver(fetchImpl)(request), { message: "SUBSCRIBER_AUTH_UNAVAILABLE" });
});
