const projectOrigin = /^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/;
const localOrigin = /^http:\/\/127\.0\.0\.1:54321\/?$/;
const userId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// IncomingMessage.headers can discard a duplicate Authorization header.
function accessToken(request) {
  const headers = Object.entries(request?.headers || {}).filter(([name]) => name.toLowerCase() === "authorization");
  if (headers.length !== 1 || typeof headers[0][1] !== "string") return null;
  const value = headers[0][1];
  if (value.length > 8192) return null;
  const distinct = request.headersDistinct?.authorization;
  if (distinct !== undefined && (!Array.isArray(distinct) || distinct.length !== 1 || distinct[0] !== value)) return null;
  if (Array.isArray(request.rawHeaders)) {
    const raw = request.rawHeaders;
    let found = false;
    for (let i = 0; i < raw.length; i += 2) {
      if (String(raw[i]).toLowerCase() !== "authorization") continue;
      if (found || raw[i + 1] !== value) return null;
      found = true;
    }
    if (!found) return null;
  }
  return /^Bearer ([a-zA-Z0-9._~+\/-]+=*)$/i.exec(value)?.[1] || null;
}

function confirmedAt(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Date.parse(value) <= Date.now();
}

// Opt-in server adapter. Only Supabase Auth identifies the ledger owner.
export function createSubscriberResolver({ url, key, fetchImpl = globalThis.fetch } = {}) {
  if (typeof url !== "string" || !(projectOrigin.test(url) || localOrigin.test(url)) ||
      typeof key !== "string" || !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key) || typeof fetchImpl !== "function") {
    throw new Error("SUBSCRIBER_AUTH_CONFIG_REQUIRED");
  }
  const endpoint = new URL("/auth/v1/user", url).href;
  return async function resolveSubscriber(request) {
    const token = accessToken(request);
    if (!token) return null;
    let user;
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { apikey: key, Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(5000)
      });
      if (response.redirected || (response.url && response.url !== endpoint)) throw new Error();
      if ([400, 401, 403, 422].includes(response.status)) return null;
      if (response.status !== 200) throw new Error();
      user = await response.json();
    } catch {
      // The caller maps this to a generic 503. Never propagate tokens or provider error bodies.
      throw new Error("SUBSCRIBER_AUTH_UNAVAILABLE");
    }
    if (user?.is_anonymous !== false || typeof user.id !== "string" || !userId.test(user.id)) return null;
    if (!confirmedAt(user.email_confirmed_at) && !confirmedAt(user.phone_confirmed_at)) return null;
    return user.id.toLowerCase();
  };
}
