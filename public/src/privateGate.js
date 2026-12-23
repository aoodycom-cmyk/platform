import { SESSION_KEY } from "./state/accountScope.js";

const LOCK_KEY = "franklinPrivateLockV1";

// The shared private-host cookie is independent of a user's cloud account.
// Preserve research and pending edits, but retire every open document before
// starting network operations. A failed logout must not reopen the workspace.
export function installPrivateGate(signOutCloud) {
  let closing = false, cloudLogout;

  function conceal() {
    closing = true;
    window.__FRANKLIN_PRIVATE_LOCKED = true;
    window.dispatchEvent(new Event("franklin:workspace-closing"));
    delete window.__equityResearchStore;
    delete window.__FRANKLIN_BOOTSTRAP_STATE;
    try { sessionStorage.removeItem("quarterlyEarningsEntryContext"); } catch { /* unavailable */ }
    document.body.replaceChildren();
  }

  function check(event) {
    if (!closing && !localStorage.getItem(LOCK_KEY)) return false;
    event?.stopImmediatePropagation();
    if (!closing) {
      conceal();
      window.location.replace("/login.html");
    }
    return true;
  }

  // Capture before account-change handlers can reload against a still-valid cookie.
  window.addEventListener("storage", check, true);
  window.addEventListener("franklin:account-change", check, true);
  window.addEventListener("pageshow", check, true);
  document.addEventListener("visibilitychange", check, true);
  if (check()) return false;

  async function logout() {
    document.body.innerHTML = '<main dir="rtl" class="panel" role="status">تم قفل فرانكلين. جارٍ إنهاء الجلسة…</main>';
    try {
      const response = await fetch("/api/logout", {
        method: "POST", credentials: "same-origin", keepalive: true,
        signal: globalThis.AbortSignal?.timeout?.(8000)
      });
      if (!response.ok || !(await response.json()).ok) throw new Error("LOGOUT_FAILED");
      if (cloudLogout) await Promise.race([cloudLogout, new Promise(resolve => setTimeout(resolve, 4500))]);
      window.location.replace("/login.html");
    } catch {
      document.body.innerHTML = '<main dir="rtl" class="panel" role="alert">تم قفل العرض محليًا. تعذّر إنهاء جلسة الخادم. اتصل بالإنترنت وأعد المحاولة قبل ترك الجهاز. <button type="button" class="primary-btn" data-private-retry>إعادة المحاولة</button></main>';
      document.querySelector("[data-private-retry]").addEventListener("click", logout, { once: true });
    }
  }

  document.addEventListener("click", event => {
    if (closing || !event.target.closest?.("[data-private-lock]")) return;
    event.stopImmediatePropagation();
    conceal();
    try { localStorage.setItem(LOCK_KEY, "1"); } catch { /* still end the server session */ }
    // signOutCloud clears the token synchronously, then uses keepalive to revoke it.
    if (signOutCloud) cloudLogout = signOutCloud().catch(() => {});
    else localStorage.removeItem(SESSION_KEY);
    void logout();
  }, true);
  return true;
}
