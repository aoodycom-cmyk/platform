import { accountId, accountStorage, SESSION_KEY, STATE_KEY, storedSession } from "../state/accountScope.js";
import {
  createLocalStateBackup,
  migrateFranklinState,
  shouldBlockCloudPush,
  summarizeFranklinState,
  validateRestoredCandidate
} from "../state/migration.js";

const OFFLINE_GATE = "franklinChooseOfflineWorkspaceV1";
const META_KEY = "franklinCloudMetaV1";
const DEVICE_KEY = "franklinCloudDeviceIdV1";
const AUDIT_DEFAULT_HOURS = 24;

function config() {
  const url = String(window.FRANKLIN_SUPABASE_URL || "").replace(/\/$/, "");
  const key = String(window.FRANKLIN_SUPABASE_PUBLISHABLE_KEY || "");
  if (!url || !key) throw new Error("FRANKLIN_CLOUD_NOT_CONFIGURED");
  return { url, key };
}

function parseJson(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function apiError(payload, fallback, status) {
  const error = new Error(payload?.msg || payload?.message || payload?.error_description || payload?.error || fallback);
  error.status = status;
  error.temporary = fallback === "INVALID_AUTH_RESPONSE" || [408, 425, 429].includes(status) || status >= 500;
  return error;
}

function transient(error) {
  return error?.temporary || error?.name === "TimeoutError" || error?.name === "AbortError" ||
    (error instanceof TypeError && /network|fetch|load failed|offline|terminat/i.test(error.message));
}

let authAttempt = 0;
function saveSession(session, beforeReload) {
  if (session && globalThis.window?.__FRANKLIN_PRIVATE_LOCKED) throw new Error("ACCOUNT_CHANGED");
  const before = getCloudSession();
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
  } else {
    if (!accountId(session) || !session.access_token) throw new Error("AUTH_REQUIRED");
    if (localStorage.getItem(STATE_KEY) !== null) localStorage.setItem(OFFLINE_GATE, "1");
    const expiresAt = session.expires_at || (Math.floor(Date.now() / 1000) + Number(session.expires_in || 3600));
    localStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, expires_at: expiresAt }));
  }
  if (accountId(before) !== accountId(session) || before?.franklinLogin !== session?.franklinLogin) {
    globalThis.window?.dispatchEvent?.(beforeReload
      ? new CustomEvent("franklin:account-change", { detail: { beforeReload } })
      : new Event("franklin:account-change"));
  }
}

export function getCloudSession() {
  return storedSession();
}

function requireOwner(scope) {
  scope.assertCurrent();
  if (!scope.owner || globalThis.window?.__FRANKLIN_AUDIT_MODE?.readOnly) throw new Error("AUTH_REQUIRED");
}

function saveMeta(scope, patch) {
  const next = { ...getMeta(scope), ...patch };
  scope.setItem(META_KEY, JSON.stringify(next));
  return next;
}

function getMeta(scope) {
  return parseJson(scope.getItem(META_KEY), {}) || {};
}

function deviceId(scope) {
  let value = scope.getItem(DEVICE_KEY);
  if (value) return value;
  value = crypto.randomUUID();
  scope.setItem(DEVICE_KEY, value);
  return value;
}

function localSnapshot(scope) {
  requireOwner(scope);
  const raw = scope.getItem(STATE_KEY);
  const state = raw === null ? {} : parseJson(raw);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("INVALID_LOCAL_STATE");
  return migrateFranklinState(state).state;
}

async function authRequest(path, body, signal) {
  const { url, key } = config();
  const response = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json", Accept: "application/json" },
    signal,
    body: JSON.stringify(body)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw apiError(payload, `AUTH_${response.status}`, response.status);
  if (!payload || typeof payload !== "object") throw apiError(null, "INVALID_AUTH_RESPONSE");
  return payload;
}

async function authenticate(path, email, password) {
  const attempt = ++authAttempt;
  const scope = accountStorage();
  const payload = await authRequest(path, {
    email: String(email || "").trim(),
    password: String(password || "")
  });
  scope.assertCurrent();
  if (attempt !== authAttempt) throw new Error("ACCOUNT_CHANGED");
  if (payload.access_token) saveSession({ ...payload, franklinLogin: crypto.randomUUID() });
  else if (path !== "/auth/v1/signup") throw new Error("AUTH_REQUIRED");
  return payload;
}

export function signUpCloud(email, password) {
  return authenticate("/auth/v1/signup", email, password);
}

export function signInCloud(email, password) {
  return authenticate("/auth/v1/token?grant_type=password", email, password);
}

let refreshing;
export async function refreshCloudSession() {
  const scope = accountStorage();
  const current = getCloudSession();
  if (!current?.refresh_token || !scope.owner) return null;
  if (refreshing?.scope.current()) return refreshing.promise;
  const task = { scope };
  task.promise = (async () => {
    const payload = await authRequest("/auth/v1/token?grant_type=refresh_token", { refresh_token: current.refresh_token }, globalThis.AbortSignal?.timeout?.(3500));
    scope.assertCurrent();
    if (getCloudSession()?.refresh_token !== current.refresh_token) return getCloudSession();
    if (!payload.access_token) throw apiError(null, "INVALID_AUTH_RESPONSE");
    if (payload.user && accountId(payload) !== scope.owner) throw new Error("AUTH_REQUIRED");
    saveSession({ ...current, ...payload, expires_at: payload.expires_at, franklinLogin: current.franklinLogin });
    return getCloudSession();
  })().finally(() => { if (refreshing === task) refreshing = undefined; });
  refreshing = task;
  return task.promise;
}

export async function ensureCloudSession() {
  const session = getCloudSession();
  if (!session) return null;
  if (!session.access_token || !accountId(session)) {
    saveSession(null);
    return null;
  }
  if (Number(session.expires_at) * 1000 - Date.now() >= 90_000) return session;
  const scope = accountStorage();
  try {
    const refreshed = await refreshCloudSession();
    if (refreshed && scope.current()) return refreshed;
  } catch (error) {
    // No server rejection was received. Preserve the session for retry, but
    // never use the expired access token to authorize a request.
    if (scope.current() && ![400, 401, 403].includes(error?.status) && error?.message !== "AUTH_REQUIRED") throw error;
  }
  if (scope.current() && session.access_token === getCloudSession()?.access_token) saveSession(null);
  return null;
}

async function revokeLocalSession(session) {
  if (!session?.access_token) return;
  const { url, key } = config();
  await fetch(`${url}/auth/v1/logout?scope=local`, {
    method: "POST", keepalive: true, signal: globalThis.AbortSignal?.timeout?.(4000),
    headers: { apikey: key, Authorization: `Bearer ${session.access_token}` }
  });
}

export async function signOutCloud() {
  ++authAttempt;
  // Start revocation before dispatching a potentially navigating event.
  // Retire credentials and the workspace synchronously, even when offline.
  const revocation = revokeLocalSession(getCloudSession()).catch(() => {});
  saveSession(null, revocation);
  await revocation;
}

async function authedFetch(path, options = {}, scope = accountStorage()) {
  requireOwner(scope);
  const session = await ensureCloudSession();
  requireOwner(scope);
  if (!session?.access_token || accountId(session) !== scope.owner) throw new Error("AUTH_REQUIRED");
  const { url, key } = config();
  const response = await fetch(`${url}${path}`, {
    signal: globalThis.AbortSignal?.timeout?.(25_000),
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${session.access_token}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  requireOwner(scope);
  const payload = text ? parseJson(text, { message: text }) : null;
  if (!response.ok) throw apiError(payload, `CLOUD_${response.status}`, response.status);
  return payload;
}

export async function loadCloudState(scope = accountStorage(), options = {}) {
  const rows = await authedFetch("/rest/v1/franklin_user_state?select=state,revision,updated_at,device_id&limit=1", { cache: "no-store", ...options }, scope);
  requireOwner(scope);
  if (!Array.isArray(rows) || rows.length > 1) throw new Error("INVALID_CLOUD_STATE");
  const row = rows[0] ?? null;
  if (row && (!row.state || typeof row.state !== "object" || Array.isArray(row.state)
      || !Number.isSafeInteger(row.revision) || row.revision < 1)) throw new Error("INVALID_CLOUD_STATE");
  // A delayed or cached read must never roll back a revision already seen.
  const meta = getMeta(scope);
  if ((row?.revision ?? 0) < Math.max(meta.revision ?? 0, meta.observedRevision ?? 0)) throw new Error("REVISION_CONFLICT");
  // Observing another device's revision is never acknowledgement of a local edit.
  saveMeta(scope, { observedRevision: row?.revision ?? 0, lastRemoteUpdatedAt: row?.updated_at ?? null });
  return row;
}

// PostgreSQL jsonb can reorder object keys. A retry after a lost response
// may acknowledge an identical write from this device, never a similar one.
function sameJson(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && sameJson(left[key], right[key]));
}

function confirmSave(scope, row, raw) {
  const pending = scope.getItem(STATE_KEY) !== raw;
  saveMeta(scope, {
    revision: row.revision,
    lastSyncedAt: new Date().toISOString(),
    lastRemoteUpdatedAt: row.updated_at || null,
    lastError: null,
    syncStatus: pending ? "pending" : "synced",
    pending
  });
  return row;
}

let saving;
export async function saveCloudState(snapshot, options = {}) {
  const scope = accountStorage();
  const raw = scope.getItem(STATE_KEY);
  const candidate = localSnapshot(scope);
  if (snapshot !== undefined && JSON.stringify(migrateFranklinState(snapshot).state) !== JSON.stringify(candidate)) {
    throw new Error("SNAPSHOT_NOT_CURRENT");
  }
  // A manual sync while autosaving the same edit should share the RPC.
  if (saving?.scope.current()) {
    if (saving.raw === raw && saving.overwrite === Boolean(options.allowDestructiveOverwrite)) return saving.promise;
    throw new Error("LOCAL_STATE_CHANGED");
  }
  const task = { scope, raw, overwrite: Boolean(options.allowDestructiveOverwrite) };
  // Capture the revision before queuing. A second tab resuming this same
  // edit must acknowledge the first tab's write, not increment it again.
  const expectedRevision = getMeta(scope).revision ?? 0;
  const upload = () => uploadState(scope, raw, candidate, options, expectedRevision);
  const locks = globalThis.window?.navigator?.locks;
  task.promise = (locks?.request ? locks.request("franklin-cloud-save:" + scope.owner, upload) : upload())
    .finally(() => { if (saving === task) saving = undefined; });
  saving = task;
  return task.promise;
}

async function uploadState(scope, raw, candidate, options, expectedRevision) {
  function confirmExactCopy(remote) {
    const revision = getMeta(scope).revision ?? 0;
    if (remote?.revision !== expectedRevision + 1 || !remote.device_id ||
        remote.device_id !== scope.getItem(DEVICE_KEY) ||
        (revision !== expectedRevision && revision !== remote.revision) ||
        !sameJson(JSON.parse(JSON.stringify(candidate)), remote.state)) {
      throw new Error("REVISION_CONFLICT");
    }
    if (scope.getItem(STATE_KEY) !== raw) throw new Error("LOCAL_STATE_CHANGED");
    return confirmSave(scope, { revision: remote.revision, updated_at: remote.updated_at }, raw);
  }

  try {
    requireOwner(scope);
    if (scope.getItem(STATE_KEY) !== raw) throw new Error("LOCAL_STATE_CHANGED");
    let remote;
    try {
      remote = await loadCloudState(scope);
    } catch (error) {
      // A sibling tab may have advanced local metadata while this GET was
      // in flight. Never confirm the stale response itself.
      if (error?.message !== "REVISION_CONFLICT" || getMeta(scope).revision !== expectedRevision + 1) throw error;
      return confirmExactCopy(await loadCloudState(scope));
    }
    requireOwner(scope);
    if ((remote?.revision ?? 0) !== expectedRevision) return confirmExactCopy(remote);
    if (!options.allowDestructiveOverwrite && remote) {
      const guard = shouldBlockCloudPush(candidate, migrateFranklinState(remote.state).state);
      if (guard.blocked) {
        const error = new Error(guard.reason);
        error.details = guard;
        throw error;
      }
    }
    if (scope.getItem(STATE_KEY) !== raw) throw new Error("LOCAL_STATE_CHANGED");
    let result;
    try {
      result = await authedFetch("/rest/v1/rpc/franklin_save_state", {
        method: "POST",
        body: JSON.stringify({
          p_expected_revision: expectedRevision,
          p_state: candidate,
          p_device_id: deviceId(scope)
        })
      }, scope);
    } catch (error) {
      // On browsers without Web Locks, two tabs can reach the same RPC.
      // Only an exact same-device copy can resolve a rejected revision.
      if (!String(error?.message).includes("REVISION_CONFLICT")) throw error;
      return confirmExactCopy(await loadCloudState(scope));
    }
    requireOwner(scope);
    const row = Array.isArray(result) ? result[0] : result;
    if (row?.revision == null) {
      // A truncated successful response is inconclusive. Re-read once,
      // never issue a second write based on an unreadable acknowledgement.
      const latest = await loadCloudState(scope);
      if ((latest?.revision ?? 0) === expectedRevision) throw new Error("INVALID_CLOUD_ACK");
      return confirmExactCopy(latest);
    }
    if (row.revision !== expectedRevision + 1 || (Array.isArray(result) && result.length !== 1)) throw new Error("INVALID_CLOUD_ACK");
    if ((getMeta(scope).revision ?? 0) !== expectedRevision) return confirmExactCopy(await loadCloudState(scope));
    return confirmSave(scope, row, raw);
  } catch (error) {
    scope.assertCurrent();
    if (String(error?.message || "").includes("REVISION_CONFLICT")) {
      saveMeta(scope, { lastError: "REVISION_CONFLICT", syncStatus: "conflict", conflictAt: new Date().toISOString() });
      throw new Error("REVISION_CONFLICT");
    }
    saveMeta(scope, { lastError: String(error?.message || error), errorAt: new Date().toISOString() });
    throw error;
  }
}

export function cloudSyncFailureState(error) {
  const code = String(error?.message || error || "CLOUD_SYNC_FAILED");
  return {
    status: code === "REVISION_CONFLICT" ? "conflict" : code === "AUTH_REQUIRED" ? "auth-required" : "error",
    code,
    message: code === "REVISION_CONFLICT"
      ? "Cloud revision conflict. No data was overwritten."
      : `Cloud sync failed: ${code}`,
    retryable: Boolean(transient(error)) || code === "LOCAL_STATE_CHANGED",
    occurredAt: new Date().toISOString()
  };
}

export async function initializeCloudFromLocal() {
  const scope = accountStorage();
  const remote = await loadCloudState(scope);
  requireOwner(scope);
  if (remote) return { mode: "remote-exists", remote };
  if (!scope.getItem(STATE_KEY)) return { mode: "empty-account", remote: null };
  const row = await saveCloudState();
  return { mode: "local-migrated", remote: row };
}

// A fresh signed-in workspace can start from its own remote copy. Never replace
// an existing offline workspace or import a snapshot from an unrelated owner.
export async function bootstrapCloudAccount() {
  const signal = globalThis.AbortSignal?.timeout?.(4500);
  if (accountId() && localStorage.getItem(STATE_KEY) !== null) localStorage.setItem(OFFLINE_GATE, "1");
  const session = await ensureCloudSession();
  if (!session) return;
  const scope = accountStorage();
  if (scope.owner !== accountId(session) || scope.getItem(STATE_KEY) !== null) return;
  const remote = await loadCloudState(scope, { signal });
  if (remote) installRemote(scope, remote, null);
}

export async function restoreCloudToThisDevice() {
  const scope = accountStorage();
  const current = scope.getItem(STATE_KEY);
  const remote = await loadCloudState(scope);
  if (!remote) throw new Error("NO_CLOUD_STATE");
  installRemote(scope, remote, current);
  return remote;
}

function installRemote(scope, remote, current) {
  requireOwner(scope);
  if (scope.getItem(STATE_KEY) !== current) throw new Error("LOCAL_STATE_CHANGED");
  const meta = getMeta(scope);
  if (remote.revision < Math.max(meta.revision ?? 0, meta.observedRevision ?? 0)) throw new Error("REVISION_CONFLICT");
  const currentState = localSnapshot(scope);
  const candidate = migrateFranklinState(remote.state).state;
  const validation = validateRestoredCandidate(remote.state, candidate);
  if (!validation.valid) {
    const error = new Error("CLOUD_RESTORE_VALIDATION_FAILED");
    error.details = validation;
    throw error;
  }
  const remoteSummary = summarizeFranklinState(remote.state);
  const candidateSummary = summarizeFranklinState(candidate);
  if (remoteSummary.reportCount !== candidateSummary.reportCount) {
    const error = new Error("CLOUD_RESTORE_REPORT_COUNT_CHANGED");
    error.details = { remote: remoteSummary, candidate: candidateSummary };
    throw error;
  }
  if (current) {
    createLocalStateBackup(scope, current, "pre-cloud-restore");
    // Existing tabs must observe a revision change even if both states share a counter.
    candidate.stateRevision = Math.max(currentState.stateRevision, candidate.stateRevision) + 1;
  }
  scope.setItem(STATE_KEY, JSON.stringify(candidate));
  saveMeta(scope, {
    revision: remote.revision,
    pending: false,
    syncStatus: "synced",
    lastError: null,
    restoredAt: new Date().toISOString(),
    restoredReportCount: candidateSummary.reportCount,
    previousLocalReportCount: summarizeFranklinState(currentState).reportCount
  });
}

function base64Url(bytes) {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createAuditSession(hours = AUDIT_DEFAULT_HOURS) {
  const scope = accountStorage();
  const snapshot = localSnapshot(scope);
  await saveCloudState(snapshot);
  requireOwner(scope);

  const rawToken = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + Math.max(1, Math.min(Number(hours) || AUDIT_DEFAULT_HOURS, 168)) * 3600_000).toISOString();
  const body = {
    owner_user_id: scope.owner,
    token_hash: tokenHash,
    snapshot,
    label: "Franklin audit",
    expires_at: expiresAt
  };
  const rows = await authedFetch("/rest/v1/franklin_audit_sessions?select=id,created_at,expires_at", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(body)
  }, scope);
  requireOwner(scope);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const auditUrl = new URL(window.location.href);
  auditUrl.search = "";
  auditUrl.hash = `audit=${rawToken}`;
  return { ...row, url: auditUrl.toString(), token: rawToken };
}

export async function listAuditSessions() {
  const rows = await authedFetch("/rest/v1/franklin_audit_sessions?select=id,label,created_at,expires_at,revoked_at,last_accessed_at,access_count&order=created_at.desc&limit=10");
  return Array.isArray(rows) ? rows : [];
}

export async function revokeAuditSession(id) {
  await authedFetch(`/rest/v1/franklin_audit_sessions?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ revoked_at: new Date().toISOString() })
  });
}

export async function bootstrapAuditSnapshot() {
  const hash = String(window.location.hash || "");
  const match = hash.match(/(?:^#|&)audit=([^&]+)/);
  if (!match) return null;
  const token = decodeURIComponent(match[1]);
  const { url, key } = config();
  const response = await fetch(`${url}/functions/v1/franklin-audit-read`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw apiError(payload, "AUDIT_READ_FAILED");
  if (!payload?.snapshot || typeof payload.snapshot !== "object") throw new Error("AUDIT_SNAPSHOT_INVALID");
  window.__FRANKLIN_AUDIT_MODE = {
    readOnly: true,
    createdAt: payload.createdAt,
    expiresAt: payload.expiresAt
  };
  window.__FRANKLIN_BOOTSTRAP_STATE = payload.snapshot;
  return payload;
}

function h(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function cloudStyles() {
  if (document.getElementById("franklin-cloud-styles")) return;
  const style = document.createElement("style");
  style.id = "franklin-cloud-styles";
  style.textContent = `
    .franklin-cloud-trigger{position:fixed;left:16px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:9000;min-width:40px;height:40px;border-radius:8px;border:1px solid var(--line,#293047);background:rgba(17,20,34,.96);color:var(--ink,#fff);font:700 12px/1 system-ui;box-shadow:0 12px 32px rgba(0,0,0,.28);padding:0 12px}
    .franklin-cloud-backdrop{position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,.66);display:grid;place-items:end center;padding:16px}
    .franklin-cloud-panel{width:min(100%,520px);max-height:88vh;overflow:auto;border:1px solid var(--line,#293047);border-radius:20px;background:var(--surface,#111422);color:var(--ink,#fff);padding:18px;box-shadow:0 28px 70px rgba(0,0,0,.5);font-family:system-ui}
    .franklin-cloud-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}.franklin-cloud-head h2{font-size:18px;margin:0}.franklin-cloud-close{width:44px;height:44px;border:0;border-radius:12px;background:var(--surface-2,#181c2e);color:inherit;font-size:22px}
    .franklin-cloud-panel label{display:block;font-size:12px;color:var(--muted,#9aa1b6);margin:12px 0 6px}.franklin-cloud-panel input{box-sizing:border-box;width:100%;min-height:48px;border:1px solid var(--line,#293047);border-radius:12px;background:#0b0d16;color:inherit;padding:0 12px;font-size:16px}
    .franklin-cloud-actions{display:grid;gap:10px;margin-top:14px}.franklin-cloud-actions button{min-height:48px;border-radius:12px;border:1px solid var(--line,#293047);background:var(--surface-2,#181c2e);color:inherit;font-weight:750;padding:10px 14px}.franklin-cloud-actions button[data-primary=true]{background:var(--accent,#2dd4bf);color:#07100f;border-color:transparent}
    .franklin-cloud-status{margin:10px 0;padding:10px 12px;border-radius:12px;background:rgba(255,255,255,.04);font-size:13px;line-height:1.65;overflow-wrap:anywhere}.franklin-cloud-error{color:#fda4af}.franklin-cloud-ok{color:#6ee7b7}
    .franklin-cloud-audit-banner{position:sticky;top:0;z-index:9999;background:#7c2d12;color:#fff;padding:10px 14px;text-align:center;font:700 13px/1.5 system-ui}.franklin-cloud-audit-banner button{margin-inline-start:10px;min-height:36px;border:1px solid rgba(255,255,255,.35);border-radius:9px;background:transparent;color:#fff;padding:0 10px}
    .franklin-audit-row{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:center;padding:10px 0;border-top:1px solid var(--line,#293047);font-size:12px}.franklin-audit-row button{min-height:40px;border-radius:10px;border:1px solid var(--line,#293047);background:transparent;color:inherit}
  `;
  document.head.appendChild(style);
}

function setPanelStatus(panel, message, type = "") {
  const el = panel.querySelector("[data-cloud-status]");
  if (!el) return;
  el.textContent = message || "";
  el.className = `franklin-cloud-status ${type === "error" ? "franklin-cloud-error" : type === "ok" ? "franklin-cloud-ok" : ""}`;
}

async function renderAuditRows(panel) {
  const host = panel.querySelector("[data-audit-list]");
  if (!host) return;
  const rows = await listAuditSessions().catch(() => []);
  const active = rows.filter((row) => !row.revoked_at && Date.parse(row.expires_at) > Date.now());
  host.innerHTML = active.length ? active.map((row) => `
    <div class="franklin-audit-row">
      <div>ينتهي: <bdi dir="ltr">${h(new Date(row.expires_at).toLocaleString())}</bdi><br>مرات الفتح: ${h(row.access_count || 0)}</div>
      <button type="button" data-revoke-audit="${h(row.id)}">إلغاء</button>
    </div>`).join("") : '<div class="franklin-cloud-status">لا توجد روابط فحص نشطة.</div>';
  host.querySelectorAll("[data-revoke-audit]").forEach((button) => button.addEventListener("click", async () => {
    button.disabled = true;
    await revokeAuditSession(button.dataset.revokeAudit).catch(() => undefined);
    await renderAuditRows(panel);
  }));
}

function privateLockButton() {
  return document.documentElement?.hasAttribute("data-franklin-private")
    ? '<button type="button" data-private-lock>قفل فرانكلين على هذا الجهاز</button>' : "";
}

// Never display an unclaimed pre-upgrade workspace as the result of logout.
// Its files stay local and can only be brought into a login by explicit import.
export function showOfflineChoice(root) {
  if (accountId() || !localStorage.getItem(OFFLINE_GATE)) return false;
  cloudStyles();
  root.innerHTML = `<main class="mobile-app-shell" dir="rtl">
    <section class="panel franklin-cloud-panel">
      <h2>Franklin</h2>
      <p>اختر حسابك لفتح أبحاثك. تظل ملفات الجهاز القديمة منفصلة عن الحسابات السحابية.</p>
      <div class="franklin-cloud-actions">
        <button type="button" data-cloud-login data-primary="true">تسجيل الدخول أو إنشاء حساب</button>
        <button type="button" data-open-offline>فتح مساحة الجهاز المحلية دون مزامنة</button>
        ${privateLockButton()}
      </div>
    </section>
  </main>`;
  root.querySelector("[data-cloud-login]").addEventListener("click", () => buildPanel());
  root.querySelector("[data-open-offline]").addEventListener("click", () => {
    if (getCloudSession()) return;
    localStorage.removeItem(OFFLINE_GATE);
    window.location.reload();
  });
  return true;
}

async function buildPanel() {
  const workspace = accountStorage();
  // A temporary refresh failure must not hide the account or sign-out control.
  const session = await ensureCloudSession().catch(() => getCloudSession());
  if (!workspace.current()) return;
  const meta = getMeta(workspace);
  const syncLabel = meta.syncStatus === "conflict" ? "هناك تعارض في النسخ. احفظ نسخة احتياطية قبل الاستعادة."
    : meta.pending ? "توجد تعديلات محلية لم تُرفع بعد." : "المزامنة السحابية مفعلة.";
  const backdrop = document.createElement("div");
  backdrop.className = "franklin-cloud-backdrop";
  backdrop.innerHTML = `<section class="franklin-cloud-panel" role="dialog" aria-modal="true" aria-label="Franklin Cloud">
    <div class="franklin-cloud-head"><h2>Franklin Cloud</h2><button class="franklin-cloud-close" type="button" aria-label="إغلاق">×</button></div>
    ${session ? `
      <div class="franklin-cloud-status">متصل بالحساب: <bdi dir="ltr">${h(session.user?.email || "")}</bdi></div>
      <div data-cloud-status class="franklin-cloud-status">${syncLabel}</div>
      <div class="franklin-cloud-actions">
        <button type="button" data-cloud-sync data-primary="true">مزامنة الآن</button>
        <button type="button" data-cloud-restore>تنزيل النسخة السحابية لهذا الجهاز</button>
        <button type="button" data-cloud-audit>إنشاء رابط فحص لمدة 24 ساعة</button>
        <button type="button" data-cloud-signout>تسجيل الخروج من الحساب السحابي</button>
        ${privateLockButton()}
      </div>
      <div data-audit-list></div>
    ` : `
      <div data-cloud-status class="franklin-cloud-status">يفتح كل حساب مكتبته الخاصة. تبقى بيانات الجهاز المحلية منفصلة. لنقل أبحاثك، صدّر نسخة احتياطية من الإعدادات ثم استعدها بعد تسجيل الدخول.</div>
      <label for="franklin-cloud-email">البريد الإلكتروني</label>
      <input id="franklin-cloud-email" type="email" autocomplete="email" inputmode="email">
      <label for="franklin-cloud-password">كلمة المرور</label>
      <input id="franklin-cloud-password" type="password" autocomplete="current-password">
      <div class="franklin-cloud-actions">
        <button type="button" data-cloud-signin data-primary="true">تسجيل الدخول</button>
        <button type="button" data-cloud-signup>إنشاء حساب</button>
        ${privateLockButton()}
      </div>
    `}
  </section>`;
  document.body.appendChild(backdrop);
  const panel = backdrop.querySelector(".franklin-cloud-panel");
  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (event) => { if (event.target === backdrop) close(); });
  panel.querySelector(".franklin-cloud-close").addEventListener("click", close);

  if (!session) {
    const credentials = () => ({
      email: panel.querySelector("#franklin-cloud-email").value.trim(),
      password: panel.querySelector("#franklin-cloud-password").value
    });
    panel.querySelector("[data-cloud-signin]").addEventListener("click", async () => {
      try {
        setPanelStatus(panel, "جاري تسجيل الدخول…");
        await signInCloud(credentials().email, credentials().password);
        close();
      } catch (error) {
        setPanelStatus(panel, String(error?.message || error), "error");
      }
    });
    panel.querySelector("[data-cloud-signup]").addEventListener("click", async () => {
      try {
        setPanelStatus(panel, "جاري إنشاء الحساب…");
        const result = await signUpCloud(credentials().email, credentials().password);
        if (result.access_token) {
          close();
        } else {
          setPanelStatus(panel, "تم إنشاء الحساب. افتح رسالة التحقق في بريدك ثم سجّل الدخول.", "ok");
        }
      } catch (error) {
        setPanelStatus(panel, String(error?.message || error), "error");
      }
    });
    return;
  }

  panel.querySelector("[data-cloud-sync]").addEventListener("click", async () => {
    try {
      setPanelStatus(panel, "جاري المزامنة…");
      await saveCloudState();
      setPanelStatus(panel, "تمت المزامنة بنجاح.", "ok");
    } catch (error) {
      setPanelStatus(panel, error?.message === "REVISION_CONFLICT" ? "تم اكتشاف تعارض بين نسختين. لم تتم الكتابة فوق أي بيانات." : String(error?.message || error), "error");
    }
  });
  panel.querySelector("[data-cloud-restore]").addEventListener("click", async () => {
    try {
      setPanelStatus(panel, "جاري تنزيل النسخة السحابية…");
      await restoreCloudToThisDevice();
      window.location.reload();
    } catch (error) {
      setPanelStatus(panel, String(error?.message || error), "error");
    }
  });
  panel.querySelector("[data-cloud-audit]").addEventListener("click", async () => {
    try {
      setPanelStatus(panel, "جاري إنشاء رابط الفحص…");
      const audit = await createAuditSession();
      await navigator.clipboard?.writeText(audit.url).catch(() => undefined);
      setPanelStatus(panel, `تم إنشاء الرابط ونسخه. ينتهي في ${new Date(audit.expires_at).toLocaleString()}`, "ok");
      await renderAuditRows(panel);
    } catch (error) {
      setPanelStatus(panel, String(error?.message || error), "error");
    }
  });
  panel.querySelector("[data-cloud-signout]").addEventListener("click", async () => {
    await signOutCloud();
    close();
  });
  await renderAuditRows(panel);
}

export function mountCloudControls(store) {
  cloudStyles();
  if (window.__FRANKLIN_AUDIT_MODE?.readOnly) {
    const banner = document.createElement("div");
    banner.className = "franklin-cloud-audit-banner";
    banner.innerHTML = `وضع فحص Franklin — قراءة فقط — ينتهي <bdi dir="ltr">${h(new Date(window.__FRANKLIN_AUDIT_MODE.expiresAt).toLocaleString())}</bdi><button type="button">خروج</button>${privateLockButton()}`;
    banner.querySelector("button").addEventListener("click", () => {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
      window.location.reload();
    });
    document.body.prepend(banner);
    return;
  }

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "franklin-cloud-trigger";
  trigger.setAttribute("aria-label", "Franklin Cloud");
  trigger.textContent = "☁ Cloud";
  trigger.addEventListener("click", () => buildPanel());
  document.body.appendChild(trigger);

  bindCloudSync(store);
}

// Persist only a pending flag in the owner's metadata. Always read the latest
// local state at send time, never retain a second copy of private reports.
export function bindCloudSync(store) {
  const scope = accountStorage();
  if (!scope.owner || window.__FRANKLIN_AUDIT_MODE?.readOnly) return;
  let timer, running = false, closed = false, retry = 0, notice;
  const active = () => !closed && scope.current();

  function schedule(delay) {
    clearTimeout(timer);
    if (active()) timer = setTimeout(flush, delay);
  }

  function report(error) {
    if (!active()) return;
    const failure = cloudSyncFailureState(error);
    try {
      saveMeta(scope, { lastError: failure.code, errorAt: failure.occurredAt, syncStatus: failure.status });
    } catch { /* Local quota errors must remain visible even when metadata cannot be saved. */ }
    notice = store.state.language === "ar"
      ? failure.status === "conflict"
        ? "توجد نسخة أحدث على السحابة. احتُفظ بتعديلاتك على الجهاز. صدّر نسخة احتياطية قبل تنزيل النسخة الأحدث ودمجها."
        : failure.retryable ? "حُفظ التعديل على الجهاز. ستُعاد محاولة المزامنة تلقائيًا." : "تعذرت المزامنة. راجع حالة الحساب والنسخة المحلية."
      : failure.message;
    store.state.notice = notice;
    store.refreshPresentation();
    document.dispatchEvent(new CustomEvent("franklin:cloud-sync-error", { detail: failure }));
    if (failure.status === "conflict") document.dispatchEvent(new CustomEvent("franklin:cloud-conflict"));
    if (failure.retryable) schedule(Math.min(60_000, 3000 * 2 ** Math.min(retry++, 5)));
  }

  async function flush() {
    if (!active() || running) return;
    const meta = getMeta(scope);
    if (!meta.pending || meta.syncStatus === "conflict" || !scope.getItem(STATE_KEY)) return;
    running = true;
    try {
      await saveCloudState();
      if (!active()) return;
      retry = 0;
      // A newer edit can arrive while the previous POST is in flight.
      if (getMeta(scope).pending) schedule(1800);
      else if (notice && store.state.notice === notice) {
        store.state.notice = "";
        store.refreshPresentation();
      }
    } catch (error) {
      report(error);
    } finally {
      running = false;
    }
  }

  const unsubscribe = store.subscribe((state, view) => {
    if (view?.presentationOnly || state.storageConflict || !active()) return;
    try {
      if (getMeta(scope).syncStatus === "conflict") return;
      saveMeta(scope, { pending: true, syncStatus: "pending" });
      schedule(1800);
    } catch (error) {
      report(error);
    }
  });
  const resume = () => {
    if (active() && getMeta(scope).pending) schedule(0);
  };
  const interval = setInterval(() => {
    if (active()) void ensureCloudSession().catch(() => {}); // Transport failure. Retry at the next refresh.
  }, 10 * 60 * 1000);
  window.addEventListener("online", resume);
  window.addEventListener("franklin:workspace-closing", () => {
    closed = true;
    unsubscribe();
    window.removeEventListener("online", resume);
    clearTimeout(timer);
    clearInterval(interval);
  }, { once: true });
  resume();
}
