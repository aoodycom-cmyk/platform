// Price observations are not financial report fields. Store them separately so
// a long series cannot fill the localStorage budget for reports and backups.
const cache = new Map();
const pending = new Map();
const available = new Set();
let db;
function scope() {
  try {
    if (globalThis.window?.__FRANKLIN_AUDIT_MODE?.readOnly) return null;
    const session = JSON.parse(localStorage.getItem("franklinSupabaseSessionV1") || "null");
    if (session && !session.user?.id) return null;
    return encodeURIComponent(session?.user?.id || "local") + ":";
  } catch { return "session:"; }
}
export function marketKey(ticker) {
  const account = scope();
  return account && /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(ticker) ? account + ticker : null;
}
function database() {
  if (!db) db = new Promise((resolve, reject) => {
    const request = indexedDB.open("franklin-daily-market-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("history");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(new Error("Market storage unavailable"));
  });
  return db;
}
async function run(mode, fn) {
  const connection = await database();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction("history", mode);
    const request = fn(tx.objectStore("history"));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
export function cachedMarket(ticker) { return cache.get(marketKey(ticker)) || null; }
export function hydrated(ticker) { return available.has(marketKey(ticker)); }
export async function loadMarket(ticker) {
  const key = marketKey(ticker);
  if (!key || available.has(key)) return false;
  if (pending.has(key)) return pending.get(key);
  const operation = run("readonly", store => store.get(key)).then(data => {
    if (!data || data.ticker !== ticker || data.currency !== "USD" ||
        !Array.isArray(data.bars) || available.has(key)) return false;
    cache.set(key, data);
    return true;
  }).catch(() => false).finally(() => { available.add(key); pending.delete(key); });
  pending.set(key, operation);
  return operation;
}
export async function saveMarket(data) {
  const key = marketKey(data.ticker);
  if (!key) return false;
  available.add(key);
  cache.set(key, data);
  try {
    await run("readwrite", s => s.put(data, key));
    return true;
  } catch { return false; }
}
export async function clearMarket(ticker) {
  const prefix = scope();
  const key = ticker && marketKey(ticker);
  if (!prefix || (ticker && !key)) return;
  for (const id of [...cache.keys(), ...pending.keys()]) {
    if (key ? key === id : id.startsWith(prefix)) { cache.delete(id); available.add(id); }
  }
  try {
    await run("readwrite", s => s.delete(key || IDBKeyRange.bound(prefix, prefix + "\uffff")));
  } catch { /* Private browsing may not support on-device storage. */ }
}
