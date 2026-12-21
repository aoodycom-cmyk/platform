const escape = text => String(text ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);
const figure = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 8 });
const display = number => Number.isFinite(number) ? figure.format(number) : "—";

function rowView(row, ar) {
  const labels = new Map([
    ["eps", ar ? "ربحية السهم" : "EPS"], ["revenue", ar ? "الإيرادات" : "Revenue"],
    ["ebitda", "EBITDA"], ["fcf", ar ? "التدفق النقدي الحر" : "Free cash flow"]
  ]);
  const metric = labels.get(row.metric) || row.label || row.metric;
  const trend = row.comparable ? row.trend : null;
  const tone = trend === "up" ? "positive" : trend === "down" ? "negative" : "neutral";
  const direction = trend === "up" ? (ar ? "ارتفاع" : "Up") : trend === "down" ? (ar ? "انخفاض" : "Down")
    : trend === "flat" ? (ar ? "ثابت" : "Flat") : (ar ? "غير متاح" : "Unavailable");
  const delta = trend && Number.isFinite(row.changePercent)
    ? new Intl.NumberFormat("en-US", { signDisplay: "exceptZero", maximumFractionDigits: 2, style: "percent" }).format(row.changePercent / 100) : "";
  const updated = row.updatedSnapshotDate || "—";
  const previous = row.previousSnapshotDate || "—";
  const comparison = row.conflict ? (ar ? "قيم متعارضة" : "Conflicting values")
    : row.comparable ? "" : (ar ? "بيانات المقارنة غير مكتملة" : "Incomplete comparison");
  const details = [row.accountingBasis, row.sourceId, comparison].filter(Boolean);
  return `<div class="estimate-revision-row ${tone}" style="display:block;overflow-wrap:anywhere">
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:6px;flex-wrap:wrap">
      <span><bdi>${escape(metric)}</bdi> · <bdi>${escape(row.period || (ar ? "فترة غير متاحة" : "Period unavailable"))}</bdi></span>
      <strong>${direction} <bdi dir="ltr">${escape(delta)}</bdi></strong>
    </div>
    <div><bdi dir="ltr">${display(row.previousEstimate)} → ${display(row.currentEstimate)}</bdi> <bdi>${escape(row.unit)}</bdi></div>
    <small><bdi dir="ltr">${escape(previous)} → ${escape(updated)}</bdi> ${details.map(detail => ` · <bdi>${escape(detail)}</bdi>`).join("")}</small>
  </div>`;
}

export function revisionView(revisions, ar = true) {
  if (!Array.isArray(revisions?.rows)) return "";
  const groups = [
    ["consensus", ar ? "إجماع المحللين" : "Analyst consensus"],
    ["guidance", ar ? "توجيهات الإدارة" : "Management guidance"],
    ["unknown", ar ? "توقعات غير مصنفة" : "Other estimates"]
  ];
  return groups.map(([kind, label]) => {
    const rows = revisions.rows.filter(row => row?.kind === kind);
    if (!rows.length) return "";
    const render = items => items.map(row => rowView(row, ar)).join("");
    const more = rows.length - 3;
    return `<div class="estimate-revisions-card">
      <div class="estimate-revisions-head"><strong>${label}</strong></div>
      <div class="estimate-revision-rows">${render(rows.slice(0, 3))}
      ${more > 0 ? `<details><summary>${ar ? "بقية التحديثات" : "More updates"} (${more})</summary>${render(rows.slice(3))}</details>` : ""}</div>
    </div>`;
  }).join("");
}
