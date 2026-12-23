import { accountStorage } from "../state/accountScope.js";
import { lastCompletedSession, marketDate } from "./engine.js";
import { timingDecision } from "./decision.js";
import { cachedMarket, loadMarket, saveMarket, clearMarket, marketKey } from "./marketStore.js";
import { recordEvent, setAlerts, alertsEnabled, markRead } from "./journal.js";
import { canFetchTimingMarket, fetchTimingMarket, sectorETF } from "./provider.js";
import { parseMarketFiles, importTemplate } from "./import.js";

export function installTiming(root, store) {
  if (root.dataset.entryInstalled || globalThis.window?.__FRANKLIN_AUDIT_MODE?.readOnly) return;
  root.dataset.entryInstalled = "true";
  const workspace = accountStorage();
  const latest = ticker => workspace.current() && store.state.externalAnalyses?.[ticker]?.[0];
  const active = () => root.querySelector("[data-entry-ticker]")?.dataset.entryTicker;
  const text = (ar,en) => store.state.language === "en" ? en : ar;
  const read = key => root.querySelector('[data-entry-detail="'+key+'"]');
  const attempted = new Map();
  const jobs = new Map();
  let pendingPaint = false, painting = false;
  function paint() {
    if (painting || pendingPaint) return;
    pendingPaint = true;
    requestAnimationFrame(() => {
      pendingPaint = false;
      if (!workspace.current()) return;
      if (!["home","external-report"].includes(store.state.activePanel)) return;
      if (root.querySelector("dialog[open], [data-library-search]:focus, textarea:focus, input:not([type=file]):focus")) {
        setTimeout(paint, 1500);
        return;
      }
      const open = [...root.querySelectorAll("[data-entry-detail][open]")].map(el=>el.dataset.entryDetail);
      const selectedTab = root.querySelector('[data-investment-data-tab][aria-selected="true"]')?.dataset.investmentDataTab;
      const y = window.scrollY;
      painting = true;
      try {
        store.refreshPresentation();
        for (const id of open) { const el=read(id); if (el) el.open=true; }
        if (["valuation","financials"].includes(selectedTab)) {
          const tab = root.querySelector('[data-investment-data-tab="'+selectedTab+'"]');
          if (tab?.getAttribute("aria-selected") === "false") tab.click();
        }
        window.scrollTo(0,y);
      } finally { painting = false; }
    });
  }
  function notice(ticker,message) {
    if (active() !== ticker) return;
    const host = read("source")?.querySelector(".ft-body");
    if (!host) return;
    let out = host.querySelector("[role=status]");
    if (!out) {
      out = document.createElement("p");
      out.setAttribute("role","status");
      host.prepend(out);
    }
    out.textContent = message;
  }
  function evaluate(ticker) {
    const report = latest(ticker);
    if (!report || !marketKey(ticker)) return;
    const market = cachedMarket(ticker);
    const entry = timingDecision(report,{market});
    const event = recordEvent({report, entry, market});
    if (event && (active() === ticker || store.state.activePanel === "home")) paint();
  }
  async function update(ticker, files = null, manual = false) {
    const key = marketKey(ticker), report = latest(ticker);
    if (!report || !key) return;
    const id = Symbol();
    jobs.set(key, id);
    const proxy = (manual ? read("source")?.querySelector("select")?.value : cachedMarket(ticker)?.sectorSymbol)
      || sectorETF(report.company.sector);
    const valid = () => jobs.get(key) === id && marketKey(ticker) === key && latest(ticker)?.id === report.id;
    attempted.set(key,Date.now());
    if (manual) notice(ticker,text("جار تحديث الأسعار…","Updating prices…"));
    try {
      const market = files
        ? await parseMarketFiles(files, {ticker, sectorSymbol:proxy, ar: store.state.language !== "en"})
        : await fetchTimingMarket({ticker, sector:report.company.sector, sectorSymbol:proxy, includeStatements:true});
      if (!valid()) return;
      if (market.asOf < cachedMarket(ticker)?.asOf) throw new Error(text("هذا الملف أقدم من السجل المحفوظ.","This data predates the current history."));
      // Refreshing prices alone must not silently remove a known event.
      if (market.nextEarningsDate == null && cachedMarket(ticker)?.nextEarningsDate) {
        market.nextEarningsDate = cachedMarket(ticker).nextEarningsDate;
      }
      const saved = await saveMarket(market);
      if (!valid()) return;
      evaluate(ticker);
      if (active() === ticker || store.state.activePanel === "home") paint();
      requestAnimationFrame(()=>notice(ticker,saved
        ? text("آخر إغلاق محفوظ · ","Closing prices saved · ")+market.asOf
        : text("البيانات متاحة لهذه الجلسة فقط.","Data available for this session only.")));
    } catch(error) {
      if (valid()) {
        if (!manual) evaluate(ticker);
        notice(ticker, error.userMessage || error.message || text("تعذر التحديث.","Update failed."));
      }
    } finally { if (jobs.get(key)===id) jobs.delete(key); }
  }
  root.addEventListener("click",event=>{
    const button = event.target.closest?.("[data-entry-action]");
    const ticker = active();
    if (!button || !ticker || !latest(ticker)) return;
    const action = button.dataset.entryAction;
    if (action === "files") read("source").querySelector("input[type=file]").click();
    if (action === "refresh") void update(ticker,null,true);
    if (action === "alerts" || action === "read") {
      const ok = action==="read" ? markRead(ticker) : setAlerts(ticker,!alertsEnabled(ticker));
      if (ok) paint();
      else button.textContent = text("تعذر الحفظ على الجهاز","Local save failed");
    }
    if (action === "template") {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([importTemplate(ticker)],{type:"text/csv;charset=utf-8"}));
      link.download = ticker+"-Franklin.csv";
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),2000);
    }
    if (action === "clear" && window.confirm(text("مسح أسعار هذا السهم من الجهاز مع الاحتفاظ بالتقرير؟","Clear this stock’s cached prices and keep the report?"))) {
      jobs.delete(marketKey(ticker));
      clearMarket(ticker).then(()=>{ evaluate(ticker); paint(); });
    }
  });
  root.addEventListener("change",event=>{
    const ticker = active();
    if (!ticker) return;
    if (event.target.matches("[data-entry-sector]")) {
      const symbol = event.target.value || sectorETF(latest(ticker)?.company.sector);
      read("source").querySelector("[data-entry-example]").textContent = ticker+".csv · "+(symbol || "Sector")+".csv · SPY.csv";
    }
    if (!event.target.matches("[data-entry-files]")) return;
    const files = Array.from(event.target.files || []);
    event.target.value="";
    if (files.length) void update(ticker,files,true);
  });
  let previous, previousSelected, cycle=0;
  async function refresh(force = false) {
    const collection = store.state.externalAnalyses || {};
    const panel = store.state.activePanel;
    if (!["home","external-report"].includes(panel) || document.hidden) return;
    const selected = active();
    if (!force && previous===collection && previousSelected===selected) return;
    previous = collection;
    previousSelected = selected;
    const turn = ++cycle;
    const tickers = Object.keys(collection).filter(t=>marketKey(t) && !["DEMO","FQC"].includes(t) && latest(t)
      && (!selected || t===selected || alertsEnabled(t)));
    if (selected && tickers.includes(selected)) tickers.unshift(...tickers.splice(tickers.indexOf(selected),1));
    const loaded = await Promise.all(tickers.map(loadMarket));
    if (!workspace.current() || turn!==cycle) return;
    if (loaded.some(Boolean) || force) paint();
    const close = lastCompletedSession();
    // Evaluate once after the feed responds. Do not generate a stale/ready
    // alert pair just because the previous close is still in the cache.
    let current = 0;
    async function worker() {
      while (workspace.current() && turn === cycle && current < tickers.length) {
        const ticker = tickers[current++];
        const key = marketKey(ticker);
        if (!key || jobs.has(key)) continue;
        const market=cachedMarket(ticker);
        if (canFetchTimingMarket() && market?.source!=="import" && (market?.asOf!==close || !market?.statements?.length) &&
            Date.now()-(attempted.get(key)||0)>=900000 && (selected===ticker || alertsEnabled(ticker))) {
          await update(ticker);
        } else evaluate(ticker);
      }
    }
    await Promise.all([worker(),worker()]);
  }
  const calendar = () => marketDate()+"|"+lastCompletedSession();
  let lastDay = calendar();
  const check = () => {
    if (document.hidden) return;
    const day = calendar();
    const changed=day!==lastDay;
    lastDay = day;
    if (changed) attempted.clear();
    previous=null;
    void refresh(changed);
  };
  store.subscribe((_,view)=>{ if (!view?.presentationOnly) void refresh(); });
  function accountChanged() {
    ++cycle;
    jobs.clear();
    attempted.clear();
    previous=null;
    if (!workspace.current()) return;
    if (["home","external-report"].includes(store.state.activePanel)) store.refreshPresentation();
    void refresh(true);
  }
  window.addEventListener("franklin:account-change",accountChanged);
  window.addEventListener("storage", e => {
    if (e.key===null || e.key==="franklinSupabaseSessionV1") accountChanged();
  });
  document.addEventListener("visibilitychange",check);
  window.addEventListener("pageshow",check);
  setInterval(check, 15*60*1000);
  void refresh();
}
