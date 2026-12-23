import { accountStorage, SESSION_KEY, STATE_KEY as APP_STATE_KEY } from "./state/accountScope.js";
import { createStore } from "./state/store.js?v=earnings-header-20260905-1-experience-20261024-1-import-diagnostics-20261025-1-entry-20261221-1";
import { mountApp } from "./ui/components.js?v=earnings-header-20260905-1-experience-20261024-1-import-diagnostics-20261025-1-entry-20261221-1";
import { migrateFranklinState, summarizeFranklinState } from "./state/migration.js";

const root = document.getElementById("app");
const AUDIT_PREVIOUS_STATE_KEY = "franklinAuditPreviousLocalStateV1";

bootFranklin();

async function bootFranklin() {
  const cloud = await loadOptional("./cloud/franklinCloud.js", "Franklin Cloud");
  if (document.documentElement.hasAttribute("data-franklin-private")) {
    const gate = await import("./privateGate.js");
    if (!gate.installPrivateGate(cloud.signOutCloud)) return;
  }
  let cloudBootstrapError = null;
  try {
    await cloud.bootstrapAuditSnapshot?.();
  } catch (error) {
    recordBootIssue("audit-bootstrap", error);
  }
  if (/(?:^#|&)audit=/.test(window.location.hash) && !window.__FRANKLIN_AUDIT_MODE?.readOnly) {
    // A failed or expired share must never fall through to the owner's library.
    root.innerHTML = `<main class="mobile-app-shell" dir="rtl"><section class="panel">
      <h2>تعذّر فتح جلسة الفحص</h2>
      <p>تحقق من الاتصال وصلاحية الرابط ثم أعد المحاولة.</p>
      <button class="primary-btn" type="button">إعادة المحاولة</button>
    </section></main>`;
    root.querySelector("button").addEventListener("click", () => window.location.reload());
    signalBootReady(root);
    return;
  }

  try {
    const auditMode = Boolean(window.__FRANKLIN_AUDIT_MODE?.readOnly && window.__FRANKLIN_BOOTSTRAP_STATE);
    const workspace = accountStorage();
    if (!auditMode) {
      bindWorkspace(workspace);
      if (cloud.showOfflineChoice?.(root)) {
        signalBootReady(root);
        return;
      }
      restorePreviousAuditState(workspace);
      try {
        await cloud.bootstrapCloudAccount?.();
      } catch (error) {
        recordBootIssue("cloud-bootstrap", error);
        cloudBootstrapError = error;
      }
      if (!workspace.current()) return;
    }
    const store = createStore(auditMode
      ? { initialState: window.__FRANKLIN_BOOTSTRAP_STATE, readOnly: true }
      : {});
    if (cloudBootstrapError) {
      store.state.notice = store.state.language === "ar"
        ? "تعذّر تحميل نسخة حسابك السحابية. راجع الاتصال ثم استخدم تنزيل النسخة السحابية من إعدادات الحساب."
        : "Cloud data could not be loaded. Reconnect and restore it from Cloud settings.";
    }
    window.__equityResearchStore = store;
    mountApp(root, store);
    signalBootReady(root);
    await installOptionalRuntime(store, cloud, workspace);
  } catch (error) {
    recordBootIssue("core-boot", error);
    showBootFailure(error);
  }
}

// Retire the old document before any listener can display or journal the
// previous owner's reports under the new session (including across tabs).
function bindWorkspace(workspace) {
  let closing = false;
  function check(event) {
    if (event.type === "storage" && event.key !== SESSION_KEY && event.key !== null) return;
    if (workspace.current()) return;
    event.stopImmediatePropagation();
    if (closing) return;
    closing = true;
    window.dispatchEvent(new Event("franklin:workspace-closing"));
    document.body.replaceChildren();
    delete window.__equityResearchStore;
    try { sessionStorage.removeItem("quarterlyEarningsEntryContext"); } catch { /* unavailable */ }
    const revocation = event.type === "franklin:account-change" && event.detail?.beforeReload;
    if (revocation) {
      document.body.textContent = "جارٍ تسجيل الخروج…";
      // A reload can abort the preflight of a cross-origin logout request.
      // The workspace is already closed while the server responds.
      void Promise.race([revocation, new Promise(resolve => setTimeout(resolve, 4500))])
        .then(() => window.location.reload());
    } else window.location.reload();
  }
  window.addEventListener("franklin:account-change", check, true);
  window.addEventListener("storage", check, true);
  window.addEventListener("pageshow", check, true);
  document.addEventListener("visibilitychange", check, true);
}

function restorePreviousAuditState(workspace) {
  // Legacy audit snapshots had no account binding. Never replay them into a login.
  if (workspace.owner) return;
  const hasAuditToken = /(?:^#|&)audit=/.test(String(window.location.hash || ""));
  try {
    if (!hasAuditToken && sessionStorage.getItem(AUDIT_PREVIOUS_STATE_KEY) !== null) {
      const previous = sessionStorage.getItem(AUDIT_PREVIOUS_STATE_KEY);
      if (previous === "__FRANKLIN_NONE__") workspace.removeItem(APP_STATE_KEY);
      else workspace.setItem(APP_STATE_KEY, previous);
      sessionStorage.removeItem(AUDIT_PREVIOUS_STATE_KEY);
    }
  } catch (error) {
    recordBootIssue("audit-restore", error);
  }
}

async function installOptionalRuntime(store, cloud, workspace) {
  const earningsTable = await loadOptional(
    "./ui/earningsTableExperience.js?v=earnings-header-20260905-1-experience-20261024-1",
    "Earnings table experience"
  );
  const earningsTableReady = earningsTable.EARNINGS_TABLE_EXPERIENCE_VERSION === "v57";

  // Install the stock workspace shell first and with an explicit version so every
  // stock page receives the same selected-company header before presentation helpers load.
  await loadOptional("./ui/stockWorkspaceNavigation.js?v=earnings-header-20260905-1-experience-20261024-1", "Shared stock workspace");

  const optionalModules = [
    loadOptional("./ui/mobile2Enhancer.js", "Mobile enhancer"),
    loadOptional("./ui/quarterlyResultsEnhancer.js", "Quarterly results enhancer"),
    loadOptional("./ui/quarterlyEarningsEntry.js", "Quarterly earnings entry"),
    loadOptional("./ui/quarterlyEarningsJsonPromptV2.js", "Quarterly JSON prompt"),
    loadOptional("./ui/socialImageExport.js", "Social image export"),
    loadOptional("./ui/socialImageExportQualityPatch.js", "Social image export HD quality"),
    loadOptional("./ui/reportPresentationEditor.js?v=earnings-header-20260905-1-experience-20261024-1", "Report presentation editor")
  ];
  if (!earningsTableReady) {
    optionalModules.push(loadOptional("./ui/quarterlyScorecardMobileFigma.js", "Quarterly scorecard mobile fallback"));
  }
  await Promise.all(optionalModules);

  await installFinancialGuards(store);
  await installQuarterlyResolver(store);
  if (!workspace.current()) return;
  try {
    cloud.mountCloudControls?.(store);
  } catch (error) {
    recordBootIssue("cloud-controls", error);
  }

  await installPwaRuntime(store);
}

async function installFinancialGuards(store) {
  const [financialSafety, quarterlySourceSafety, decisionReadiness] = await Promise.all([
    loadOptional("./financialSafety/financialSafety.js", "Financial safety"),
    loadOptional("./financialSafety/quarterlySourceSafety.js", "Quarterly source safety"),
    loadOptional("./financialSafety/decisionReadinessUi.js?v=earnings-header-20260905-1-experience-20261024-1", "Decision readiness")
  ]);
  try {
    financialSafety.installFinancialSafetyLayer?.(store, root);
    quarterlySourceSafety.installQuarterlySourceSafety?.(store, root);
    decisionReadiness.installDecisionReadinessUi?.(store, root);
  } catch (error) {
    recordBootIssue("financial-guards", error);
  }
}

async function installQuarterlyResolver(store) {
  const [storage, parser] = await Promise.all([
    loadOptional("./externalAnalysis/storage.js", "External analysis storage"),
    loadOptional("./externalAnalysis/parser.js", "External analysis parser")
  ]);
  if (!storage.getExternalAnalysis || !parser.setQuarterlyEarningsLiteReportResolver) return;
  parser.setQuarterlyEarningsLiteReportResolver((payload) => {
    const state = store.state;
    if (!state.earningsUpdate?.open) return null;
    const selection = state.externalReportSelection || {};
    const selectedTicker = String(selection.ticker || state.earningsUpdate?.ticker || "").trim().toUpperCase();
    const incomingTicker = String(payload?.ticker || "").trim().toUpperCase();
    if (!selectedTicker || (incomingTicker && incomingTicker !== selectedTicker)) return null;
    return storage.getExternalAnalysis(state.externalAnalyses, selectedTicker, selection.reportId || state.earningsUpdate?.reportId || "latest");
  });
}

async function installPwaRuntime(store) {
  const pwa = await loadOptional("./pwa.js", "PWA runtime");
  try {
    pwa.registerServiceWorker?.();
    pwa.watchOfflineState?.((offline) => {
      if (offline) {
        store.set({ notice: store.state.language === "ar"
          ? "أنت غير متصل. الأسعار المعروضة في التقارير هي أسعار وقت التحليل وليست أسعارًا حية."
          : "You are offline. Prices shown in saved reports are prices at analysis, not live quotes." });
      }
    });
  } catch (error) {
    recordBootIssue("pwa-runtime", error);
  }
}

async function loadOptional(path, label) {
  try { return await import(path); }
  catch (error) { recordBootIssue(label, error); return {}; }
}

function signalBootReady(rootElement) {
  window.__FRANKLIN_APP_READY = true;
  if (rootElement) {
    rootElement.dataset.franklinMounted = "true";
    delete rootElement.dataset.franklinBootPlaceholder;
  }
  window.dispatchEvent(new Event("franklin:boot-ready"));
}

function recordBootIssue(type, error) {
  if (!Array.isArray(window.__FRANKLIN_BOOT_EVENTS)) window.__FRANKLIN_BOOT_EVENTS = [];
  window.__FRANKLIN_BOOT_EVENTS.push({ type, detail: String(error?.message || error || "Unknown boot issue").slice(0, 260), at: new Date().toISOString() });
}

function showBootFailure(error) {
  const raw = safeRawState();
  const summary = safeSummary(raw);
  const diagnosticId = `franklin-${Date.now().toString(36)}`;
  const message = String(error?.message || error || "Unknown boot error");
  if (!root) return;
  root.innerHTML = `
    <main class="mobile-app-shell">
      <section class="mobile-app-frame">
        <div class="mobile-page-content">
          <section class="panel boot-failure-panel">
            <p class="eyebrow">Franklin Recovery</p>
            <h2>تعذر تحميل Franklin بأمان</h2>
            <p>لم يتم حذف بياناتك. احتفظ Franklin بالحالة الخام ويمكنك تصديرها أو المحاولة مرة أخرى بعد الاستعادة الآمنة.</p>
            <div class="settings-grid">
              ${metric("Diagnostic ID", diagnosticId)}
              ${metric("Detected reports", summary.reportCount)}
              ${metric("Companies", summary.tickerCount)}
              ${metric("Requirement sets", summary.historicalRequirementSetCount)}
            </div>
            <code class="boot-error-message">${escapeHtml(message)}</code>
            <div class="restore-actions">
              <button class="primary-btn" data-action="retry-safe-boot">Retry Safe Boot</button>
              <button class="icon-btn" data-action="export-raw-state">Export Raw State</button>
            </div>
          </section>
        </div>
      </section>
    </main>`;
  root.querySelector("[data-action='retry-safe-boot']")?.addEventListener("click", () => window.location.reload());
  root.querySelector("[data-action='export-raw-state']")?.addEventListener("click", () => exportRawState(raw, diagnosticId));
}

function safeRawState() { try { return window.__FRANKLIN_AUDIT_MODE?.readOnly ? "" : accountStorage().getItem(APP_STATE_KEY) || ""; } catch { return ""; } }
function safeSummary(raw) { try { return summarizeFranklinState(migrateFranklinState(JSON.parse(raw || "{}")).state); } catch { return { tickerCount: 0, reportCount: 0, historicalRequirementSetCount: 0 }; } }
function metric(label, value) { return `<div class="settings-status"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`; }
function exportRawState(raw, diagnosticId) { const blob = new Blob([raw || "{}"], { type: "application/json" }); const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = `${diagnosticId}-raw-state.json`; link.click(); URL.revokeObjectURL(url); }
function escapeHtml(value) { return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;"); }
