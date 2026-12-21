import { effectivePrice, hasV3Price, normalizedOwnerQuote } from "../timing/price.js";
import { getExternalAnalysis } from "../externalAnalysis/storage.js";
let reopen=false;
export function installReportPresentationEditor(store,root=document.getElementById("app")){
if(!store||!root||root.dataset.reportPresentationEditorInstalled==="true")return;
root.dataset.reportPresentationEditorInstalled="true";
const mount=()=>mountEditor(store,root); store.subscribe?.(mount); mount();
root.addEventListener("change",async e=>{
const dateInput=e.target.closest?.("[data-owner-next-earnings-date]");if(dateInput){const date=dateFieldValue(dateInput.value);if(dateInput.value.trim()&&!date)return notice(store,"موعد الإعلان يجب أن يكون تاريخًا صالحًا.");updateReports(store,(r,selected)=>selected?withPresentation(r,{nextEarningsDate:date||null}):r);return notice(store,date?"تم حفظ موعد الإعلان القادم.":"تم حذف موعد الإعلان القادم.");}
const input=e.target.closest?.("[data-owner-logo-input]"); if(!input)return;
const file=input.files?.[0]; if(!file)return;
if(!/^image\/(?:png|jpe?g|webp)$/i.test(String(file.type||"")))return notice(store,"اختر صورة PNG أو JPG أو WEBP.");
try{const logo=await resizeLogo(file);if(store.state.activePanel==="external-import"){updateImport(store,{companyLogoDataUrl:logo});return notice(store,"تم تجهيز الشعار وسيُحفظ مع التحليل.");}reopen=true;updateReports(store,(r,selected)=>selected||sameTicker(store,r)?withPresentation(r,{companyLogoDataUrl:logo}):r);notice(store,"تم حفظ شعار الشركة وإظهاره في المكتبة والتقرير.");}catch(error){notice(store,`تعذر حفظ الشعار: ${String(error?.message||error)}`);}
});
root.addEventListener("click",e=>{
if(e.target.closest?.("[data-owner-presentation-open]")){e.preventDefault();openDialog(root.querySelector("[data-owner-presentation-dialog]"));return;}
if(e.target.closest?.("[data-owner-presentation-close]")){e.preventDefault();closeDialog(root.querySelector("[data-owner-presentation-dialog]"));return;}
const save=e.target.closest?.("[data-owner-presentation-save]"),remove=e.target.closest?.("[data-owner-logo-remove]");if(!save&&!remove)return;
if(remove){if(store.state.activePanel==="external-import"){updateImport(store,{companyLogoDataUrl:null});return notice(store,"تم حذف الشعار من التحليل الجاري.");}reopen=true;updateReports(store,(r,selected)=>selected||sameTicker(store,r)?withPresentation(r,{companyLogoDataUrl:null}):r);return notice(store,"تم حذف شعار الشركة.");}
const pi=root.querySelector("[data-owner-current-price]"),mi=root.querySelector("[data-owner-morningstar-value]");const price=positive(pi?.value),morningstar=positive(mi?.value);
if(pi?.value.trim()&&price===null)return notice(store,"السعر الحالي يجب أن يكون رقمًا موجبًا.");if(mi?.value.trim()&&morningstar===null)return notice(store,"قيمة Morningstar يجب أن تكون رقمًا موجبًا.");
const changed=pi && pi.value !== pi.defaultValue;
if(store.state.activePanel==="external-import"){
  updateImport(store,{...(changed ? {currentPrice:price} : {}),morningstarFairValue:morningstar});
  return notice(store,"تم تجهيز السعر الحالي وقيمة Morningstar للحفظ مع التحليل.");
}
updateReports(store,(r,selected)=>{
  if(!selected)return r;
  const next=withPresentation(r,{morningstarFairValue:morningstar});
  if(!changed)return next;
  return price===null ? removeOverride(next) : withCurrentPrice(next,price);
});
closeDialog(root.querySelector("[data-owner-presentation-dialog]"));notice(store,"تم تحديث بيانات عرض الشركة.");
});}

function removeOverride(report) {
  if (!hasV3Price(report)) return report;
  const next = clone(report);
  delete next.metadata.ownerMarketPriceOverride;
  delete next.metadata.priceSeparated;
  return next;
}

export function withCurrentPrice(report = {}, currentPrice, options = {}) {
  const next = clone(report);
  if (!["string","number"].includes(typeof currentPrice)) return next;
  const price = positive(currentPrice);
  const asOf = options.asOf || new Date().toISOString().slice(0, 10);
  if (!price || !dateFieldValue(asOf)) return next;
  const quote = {value:price,asOf,sourceType:"User Provided",reason:options.reason||"Owner-entered market price"};
  if (hasV3Price(next)) {
    const candidate = { ...next, metadata: { ...next.metadata, ownerMarketPriceOverride:quote, priceSeparated:true } };
    return normalizedOwnerQuote(candidate) ? candidate : next;
  }
  // Legacy reports have no separately verifiable model. Preserve their display contract.
  const base = Number(next.fairValueSummary?.fairValueBase);
  next.fairValueSummary = {
    ...next.fairValueSummary,
    currentPrice:price,
    upsideDownsidePercent: Number.isFinite(base) && base > 0 ? (base/price-1)*100 : null,
    marginOfSafetyPercent: Number.isFinite(base) && base > 0 ? ((base-price)/base)*100 : null
  };
  next.metadata = { ...next.metadata, ownerMarketPriceOverride: quote };
  return next;
}
export function withPresentation(report={},patch={}){const next=clone(report);next.presentation={...(next.presentation||{}),...patch};if(patch.companyLogoDataUrl===null)delete next.presentation.companyLogoDataUrl;if(patch.morningstarFairValue===null)delete next.presentation.morningstarFairValue;if(patch.nextEarningsDate===null)delete next.presentation.nextEarningsDate;return next;}
function mountEditor(store,root){root.querySelector("[data-owner-presentation-editor]")?.remove();root.querySelector(".owner-presentation-edit-trigger-fallback")?.remove();if(store.state.activePanel==="external-import")return mountImport(store,root);if(store.state.activePanel!=="external-report")return;const report=selected(store),shell=root.querySelector(".external-report-shell");if(!report||!shell)return;const p=report.presentation||{},logo=p.companyLogoDataUrl;if(!root.querySelector("[data-owner-presentation-open]")){const x=document.createElement("div");x.className="owner-presentation-edit-trigger-fallback";x.innerHTML=`<button type="button" class="icon-btn" data-owner-presentation-open>${ar()?"تخصيص البطاقة":"Customize card"}</button>`;shell.prepend(x);}const d=document.createElement("dialog");d.className="owner-presentation-dialog owner-report-presentation-editor";d.dataset.ownerPresentationEditor="true";d.dataset.ownerPresentationDialog="true";d.innerHTML=`<div class="owner-presentation-dialog-shell"><header class="owner-presentation-dialog-head"><strong>${ar()?"تحرير بيانات عرض الشركة":"Edit company display"}</strong><button type="button" data-owner-presentation-close>×</button></header><div class="owner-presentation-grid"><div class="owner-logo-control"><span class="owner-logo-preview">${logo?`<img src="${esc(logo)}" alt="">`:esc(String(report.company?.ticker||"—").slice(0,3))}</span><label>${ar()?"شعار الشركة":"Company logo"}<input type="file" accept="image/png,image/jpeg,image/webp" data-owner-logo-input></label>${logo?`<button type="button" data-owner-logo-remove>${ar()?"حذف":"Remove"}</button>`:""}</div><label><span>${ar()?"السعر اليدوي":"Manual price"}</span><input type="number" min="0.0001" step="0.01" inputmode="decimal" data-owner-current-price placeholder="${fieldValue(report.fairValueSummary?.currentPrice)}" value="${fieldValue(hasV3Price(report)?normalizedOwnerQuote(report)?.value:effectivePrice(report))}"></label><label><span>Morningstar</span><input type="number" min="0.0001" step="0.01" inputmode="decimal" data-owner-morningstar-value value="${fieldValue(p.morningstarFairValue)}"></label><button type="button" class="primary-btn" data-owner-presentation-save>${ar()?"حفظ":"Save"}</button></div></div>`;shell.append(d);if(reopen){reopen=false;requestAnimationFrame(()=>{if(!d.open&&document.contains(d))openDialog(d);});}}
function mountImport(store,root){const panel=root.querySelector(".external-import-panel"),anchor=panel?.querySelector(".analysis-customization-slot");if(!panel||!anchor)return;const draft=store.state.externalImport?.draftReport,owner=store.state.externalImport?.ownerPresentation||{};if(!draft)return;if(draft&&reportNeedsOwnerPresentation(draft,owner)){updateImport(store,{});return;}const logo=owner.companyLogoDataUrl??draft?.presentation?.companyLogoDataUrl,price=owner.currentPrice??(hasV3Price(draft)?normalizedOwnerQuote(draft)?.value:effectivePrice(draft)),morningstar=owner.morningstarFairValue??draft?.presentation?.morningstarFairValue;const section=document.createElement("details");section.className="owner-presentation-editor owner-import-presentation-editor";section.dataset.ownerPresentationEditor="true";section.innerHTML=`<summary>تخصيص بطاقة الشركة <small>اختياري</small></summary><div class="owner-presentation-visible-head"><strong>بيانات بطاقة الشركة</strong><small>يمكنك تعديلها لاحقًا من التقرير</small></div><div class="owner-presentation-grid"><div class="owner-logo-control"><span class="owner-logo-preview">${logo?`<img src="${esc(logo)}" alt="">`:esc(String(draft?.company?.ticker||store.state.externalImport?.tickerHint||"LOGO").slice(0,4))}</span><label>إضافة شعار الشركة<input type="file" accept="image/png,image/jpeg,image/webp" data-owner-logo-input></label>${logo?'<button type="button" data-owner-logo-remove>حذف</button>':""}</div><label><span>السعر الحالي القابل للتعديل</span><input type="number" min="0.0001" step="0.01" inputmode="decimal" data-owner-current-price placeholder="${fieldValue(draft?.fairValueSummary?.currentPrice)}" value="${fieldValue(price)}"></label><label><span>سعر Morningstar اليدوي</span><input type="number" min="0.0001" step="0.01" inputmode="decimal" data-owner-morningstar-value value="${fieldValue(morningstar)}"></label><button type="button" class="primary-btn" data-owner-presentation-save>تثبيت بيانات البطاقة</button></div>`;anchor.insertAdjacentElement("afterend",section);}
function updateImport(store,patch){const ext=store.state.externalImport||{},current=ext.ownerPresentation||{},ownerPresentation={...current,...patch};if(patch.companyLogoDataUrl===null)delete ownerPresentation.companyLogoDataUrl;if(patch.morningstarFairValue===null)delete ownerPresentation.morningstarFairValue;if(patch.currentPrice===null)delete ownerPresentation.currentPrice;let draftReport=ext.draftReport;if(draftReport&&patch.currentPrice===null)draftReport=removeOverride(draftReport);if(draftReport)draftReport=applyOwner(draftReport,ownerPresentation);if(draftReport&&ownerPresentation.currentPrice&&effectivePrice(draftReport)!==ownerPresentation.currentPrice)delete ownerPresentation.currentPrice;store.set({externalImport:{...ext,ownerPresentation,draftReport}});}
function applyOwner(report,owner){let next=report,p={};if(Object.hasOwn(owner,"companyLogoDataUrl"))p.companyLogoDataUrl=owner.companyLogoDataUrl;if(Object.hasOwn(owner,"morningstarFairValue"))p.morningstarFairValue=owner.morningstarFairValue;if(Object.keys(p).length)next=withPresentation(next,p);if(owner.currentPrice&&owner.currentPrice!==normalizedOwnerQuote(next)?.value)next=withCurrentPrice(next,owner.currentPrice);return next;}
function reportNeedsOwnerPresentation(report,owner){if(Object.hasOwn(owner,"companyLogoDataUrl")&&report.presentation?.companyLogoDataUrl!==owner.companyLogoDataUrl)return true;if(Object.hasOwn(owner,"morningstarFairValue")&&Number(report.presentation?.morningstarFairValue)!==Number(owner.morningstarFairValue))return true;if(owner.currentPrice&&Number(effectivePrice(report))!==Number(owner.currentPrice))return true;return false;}
function updateReports(store,updater){const s=reportSelection(store),ticker=String(s.ticker||"").toUpperCase(),c=store.state.externalAnalyses||{},list=c[ticker]||[],id=selected(store)?.id;store.set({externalAnalyses:{...c,[ticker]:list.map(r=>updater(r,r.id===id))}});}
function selected(store){const s=reportSelection(store);return getExternalAnalysis(store.state.externalAnalyses||{},s.ticker,s.reportId||"latest");}
function reportSelection(store){if(store.state.activePanel==="quarterly-scorecard"){const s=store.state.quarterlyScorecard||{};return{ticker:s.originTicker||s.ticker,reportId:s.originReportId||"latest"};}return store.state.externalReportSelection||{};}
function sameTicker(store,r){return String(r.company?.ticker||"").toUpperCase()===String(reportSelection(store).ticker||"").toUpperCase();}
function positive(v){if(v===null||v===undefined||String(v).trim()==="")return null;const n=Number(v);return Number.isFinite(n)&&n>0?n:null;}
export function fieldValue(v){if(v===null||v===undefined||String(v).trim()==="")return "";const n=Number(v);return Number.isFinite(n)&&n>0?String(n):"";}
export function dateFieldValue(v){const clean=String(v??"").trim();if(!clean)return "";if(!/^\d{4}-\d{2}-\d{2}$/.test(clean))return "";const date=new Date(`${clean}T00:00:00Z`);return Number.isNaN(date.getTime())||date.toISOString().slice(0,10)!==clean?"":clean;}
function notice(store,text){store.set({notice:text});}
function clone(v){return typeof structuredClone==="function"?structuredClone(v):JSON.parse(JSON.stringify(v));}
function ar(){return document.documentElement.dir==="rtl"||String(document.documentElement.lang||"").toLowerCase().startsWith("ar");}
function esc(v){return String(v??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#039;");}
function openDialog(dialog){if(!dialog||dialog.open)return;if(typeof dialog.showModal==="function")dialog.showModal();else dialog.setAttribute("open","");}
function closeDialog(dialog){if(!dialog)return;if(typeof dialog.close==="function")dialog.close();else dialog.removeAttribute("open");}
function resizeLogo(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(new Error("تعذر قراءة الصورة."));reader.onload=()=>{const image=new Image();image.onerror=()=>reject(new Error("ملف الصورة غير صالح."));image.onload=()=>{const size=256,canvas=document.createElement("canvas");canvas.width=size;canvas.height=size;const ctx=canvas.getContext("2d"),scale=Math.min(size/image.naturalWidth,size/image.naturalHeight),w=image.naturalWidth*scale,h=image.naturalHeight*scale;ctx.clearRect(0,0,size,size);ctx.drawImage(image,(size-w)/2,(size-h)/2,w,h);resolve(canvas.toDataURL("image/png",.92));};image.src=String(reader.result||"");};reader.readAsDataURL(file);});}
function autoInstall(){if(typeof window==="undefined"||typeof document==="undefined")return;const install=()=>window.__equityResearchStore&&installReportPresentationEditor(window.__equityResearchStore,document.getElementById("app"));if(window.__equityResearchStore)install();else window.addEventListener("franklin:boot-ready",install,{once:true});}
autoInstall();
