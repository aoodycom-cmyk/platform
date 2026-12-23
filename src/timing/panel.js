import { statusLabel } from "./decision.js";
import { cachedMarket } from "./marketStore.js";
import { sectorETF, canFetchTimingMarket, SECTOR_SYMBOLS } from "./provider.js";
import { getJournal, getStats, alertsEnabled } from "./journal.js";

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[ch]);
const bidi = s => '<bdi dir="ltr">' + esc(s) + '</bdi>';
const local = ar => (a, e) => ar ? a : e;
const fmt = (n, suffix = "", digits = 2) => Number.isFinite(n) ? bidi(n.toLocaleString("en-US",{maximumFractionDigits:digits}) + suffix) : "—";
const percent = n => fmt(n, "%", 1);
const usd = v => Number.isFinite(v) ? bidi("$" + v.toFixed(v < 1 ? 4 : 2)) : "—";
const metric = (label, value) => '<div><dt>' + label + '</dt><dd>' + value + '</dd></div>';
const details = (key, title, body) => '<details data-entry-detail="' + key + '"><summary>' + title + '</summary><div class="ft-body">' + body + '</div></details>';
const button = (key,label,extra="") => '<button type="button" data-entry-action="' + key + '" ' + extra + '>' + label + '</button>';
export function priceLabel(source, ar) {
  const t = local(ar);
  if (source === "manual") return t("سعر يدوي","Manual price");
  if (source === "market") return t("آخر إغلاق متاح", "Last available close");
  if (source === "quote") return t("آخر سعر متاح","Latest quote");
  return t("سعر وقت التحليل","Price at analysis");
}

function chart(bars, entry, ar) {
  const t = local(ar);
  const rows = bars.filter(b => b.date <= entry.technicalAsOf).slice(-60);
  if (rows.length < 20) return "";
  const prices = rows.map(b => b.close);
  const {support, resistance} = entry.indicators;
  if (![...prices,support,resistance].every(Number.isFinite)) return "";
  const low = Math.min(support,...prices), high = Math.max(resistance,...prices);
  const y = p => (92 - 83*(p-low)/(high-low || 1)).toFixed(2);
  const points = prices.map((p,i)=> (i * 316 / (prices.length-1)).toFixed(2)+","+y(p)).join(" ");
  const volumes = rows.map(b => b.volume);
  const highest = Math.max(...volumes);
  const label = t("الإغلاق وحجم التداول","Close and volume");
  return `<figure class="ft-chart"><figcaption>${label} · ${rows.length} ${t("جلسة","sessions")}</figcaption>
    <svg viewBox="0 0 316 127" role="img" aria-label="${label}" dir="ltr">
      <path d="M0 ${y(support)}H316 M0 ${y(resistance)}H316" stroke="currentColor" stroke-dasharray="3 4" opacity=".54" fill="none"/>
      <polyline points="${points}" stroke="var(--experience-accent)" stroke-width="2" stroke-linejoin="round" fill="none"/>
      ${volumes.map((v,i)=>`<path d="M${((i+.5)*316/volumes.length).toFixed(2)} 126 v-${(25*v/highest).toFixed(2)}" stroke="currentColor" stroke-width="3" opacity=".52"/>`).join("")}
    </svg><div dir="ltr">${bidi(rows[0].date)}${bidi(rows.at(-1).date)}</div></figure>`;
}

function technical(market, entry, ar) {
  const t = local(ar);
  const i = entry.indicators;
  if (!market || !Number.isFinite(i.ma200)) return "";
  const weekly = {up:t("صاعد","Up"), down:t("هابط","Down"), flat:t("عرضي","Sideways")}[i.weeklyTrend] || "—";
  const facts = [
    [t("الاتجاه الأسبوعي","Weekly trend"), weekly], [t("الحجم النسبي","Relative volume"),fmt(i.relativeVolume,"×")],
    [t("دعم 20 جلسة","20-day support"),usd(i.support)], [t("مقاومة 20 جلسة","20-day resistance"),usd(i.resistance)],
    [t("مقابل القطاع","vs sector")+" "+bidi(market.sectorSymbol || "—"),fmt(i.vsSector,t(" ن.م."," pp"))],
    [t("مقابل السوق","vs market")+" SPY",fmt(i.vsMarket,t(" ن.م."," pp"))],
    ["MA 20",usd(i.ma20)],["MA 50",usd(i.ma50)],["MA 200",usd(i.ma200)],["ATR 14",usd(i.atr)],
    ["RSI 14",fmt(i.rsi)],["MACD",fmt(i.macd,"",3)],[t("خط الإشارة","Signal line"),fmt(i.macdSignal,"",3)],
    [t("تركز الحجم التقريبي","Est. volume node"),usd(i.volumeNode)]
  ];
  return details("technical",t("الرسم والمؤشرات الفنية","Chart and technicals"),
    chart(market.bars,entry,ar) + '<dl class="ft-grid">'+facts.map(pair=>metric(...pair)).join("")+
    '</dl><p>'+ t("الفروق بالنقاط المئوية خلال 20 جلسة. الخطان المتقطعان للدعم والمقاومة. تركز الحجم تقدير من إغلاقات 60 جلسة.","Excess return in percentage points over 20 sessions. Dashed lines show support and resistance. Volume clustering uses 60 daily closes.") +'</p>');
}

function journal(ticker, ar) {
  const t = local(ar);
  const stats = getStats(ticker), enabled = alertsEnabled(ticker);
  const labels = { pending:t("بانتظار الافتتاح","Pending"), open:t("مفتوحة","Open"), missed:t("فاتت","Missed"),
    failed:t("كُسر مستوى الإلغاء","Invalidated"), completed:t("مكتملة","Closed"), unknown:t("بيانات ناقصة","Incomplete") };
  const events = getJournal(ticker);
  const rows = events.map(e=>`<li><div><strong>${statusLabel(e.status,ar)}</strong> · ${usd(e.price)} · ${bidi(e.at.slice(0,10))}</div>
    <p>${esc(ar ? e.reason : e.reasonEn)}</p>${e.outcome ? `<div>${labels[e.outcome.status]} · ${percent(e.outcome.returnPct)} · SPY ${percent(e.outcome.spyPct)}</div>` : ""}</li>`);
  return details("history",t("سجل الإشارات والتنبيهات","Signal history and alerts") + (stats.unread ? " · "+stats.unread : ""),
    `<div class="ft-tools">${button("alerts",enabled ? t("إيقاف التنبيه","Mute alerts") : t("نبّهني عند التغيّر","Alert on change"),'aria-pressed="'+enabled+'"')}
     ${stats.unread ? button("read",t("تمت القراءة","Mark read")) : ""}</div>
    <p>${t("التنبيهات داخل التطبيق على هذا الجهاز عند تحديث البيانات. يُحفظ آخر 100 تغيّر للسهم.","In-app alerts on this device when data refreshes. The latest 100 changes are retained.")}</p>
    ${stats.ready ? `<dl class="ft-grid">${metric(t("إشارات الدخول","Entry signals"),stats.ready)}${metric(t("الفرص الفائتة","Missed"),stats.missed)}
    ${metric(t("متوسط العائد المغلق","Mean closed return"),percent(stats.averagePct))}${metric(t("الفرق عن السوق","Excess vs SPY"),fmt(stats.averageExcessPct,t(" ن.م."," pp")))}</dl>
    <p>${t("محاكاة من الافتتاح التالي داخل النطاق حتى 126 جلسة أو الافتتاح التالي لكسر الإلغاء. تستبعد الرسوم والتوزيعات، وتستند إلى الإشارات المرصودة هنا فقط.","Simulation from the next open in range for 126 sessions or until the open following invalidation. Excludes fees and dividends. Only locally observed signals are included.")}</p>` : ""}
    <ol>${rows.slice(0,5).join("")}</ol>${rows.length>5 ? details("older",t("السجل السابق","Earlier"),"<ol>"+rows.slice(5).join("")+"</ol>") : ""}
    ${events.length ? "" : '<p>'+t("لم تُسجّل تغييرات بعد.","No changes recorded yet.")+'</p>'}`);
}

function controls(report, market, ar) {
  const t = local(ar), ticker = report.company.ticker;
  const sector = market?.sectorSymbol || sectorETF(report.company.sector);
  const connected = canFetchTimingMarket();
  return details("source",t("تحديث بيانات السوق","Market data"),
    `<label>${t("مرجع القطاع","Sector proxy")}
    <select data-entry-sector><option value="">${t("تلقائي","Auto")}</option>
    ${SECTOR_SYMBOLS.map(s=>'<option '+(sector===s ? "selected" : "")+'>'+s+'</option>').join("")}</select></label>
    <div class="ft-tools">
    ${connected ? button("refresh",t("تحديث الإغلاق","Refresh close")) : ""}
    ${button("files",t("استيراد الأسعار","Import prices"))}${button("template",t("قالب CSV","CSV template"))}
    <input hidden type="file" multiple accept=".csv,.json,text/csv,application/json" data-entry-files></div>
    <p>${connected ? t("يجري التحديث عند فتح التطبيق بعد الإغلاق إذا توفر اتصال الخادم.","Auto-refreshes after close when the server is available.") : t("التحديث الآلي غير مفعّل على هذه النسخة. استورد سجل الإغلاق محليا.","Automatic refresh is unavailable here. Import closing prices locally.")}</p>
    <p>${t("استخدم 200 جلسة مكتملة على الأقل بالدولار بعد ضبط التجزئات. ارفع ملف CSV موحدا بعمود الرمز أو ثلاثة ملفات بأسماء الرموز.","Use at least 200 complete split-adjusted USD sessions. Import one combined CSV with Symbol or three files named for their tickers.")}</p>
    <p dir="ltr" data-entry-example>${esc(ticker)}.csv · ${esc(sector||"Sector")}.csv · SPY.csv</p>
    <p dir="ltr">Symbol, Date, Open, High, Low, Close, Volume<br>YYYY-MM-DD</p>
    ${market ? button("clear",t("مسح بيانات الأسعار","Clear price data")) : ""}`);
}

export function timingPanel(report, entry, ar, market = cachedMarket(report.company.ticker)) {
  const t = local(ar);
  if (entry.status === "archive") return '<p class="ft-historical">'+t("هذا تقرير سابق. افتح أحدث تقرير لمتابعة التوقيت.","Past report. Open the latest analysis for entry timing.")+'</p>';
  const ticker = report.company.ticker, raw = report.decision || {};
  const readonly = globalThis.window?.__FRANKLIN_AUDIT_MODE?.readOnly || ["DEMO","FQC"].includes(ticker);
  const restriction = entry.verdict === "REVIEW";
  const showPlan = !restriction && ["prepare","ready","extended","watch"].includes(entry.status) && Number.isFinite(entry.entryLow);
  const reason = ar ? entry.reason : entry.reasonEn;
  const c = report.catalysts?.[0];
  const catalyst = typeof c === "string" ? c : [c?.title,c?.timeframe].filter(Boolean).join(" · ");
  const revision = report.estimateRevisions?.rows?.find(row=>row.comparable && row.kind==="consensus" && ["eps","revenue"].includes(row.metric));
  const check = (label, key) => {
    const pass = entry.checks[key];
    return '<li><span>'+label+'</span><strong data-pass="'+String(pass)+'">'+(pass == null ? t("غير متاح","Missing") : pass ? t("تحقق","Met") : t("لم يتحقق","Unmet"))+'</strong></li>';
  };
  const source = market?.source==="FMP" ? "FMP" : t("ملف مستورد","Imported file");
  const item = (title, value) => value ? '<p><strong>'+title+'</strong> · '+esc(String(value).slice(0,340))+'</p>' : "";
  const cap = entry.valueCap;
  const waiting = !restriction && Number.isFinite(cap) && entry.price > cap && ["missing","stale"].includes(entry.status);
  const hint = waiting ? t("السعر أعلى من حد هامش الأمان. راقب","Above the margin-of-safety ceiling. Watch") + " " + usd(cap) + " · " : "";
  const summary = statusLabel(entry.status,ar);
  return `<details class="ft-timing" data-entry-detail="main" data-entry-ticker="${esc(ticker)}" data-entry-state="${entry.status}">
    <summary><span>${t("توقيت الدخول","Entry timing")} <b>${summary}</b></span><small>${hint}${esc(reason)}</small></summary>
    <div class="ft-body">
    <p>${t("قرار التحليل الأصلي","Original research")} · ${esc(raw.action || "—")} · ${bidi(report.analysisDate || "—")}</p>
    ${entry.technicalAsOf ? '<p>'+source+" · "+t("آخر جلسة","Last session")+" "+bidi(entry.technicalAsOf)+'</p>' : ""}
    ${entry.revenueCheck === "MATCH" ? "<p>"+t("طابقت إيرادات الربع بيانات المزوّد.","Quarterly revenue matches the provider.")+"</p>"
      : market?.source === "import" ? "<p>"+t("بيانات مستوردة. راجع الإيرادات والإفصاحات بصورة مستقلة.","Imported prices. Check revenue and filings independently.")+"</p>" : ""}
    ${!restriction ? `<dl class="ft-grid">${metric(t("هامش الأمان","Safety margin"),percent(entry.marginPct))}
      ${metric(t("سقف الخصم 20%","20% discount cap"),usd(cap))}
      ${showPlan ? metric(t("الدخول فوق","Entry above"),usd(entry.entryLow))+metric(t("بحد أقصى","Through"),usd(entry.entryHigh))+
        metric(t("إلغاء بإغلاق دون","Invalidate on close below"),usd(entry.invalidation))+
        metric(t("جلسات متبقية","Sessions left"),entry.sessionsLeft ?? t("لم تبدأ","Not triggered")) : ""}
      </dl>${entry.triggerDate ? '<p>'+t("تاريخ الإشارة","Signal date")+' · '+bidi(entry.triggerDate)+'</p>' : ""}
      ${showPlan && !entry.triggerDate ? '<p>'+t("النطاق تقديري حتى تأكيد الإغلاق.","Indicative range until confirmation.")+'</p>' : ""}
      <ul class="ft-checks">${check(t("هامش أمان 20%","20% safety margin"),"value")}${check(t("الاتجاه اليومي والأسبوعي","Daily and weekly trend"),"trend")}
        ${check(t("اختراق آخر إغلاق","Latest close breakout"),"breakout")}${check(t("حجم آخر جلسة ×1.5","Latest volume ×1.5"),"volume")}
        ${check(t("تفوق على القطاع","Beats sector"),"sector")}${check(t("تفوق على سوق صاعد","Beats rising market"),"market")}</ul>` : ""}
    ${technical(market,entry,ar)}
    ${details("context", t("المحفزات وشروط المراجعة","Catalysts and review triggers"),
      item(t("موعد النتائج","Earnings date"),entry.nextEarningsDate || t("غير محدد","Not specified")) +
      item(t("محفز تحت المتابعة","Catalyst"),catalyst) +
      (revision ? '<p>'+t("تغير الإجماع","Consensus change")+' · '+esc(revision.metric)+' · '+esc(revision.period)+' · '+percent(revision.changePercent)+'</p>' : "") +
      item(t("ما يدعم الترقية","Upgrade"),raw.upgradeTriggers?.[0]) + item(t("ما يضعف الفرضية","Downgrade"),raw.downgradeTriggers?.[0] || raw.mainRisk))}
    ${readonly ? "" : controls(report,market,ar)+journal(ticker,ar)}
    ${details("rules",t("منهج الإشارة","Method"),'<p>'+t("نختبر شراء أو تعزيز التقرير المتحقق منه خلال 100 يوم من التقييم. نشترط اتجاها صاعدا، وتفوقا على القطاع والسوق، وإغلاقا فوق أعلى سعر في 20 جلسة سابقة بحجم 1.5 ضعف متوسطها. تتوقف الإشارة قبل النتائج المسجلة بثلاثة أيام وحتى المراجعة.","Requires verified BUY or ADD within 100 days, rising trend, sector and market strength, and a break of the prior 20-session high with 1.5× average volume. Paused from three days before scheduled earnings until review.")+'</p><p>'+t("صلاحية الاختراق خمس جلسات. سقف الدخول هو الأدنى بين خصم 20%، والمقاومة مضافا إليها متوسط المدى الحقيقي، وسعر يترك عائدا محتملا ضعف المخاطرة حتى مستوى الإلغاء. راجع سعر التنفيذ. هذه قواعد تجريبية ولا تضمن عائدا.","Five-session window. Entry is capped by a 20% discount, resistance plus one ATR, and at least 2:1 upside to risk. Check execution price. Experimental rules do not guarantee returns.")+'</p>')}
    </div></details>`;
}
