// The original, unscoped database belongs to the offline workspace only.
// Account sessions never inherit it. Transfer requires an explicit backup import.
export const SESSION_KEY = "franklinSupabaseSessionV1";
export const STATE_KEY = "equityResearchV4State";

export function storedSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

export function accountId(session = storedSession()) {
  return typeof session?.user?.id === "string" ? session.user.id.trim() : "";
}

// The namespace survives reauthentication. The login ID does not, so a pending
// task cannot cross a logout/login boundary, even for the same user.
export function accountStorage(storage = globalThis.localStorage) {
  const session = storedSession();
  const owner = accountId(session);
  const login = session?.franklinLogin;
  const prefix = owner ? "franklinAccountV1:" + encodeURIComponent(owner) + ":" : "";
  function current() {
    const live = storedSession();
    return accountId(live) === owner && live?.franklinLogin === login;
  }
  function assertCurrent() {
    if (current()) return;
    const error = new Error("ACCOUNT_CHANGED");
    error.code = "FRANKLIN_ACCOUNT_CHANGED";
    throw error;
  }
  function scoped(key) {
    assertCurrent();
    return prefix + key;
  }
  return {
    owner, current, assertCurrent,
    get length() { assertCurrent(); return storage.length; },
    key(index) {
      assertCurrent();
      const name = storage.key(index);
      if (!name?.startsWith(prefix)) return null;
      if (!prefix && name.startsWith("franklinAccountV1:")) return null;
      return name.slice(prefix.length);
    },
    getItem(key) { return storage.getItem(scoped(key)); },
    setItem(key, value) { storage.setItem(scoped(key), value); },
    removeItem(key) { storage.removeItem(scoped(key)); }
  };
}
