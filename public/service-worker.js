const CACHE_NAME = "franklin-research-earnings-header-20260905-1-experience-20261024-1-iphone-safearea-20261025-1-import-diagnostics-20261025-1-entry-20261221-1-verification-20261017-1-audit-20261223-1-pwa-20261224-1";
const OFFLINE_URL = new URL("./offline.html", self.location.href).href;
const STATIC_ASSETS = [
  "./src/timing/decision.js", "./src/timing/engine.js", "./src/timing/import.js", "./src/timing/journal.js", "./src/timing/marketStore.js", "./src/timing/panel.js", "./src/timing/price.js", "./src/timing/provider.js", "./src/timing/revisionView.js", "./src/timing/runtime.js",
  "./styles-franklin-experience.css", "./src/ui/analysisJourney.js",
  "./src/externalAnalysis/revaluationContext.js",
  "./offline.html","./rescue.html","./backend-config.js","./styles.css","./styles-mobile2.css","./styles-mobile-scorecard-figma.css","./styles-quarterly-earnings-entry.css","./styles-desktop.css","./styles-premium.css","./styles-v11-mobile-cleanup.css","./styles-visual-system.css","./styles-franklin-v2.css","./styles-design-director-v45.css","./styles-mobile-hotfix-v46.css","./styles-editorial-finance-v53.css","./styles-earnings-compact-v56.css","./styles-stock-workspace-v58.css","./styles-stock-workspace-v61.css","./manifest.webmanifest","./src/main.js","./src/financialSafety/verifiedProjection.js","./src/financialSafety/financialVerification.js","./src/financialSafety/sourceEvidence.js","./src/state/accountScope.js","./src/pwa.js","./src/cloud/franklinCloud.js","./src/financialSafety/financialSafety.js","./src/financialSafety/quarterlySourceSafety.js","./src/financialSafety/decisionReadinessUi.js","./src/ui/foundation.js","./src/ui/mobile2Enhancer.js","./src/ui/quarterlyScorecardMobileFigma.js","./src/ui/earningsTableExperience.js","./src/ui/stockWorkspaceNavigation.js","./src/ui/quarterlyEarningsEntry.js","./src/ui/quarterlyEarningsJsonPromptV2.js","./src/ui/quarterlyScorecardExport.js","./src/ui/reportPresentationEditor.js","./src/ui/clipboard.js","./src/externalAnalysis/fiscalQuarterPeriod.js","./src/externalAnalysis/schema.js","./src/externalAnalysis/requirements.js","./src/externalAnalysis/historicalRequirements.js","./src/externalAnalysis/earningsPeriod.js","./src/externalAnalysis/quarterlyScorecard.js","./src/externalAnalysis/quarterlyHistory.js","./src/externalAnalysis/quarterlyEarningsLite.js","./src/externalAnalysis/quarterlyForwardOutlook.js","./src/externalAnalysis/fairValueAdapter.js","./src/externalAnalysis/v3Contract.js","./src/externalAnalysis/v3Adapter.js","./src/externalAnalysis/v3InputNormalizer.js","./src/externalAnalysis/v3Validator.js","./src/externalAnalysis/arabicNarrativeQuality.js","./src/externalAnalysis/jsonContractRouter.js","./src/externalAnalysis/jsonFileImport.js","./src/externalAnalysis/parser.js","./src/externalAnalysis/externalAnalysisSchemaValidator.js","./src/externalAnalysis/chatgptContract.js","./src/externalAnalysis/storage.js","./src/externalAnalysis/reportAdapter.js","./src/externalAnalysis/backup.js","./src/externalAnalysis/supplementContract.js","./src/externalAnalysis/supplementSchema.js","./src/externalAnalysis/supplementParser.js","./src/externalAnalysis/supplementValidator.js","./src/externalAnalysis/supplementMerge.js","./src/externalAnalysis/missingFields.js","./src/data/externalDemo.js","./assets/app-icon.png","./assets/apple-touch-icon.png","./assets/icon-192.png","./assets/icon-512.png","./investment_analyst_brain_v1/00_METHODOLOGY_CONTRACT.md","./investment_analyst_brain_v1/01_COMPANY_CLASSIFICATION.md","./investment_analyst_brain_v1/02_BUSINESS_QUALITY.md","./investment_analyst_brain_v1/03_VALUATION_MODEL_SELECTION.md","./investment_analyst_brain_v1/04_FORECAST_POLICY.md","./investment_analyst_brain_v1/05_WACC_POLICY.md","./investment_analyst_brain_v1/06_SCENARIO_POLICY.md","./investment_analyst_brain_v1/07_FAIR_VALUE_POLICY.md","./investment_analyst_brain_v1/08_RECOMMENDATION_POLICY.md","./investment_analyst_brain_v1/09_MONITORING_POLICY.md","./investment_analyst_brain_v1/10_REPORT_TEMPLATE.md","./investment_analyst_brain_v1/11_OUTPUT_SCHEMA.json","./investment_analyst_brain_v1/12_MASTER_ANALYST_PROMPT.md"
];
const PRIVATE_SERVER = self.FRANKLIN_PRIVATE_SERVER === true;
const OFFLINE_ASSETS = ["./offline.html", "./assets/apple-touch-icon.png"];
const SCOPE = new URL(".", self.location.href);
const OFFLINE_PATHS = new Set(OFFLINE_ASSETS.map(asset => new URL(asset, SCOPE).pathname));

self.addEventListener("install", event => {
  const assets = PRIVATE_SERVER ? OFFLINE_ASSETS : STATIC_ASSETS;
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith("franklin-research-") && key !== CACHE_NAME)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method!=="GET" || url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const relative = url.pathname.slice(SCOPE.pathname.length);
  if (relative === "api" || relative.startsWith("api/")) return;
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).catch(()=>caches.match(OFFLINE_URL)));
    return;
  }

  // The private server must validate the session on every protected request.
  // Cache only the disconnected notice and its icon, never login responses,
  // Supabase traffic, research, or authenticated scripts.
  if (PRIVATE_SERVER) {
    if (OFFLINE_PATHS.has(url.pathname)) {
      event.respondWith(caches.open(CACHE_NAME).then(cache => cache.match(url.href)).then(hit => hit || fetch(event.request)));
    }
    return;
  }

  if (!isSafeStaticAsset(url)) return;
  event.respondWith(staticResponse(event.request, url));
});

async function staticResponse(request, url) {
  const cache = await caches.open(CACHE_NAME);
  if (!isVersionedAppAsset(url)) {
    const cached = await cache.match(request);
    if (cached) return cached;
  }
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
  if (response.ok && !response.redirected && !/no-store/i.test(response.headers.get("Cache-Control") || "")) {
    try { await cache.put(request, response.clone()); } catch { /* still return the requested asset if storage is full */ }
  }
  return response;
}

function isVersionedAppAsset(url) {
  return url.searchParams.has("v") || /\.(css|js)$/.test(url.pathname);
}

function isSafeStaticAsset(url) {
  return /\.(css|js|json|webmanifest|png|svg|md)$/.test(url.pathname);
}
