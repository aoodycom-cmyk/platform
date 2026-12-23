import { reportPeriodFromV3Identity } from "./v3Contract.js";
import { normalizeFiscalQuarterPeriod } from "./fiscalQuarterPeriod.js";
import { snapshotRevaluationContext } from "./revaluationContext.js";

export function franklinV3ToExternalReport(input = {}, rawAnalysis = "", options = {}) {
  const identity = input.reportIdentity || {};
  const company = input.company || {};
  const valuation = input.valuation || {};
  const current = valuation.current || {};
  const latestQuarter = input.latestQuarter || {};
  const businessQuality = input.businessQuality || {};
  const nextRequirements = input.nextRequirements || {};
  const previousEvaluation = input.previousRequirementsEvaluation || null;
  const reportPeriod = reportPeriodFromV3Identity(identity);
  const tradingCurrency = company.tradingCurrency || input.marketPrice?.currency || current.currency || "USD";
  const thesisSummary = input.thesis?.updatedSummary || input.thesis?.changeReason || input.thesis?.previousSummary || null;
  const previousAssessment = assessmentFromV3(previousEvaluation?.assessment, previousEvaluation?.requirements);
  const financialVerification = options.v3Validation?.financialVerification || null;

  return {
    source: "ChatGPT",
    analysisDate: normalizeDate(identity.analysisDate),
    reportPeriod,
    company: {
      ticker: identity.ticker,
      name: identity.companyName,
      sector: company.sector,
      industry: company.industry,
      currency: tradingCurrency
    },
    companyProfile: normalizeCompanyProfile(input.companyProfile),
    companyGlossary: normalizeCompanyGlossary(input.companyGlossary),
    dataQuality: financialVerification ? {
      ...(input.dataQuality || {}),
      modelReportedScore: input.dataQuality?.score ?? null,
      score: financialVerification.derivedDataQualityScore,
      verificationBasis: "Declared material-input provenance coverage; source content was not externally verified."
    } : (input.dataQuality || null),
    market: {
      priceAtAnalysis: input.marketPrice?.value ?? null
    },
    scores: {
      quality: externalScore(businessQuality.score),
      growth: externalScore(businessQuality.components?.growth),
      valuation: null,
      risk: null,
      moat: externalScore(businessQuality.components?.competitiveAdvantage),
      management: externalScore(businessQuality.components?.management)
    },
    fairValueSummary: {
      fairValueLow: current.bear ?? null,
      fairValueBase: current.base ?? null,
      fairValueHigh: current.bull ?? null,
      probabilityWeightedFairValue: current.probabilityWeighted ?? null,
      currentPrice: input.marketPrice?.value ?? null,
      upsideDownsidePercent: valuation.upsideToBasePct ?? null,
      marginOfSafetyPercent: valuation.marginOfSafetyPct ?? null,
      confidenceLevel: current.confidence ?? null
    },
    valuationMethodology: valuation.methodology || null,
    valuationResults: Array.isArray(valuation.valuationResults) ? valuation.valuationResults : [],
    forecastAssumptions: input.forecast || null,
    financialHighlights: financialHighlightsFromLatestQuarter(latestQuarter),
    growthHighlights: growthHighlightsFromLatestQuarter(latestQuarter),
    quality: {
      summary: businessQuality.explanation || null,
      strengths: narrativeBullets(input.strengths),
      weaknesses: narrativeBullets(input.weaknesses),
      moat: businessQuality.components?.competitiveAdvantage ?? null,
      profitability: businessQuality.components?.profitability ?? null,
      balanceSheet: businessQuality.components?.balanceSheet ?? null,
      capitalAllocation: businessQuality.components?.capitalAllocation ?? null,
      earningsQuality: null
    },
    risks: Array.isArray(input.risks) ? input.risks : [],
    catalysts: Array.isArray(input.catalysts) ? input.catalysts : [],
    thesis: {
      shortSummary: thesisSummary,
      fullSummary: input.thesis?.updatedSummary || null
    },
    decision: financialVerification ? {
      ...(input.decision || {}),
      modelReportedConfidence: input.decision?.confidence ?? null,
      confidence: input.decision?.confidence ?? null
    } : (input.decision || {}),
    guidance: Array.isArray(latestQuarter.guidance) ? latestQuarter.guidance : [],
    monitoringChecklist: Array.isArray(input.monitoringChecklist) ? input.monitoringChecklist : [],
    estimateRevisions: estimateRevisionsFromForecast(input.forecast, input.sources, identity.analysisDate),
    companySpecificKpis: companyKpisFromLatestQuarter(latestQuarter),
    priceTargetRequirements: nextRequirementsFromV3(nextRequirements, reportPeriod, identity),
    previousRequirementsEvaluation: previousEvaluationFromV3(previousEvaluation, input, reportPeriod, {
      previousSet: options.currentReport?.priceTargetRequirements || null
    }),
    requirementsAssessment: previousAssessment,
    scenarios: valuation.scenarios || {},
    primaryValuationMethod: valuation.methodology?.primaryMethod || null,
    valuationSelectionReason: valuation.methodology?.selectionReason || null,
    sources: sourcesFromV3(input.sources),
    rawAnalysis,
    rawAnalysisOriginal: rawAnalysis,
    metadata: {
      nativeSchemaVersion: input.schemaVersion,
      nativeMethodologyVersion: input.methodologyVersion,
      analysisType: input.analysisType || null,
      franklinV3Report: input,
      financialVerification,
      confidenceBasis: "ANALYST_ESTIMATE",
      revaluationContext: input.analysisType === "EARNINGS_REVALUATION" ? snapshotRevaluationContext(options.currentReport) : null,
      sourceVerification: financialVerification?.sourceVerification || null,
      franklinV3: {
        schemaVersion: input.schemaVersion,
        methodologyVersion: input.methodologyVersion,
        analysisType: input.analysisType || null,
        previousAnalysisId: identity.previousAnalysisId || null,
        previousRequirementSetId: identity.previousRequirementSetId || null,
        reviewStatus: valuation.reviewStatus || null,
        thesisStatus: input.thesis?.status || null,
        valuationBridge: valuation.valuationBridge || null,
        fiscalQuarter: identity.fiscalQuarter || null,
        fiscalYear: identity.fiscalYear ?? null,
        periodEndDate: identity.periodEndDate || null,
        earningsReleaseDate: identity.earningsReleaseDate || null,
        reportingCurrency: company.reportingCurrency || null,
        tradingCurrency,
        securityUnit: company.securityUnit || current.securityUnit || null,
        marketPrice: input.marketPrice || null
      }
    }
  };
}

function normalizeCompanyGlossary(value) {
  return (Array.isArray(value) ? value : [])
    .filter((item) => item && (item.termAr || item.termEn))
    .map((item) => ({
      termAr: item.termAr || null,
      termEn: item.termEn || null,
      plainExplanationAr: item.plainExplanationAr || null,
      whyItMattersAr: item.whyItMattersAr || null
    }));
}

function nextRequirementsFromV3(value = {}, reportPeriod, identity = {}) {
  const targetQuarter = normalizeFiscalQuarterPeriod(value.targetQuarter);
  return {
    requirementSetId: value.requirementSetId || null,
    mode: value.mode || null,
    currentJustifiedValue: value.currentJustifiedValue ?? null,
    targetValue: value.targetValue ?? null,
    nextTargetValue: value.targetValue ?? null,
    targetScenario: value.targetScenario || null,
    targetDescription: value.targetDescription || null,
    summary: value.summary || null,
    createdAt: identity.analysisDate || null,
    previousQuarter: normalizeFiscalQuarterPeriod(value.previousQuarter || reportPeriod),
    targetQuarter,
    earningsPeriod: targetQuarter,
    requirements: requirementsFromV3(value.requirements, { future: true }),
    requirementsAssessment: {
      weightedAchievement: null,
      reportedRequirements: null,
      totalRequirements: Array.isArray(value.requirements) ? value.requirements.length : null,
      passed: null,
      failed: null,
      exceeded: null,
      partiallyPassed: null,
      notReported: Array.isArray(value.requirements) ? value.requirements.length : null,
      overallStatus: "NOT_REPORTED",
      summary: null
    }
  };
}

function previousEvaluationFromV3(value, input = {}, reportPeriod = null, options = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const assessment = assessmentFromV3(value.assessment, value.requirements);
  return {
    requirementSetId: value.requirementSetId || input.reportIdentity?.previousRequirementSetId || null,
    ticker: input.reportIdentity?.ticker || null,
    earningsPeriod: reportPeriod,
    createdAt: null,
    createdFromAnalysisId: input.reportIdentity?.previousAnalysisId || null,
    targetValue: null,
    targetScenario: null,
    targetDescription: null,
    summary: value.assessment?.summary || null,
    matchType: "franklin_v3_canonical",
    previousQuarter: normalizeFiscalQuarterPeriod(value.previousQuarter),
    targetQuarter: normalizeFiscalQuarterPeriod(value.targetQuarter || reportPeriod),
    requirements: requirementsFromV3(value.requirements, { future: false, frozenDefinitions: options.previousSet?.requirements }),
    requirementsAssessment: assessment
  };
}

function requirementsFromV3(value, { future, frozenDefinitions } = {}) {
  if (!Array.isArray(value)) return [];
  const frozenById = new Map(
    (Array.isArray(frozenDefinitions) ? frozenDefinitions : [])
      .filter((item) => item && typeof item === "object")
      .map((item) => [String(item.id || ""), item])
      .filter(([id]) => id)
  );
  return value.map((item, index) => {
    if (!item || typeof item !== "object") return null;
    const frozen = future ? null : frozenById.get(String(item.id || ""));
    const definition = requirementDefinitionFields(frozen || item, index);
    return {
      ...definition,
      id: item.id || definition.id || `requirement_${index + 1}`,
      name: definition.name || item.name || item.metric || `Requirement ${index + 1}`,
      arabicName: definition.arabicName || item.arabicName || null,
      metric: definition.metric || item.metric || item.name || null,
      actualValue: future ? null : item.actualValue ?? null,
      actualDisplay: future ? null : item.actualDisplay || null,
      actualRaw: future ? null : item.actualRaw ?? null,
      direction: future ? null : item.direction || null,
      impact: future ? null : item.impact || null,
      status: future ? "NOT_REPORTED" : item.status || "NOT_REPORTED",
      partialCreditPct: item.partialCreditPct ?? null,
      evaluationNote: future ? null : item.evaluationNote || null,
      sourceId: item.sourceId || null
    };
  }).filter(Boolean);
}

function requirementDefinitionFields(item = {}, index = 0) {
  const baselineValue = item.baselineValue ?? item.previousValue ?? item.currentLevel ?? null;
  const baselineDisplay = item.baselineDisplay || item.previousDisplay || null;
  const previousValue = item.previousValue ?? item.baselineValue ?? item.currentLevel ?? null;
  const previousDisplay = item.previousDisplay || item.baselineDisplay || null;
  return {
    id: item.id || `requirement_${index + 1}`,
    name: item.name || item.metric || `Requirement ${index + 1}`,
    arabicName: item.arabicName || null,
    metric: item.metric || item.name || null,
    type: item.type || null,
    baselineValue,
    baselineDisplay,
    previousValue,
    previousDisplay,
    currentLevel: item.currentLevel ?? item.baselineValue ?? item.previousValue ?? null,
    requiredValue: item.requiredValue ?? null,
    requiredDisplay: item.requiredDisplay || null,
    unit: item.unit || null,
    currency: item.currency || null,
    accountingBasis: item.accountingBasis || null,
    period: item.period || null,
    importance: item.importance || null,
    weight: item.weight ?? null,
    whyItMatters: item.whyItMatters || null,
    rangeLow: item.rangeLow ?? null,
    rangeHigh: item.rangeHigh ?? null,
    requiredMin: item.requiredMin ?? null,
    requiredMax: item.requiredMax ?? null,
    qualitativeTarget: item.qualitativeTarget || null
  };
}

function assessmentFromV3(value = null, requirements = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const counts = countRequirementStatuses(requirements);
  return {
    weightedAchievement: value.achievementOfReportedWeightPct ?? null,
    reportedRequirements: value.reportedRequirements ?? null,
    totalRequirements: value.totalRequirements ?? null,
    passed: counts.PASSED,
    failed: counts.FAILED,
    exceeded: counts.EXCEEDED,
    partiallyPassed: counts.PARTIALLY_PASSED,
    notReported: counts.NOT_REPORTED,
    coverageWeightPct: value.coverageWeightPct ?? null,
    achievementOfReportedWeightPct: value.achievementOfReportedWeightPct ?? null,
    achievementOfTotalWeightPct: value.achievementOfTotalWeightPct ?? null,
    exceededWeightPct: value.exceededWeightPct ?? null,
    passedWeightPct: value.passedWeightPct ?? null,
    partialWeightPct: value.partialWeightPct ?? null,
    failedWeightPct: value.failedWeightPct ?? null,
    notReportedWeightPct: value.notReportedWeightPct ?? null,
    overallStatus: value.overallStatus || null,
    summary: value.summary || null
  };
}

function countRequirementStatuses(requirements = []) {
  const counts = { EXCEEDED: 0, PASSED: 0, PARTIALLY_PASSED: 0, FAILED: 0, NOT_REPORTED: 0 };
  for (const item of Array.isArray(requirements) ? requirements : []) {
    const status = String(item?.status || "NOT_REPORTED").toUpperCase();
    if (Object.hasOwn(counts, status)) counts[status] += 1;
  }
  return counts;
}

function financialHighlightsFromLatestQuarter(latestQuarter = {}) {
  const metrics = latestQuarter.coreMetrics || {};
  return {
    revenue: metricDisplayValue(metrics.revenue),
    revenueGrowthPct: metrics.revenue?.yoyPct ?? null,
    operatingIncome: null,
    operatingIncomeGrowthPct: null,
    operatingMarginPct: metrics.operatingMarginPct?.actualValue ?? null,
    epsReported: metricDisplayValue(metrics.eps),
    epsNormalized: null,
    operatingCashFlow: null,
    freeCashFlow: metricDisplayValue(metrics.freeCashFlow),
    capex: null,
    cash: metricDisplayValue(metrics.cash),
    debt: metricDisplayValue(metrics.debt)
  };
}

function metricDisplayValue(metric = {}) {
  if (!metric || typeof metric !== "object") return null;
  if (metric.actualDisplay) return metric.actualDisplay;
  const value = metric.actualValue;
  if (value === null || value === undefined || value === "") return null;
  const unit = String(metric.unit || "").trim();
  if (!unit || unit === "text" || unit === "other") return value;
  return `${value} ${unit}`;
}

function growthHighlightsFromLatestQuarter(latestQuarter = {}) {
  const metrics = latestQuarter.coreMetrics || {};
  return {
    revenueGrowth: metrics.revenue?.yoyPct ?? null,
    epsGrowth: metrics.eps?.yoyPct ?? null,
    fcfGrowth: metrics.freeCashFlow?.yoyPct ?? null,
    majorSegmentGrowth: null,
    marginTrend: latestQuarter.forwardOutlook?.marginOutlook || null,
    marketShareTrend: null,
    tamComment: latestQuarter.forwardOutlook?.summary || null
  };
}

function companyKpisFromLatestQuarter(latestQuarter = {}) {
  return (Array.isArray(latestQuarter.companySpecificKpis) ? latestQuarter.companySpecificKpis : [])
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      return {
        name: item.name || null,
        arabicName: item.arabicName || null,
        category: "company_specific",
        currentValue: item.actualDisplay || (item.actualValue ?? null),
        unit: "text",
        trend: item.trend || "unknown",
        importance: item.importance || "medium",
        interpretation: item.interpretation || null,
        source: item.sourceId || null,
        sourceName: item.sourceId || null,
        sourceUrl: null,
        sourceType: null,
        sourceDate: null
      };
    }).filter(Boolean);
}

// Keep separate time series for each fiscal period, accounting basis and source
// category. Never infer analyst consensus from an issuer's guidance.
function revisionLabel(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function metricKey(label) {
  const key = label.toLowerCase().replace(/[أإآ]/g, "ا").replace(/[\u064b-\u065fـ]/g, "")
    .replace(/[-_/()]/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:(?:total |net )?(?:revenue[s]?|sales)|(?:اجمالي |صافي )?(?:ال)?(?:ايراد(?:ات)?|مبيعات))$/.test(key)) return "revenue";
  if (/^(?:(?:adj(?:usted)?\.? |diluted |basic |non gaap |gaap )*(?:eps|earnings per share)|(?:ربح|ربحية|ارباح) (?:ال)?سهم(?: (?:المخفف|المعدل|المخففة|المعدلة|الاساسي))*)$/.test(key)) return "eps";
  if (/^(?:(?:adjusted )?ebitda|الارباح قبل الفوائد والضرائب والاستهلاك والاطفاء)$/.test(key)) return "ebitda";
  if (/^(?:fcf|free cash flow|(?:ال)?تدفق(?:ات)? (?:النقدي(?:ة)? )?الحر(?:ة)?)$/.test(key)) return "fcf";
  return label;
}

function revisionPeriod(raw) {
  const period = revisionLabel(raw).replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632));
  const year = period.match(/^(?:FY|السنة المالية|العام المالي)\s*(\d{4})$/i);
  return year ? "FY" + year[1] : normalizeFiscalQuarterPeriod(period) || period;
}

function snapshotDate(raw) {
  const day = revisionLabel(raw);
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const date = new Date(day);
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(day) ? day : null;
}

function revisionRow(item, source, asOf) {
  const label = revisionLabel(item.metric);
  const period = revisionPeriod(item.period);
  const unit = revisionLabel(item.unit);
  const accountingBasis = revisionLabel(item.accountingBasis);
  const previousSnapshotDate = snapshotDate(item.previousSnapshotDate);
  const updatedSnapshotDate = snapshotDate(item.updatedSnapshotDate);
  const number = value => Number.isFinite(value) ? value : null;
  const previousEstimate = number(item.previousEstimate);
  const currentEstimate = number(item.updatedEstimate);
  const sourceId = revisionLabel(item.sourceId);
  const sourceType = source?.type || source?.sourceType;
  const companySource = ["Investor Relations", "SEC", "Earnings Call"].includes(sourceType);
  const guidance = /guidance|توجيه|توقعات (?:الإدارة|الشركة)/i.test(revisionLabel(item.reason) + " " + revisionLabel(source?.title));
  const kind = sourceType === "Consensus Data" ? "consensus" : companySource && guidance ? "guidance" : "unknown";
  const dated = Boolean(previousSnapshotDate && updatedSnapshotDate && previousSnapshotDate < updatedSnapshotDate &&
    (!asOf || updatedSnapshotDate <= asOf));
  const paired = dated && previousEstimate !== null && currentEstimate !== null && !!period && !!accountingBasis && !!unit;
  const comparable = paired && !!sourceId && kind !== "unknown";
  // Direction is defined for a comparable pair even when the percentage is
  // absent or undefined at zero. A smaller loss is an improvement.
  const computed = comparable && previousEstimate !== 0
    ? number((currentEstimate - previousEstimate) / Math.abs(previousEstimate) * 100) : null;
  const supplied = number(item.changePct);
  const changePercent = supplied === null ? computed
    : computed !== null && Math.abs(computed - supplied) <= 0.05 ? supplied : null;
  const trend = !comparable ? null
    : currentEstimate > previousEstimate ? "up" : currentEstimate < previousEstimate ? "down" : "flat";
  return { kind, metric: metricKey(label), label, period, unit, accountingBasis, sourceId, previousSnapshotDate,
    updatedSnapshotDate, previousEstimate, currentEstimate, changePercent, trend, comparable };
}

export function estimateRevisionsFromForecast(forecast, sources, analysisDate) {
  const revisions = forecast?.estimateRevisions;
  if (!Array.isArray(revisions) || !revisions.length) return null;
  const sourceMap = new Map((Array.isArray(sources) ? sources : []).map(s => [s?.id, s]));
  const asOf = snapshotDate(analysisDate);
  const records = revisions.filter(item => revisionLabel(item?.metric))
    .map(item => revisionRow(item, sourceMap.get(item.sourceId), asOf));
  const series = row => JSON.stringify([row.kind, row.metric, row.period, row.accountingBasis.toLowerCase(), row.unit, row.sourceId]);
  const order = (a, b) => a === b ? 0 : a < b ? -1 : 1;
  records.sort((a, b) => order(b.updatedSnapshotDate || "", a.updatedSnapshotDate || "")
    || order(b.previousSnapshotDate || "", a.previousSnapshotDate || "")
    || order(JSON.stringify(a), JSON.stringify(b)));
  const latest = new Map();
  for (const row of records) {
    const key = series(row);
    const existing = latest.get(key);
    if (!existing) latest.set(key, row);
    else if (row.updatedSnapshotDate === existing.updatedSnapshotDate && row.previousSnapshotDate === existing.previousSnapshotDate &&
      (row.currentEstimate !== existing.currentEstimate || row.previousEstimate !== existing.previousEstimate)) {
      // A conflict is not resolved by input order or by choosing the most bullish value.
      Object.assign(existing, { comparable: false, conflict: true, trend: null, changePercent: null, currentEstimate: null, previousEstimate: null });
    }
  }
  const rows = [...latest.values()];
  if (!rows.length) return null;
  const consensus = rows.filter(row => row.kind === "consensus");
  // Legacy consumers expect one number per metric, never mix fiscal periods or analyst sources.
  const summary = key => {
    const matching = consensus.filter(row => row.metric === key);
    if (matching.length !== 1 || !matching[0].comparable) return null;
    const { trend, previousEstimate, currentEstimate, changePercent } = matching[0];
    return { trend, previousEstimate, currentEstimate, changePercent };
  };
  const first = consensus[0];
  const sameWindow = first && consensus.every(row => row.comparable && row.period === first.period &&
    row.updatedSnapshotDate === first.updatedSnapshotDate && row.previousSnapshotDate === first.previousSnapshotDate);
  return {
    rows,
    periodDays: sameWindow ? (Date.parse(first.updatedSnapshotDate) - Date.parse(first.previousSnapshotDate)) / 86400000 : null,
    asOfDate: sameWindow ? first.updatedSnapshotDate : null,
    revenue: summary("revenue"), eps: summary("eps"), ebitda: summary("ebitda"),
    overallDirection: "unknown", interpretation: forecast.summary || null, confidence: null,
    source: sameWindow && consensus.every(row => row.sourceId === first.sourceId) ? first.sourceId : null
  };
}

function sourcesFromV3(value = []) {
  return (Array.isArray(value) ? value : []).map((item) => ({
    title: item?.title || item?.id || null,
    url: item?.url || null,
    sourceType: item?.type || null,
    id: item?.id || null,
    date: item?.date || null,
    usedFor: Array.isArray(item?.usedFor) ? item.usedFor : []
  }));
}

function normalizeCompanyProfile(value = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return {
    summary: value.summary || null,
    businessModel: value.businessModel || null,
    activities: Array.isArray(value.activities) ? value.activities : [],
    customers: Array.isArray(value.customers) ? value.customers : value.customers || null,
    mainGrowthDrivers: Array.isArray(value.mainGrowthDrivers) ? value.mainGrowthDrivers : []
  };
}

function narrativeBullets(items = []) {
  return (Array.isArray(items) ? items : []).map((item) => {
    if (!item || typeof item !== "object") return String(item || "").trim();
    return [item.title, item.explanation].filter(Boolean).join(": ");
  }).filter(Boolean);
}

function externalScore(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function normalizeDate(value) {
  if (value === null || value === undefined) return null;
  const clean = String(value).trim();
  return clean || null;
}
