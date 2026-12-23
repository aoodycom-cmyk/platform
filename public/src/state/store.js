import { accountStorage, STATE_KEY as STORAGE_KEY } from "./accountScope.js";
import { clearMarket } from "../timing/marketStore.js";
import { clearJournal } from "../timing/journal.js";
import { hasComparableRiskScore } from "../externalAnalysis/riskScoreContract.js";
import { createCompanyShell } from "../data/sampleData.js";
import { DEMO_ANALYSIS_FIXTURE } from "../data/demoFlow.js";
import { createDemoExternalAnalysisReport, createDemoExternalAnalysisScenario } from "../data/externalDemo.js";
import { buildUnifiedDataCompany, mergeCompanyDataHistory } from "../dataPlatform/dataPlatform.js";
import { buildEvaluatedCompany, upsertEvaluatedCompany } from "../domain/evaluatedCompanies.js";
import { toNumber } from "../domain/financialMetrics.js";
import { rankEvaluatedCompanies } from "../engines/rankingEngine.js";
import { runEquityResearch } from "../engines/researchEngine.js";
import { loadAnalystBrainMethodology } from "../analystBrain/methodology.js";
import { normalizeLanguage, setLanguageContext } from "../i18n/language.js";
import { buildInstitutionalResearch } from "../research/institutionalResearch.js";
import { parseExternalAnalysisBlock, parseExternalAnalysisSupplementBlock, parseInvestmentAnalystBlock } from "../providers/apiClient.js";
import { parseExternalAnalysisInput, parseJsonCandidate } from "../externalAnalysis/parser.js?v=import-diagnostics-20261025-1";
import { describeImportValidationErrors, inspectJsonImportText, readLocalJsonFile } from "../externalAnalysis/jsonFileImport.js?v=import-diagnostics-20261025-1";
import { dispatchJsonPayload, JSON_IMPORT_ROUTES } from "../externalAnalysis/jsonContractRouter.js?v=import-diagnostics-20261025-1";
import { normalizeExternalAnalysisReport, updateExternalAnalysisField } from "../externalAnalysis/schema.js";
import { validateExternalAnalysisReport } from "../externalAnalysis/externalAnalysisSchemaValidator.js";
import { analyzeExternalAnalysisCompletion, attachCompletionStatus, buildMissingRequirementsPrompt } from "../externalAnalysis/missingFields.js";
import { buildExternalAnalysisJsonTemplate, buildFullAnalysisPrompt, buildNewEarningsAnalysisPrompt } from "../externalAnalysis/chatgptContract.js";
import { earningsPeriodMatches, resolveEarningsPeriodSelection } from "../externalAnalysis/earningsPeriod.js";
import {
  createInvestmentDataBackup,
  mergeInvestmentDataBackup,
  parseInvestmentDataBackup,
  replaceInvestmentDataBackup
} from "../externalAnalysis/backup.js";
import {
  createLocalStateBackup,
  findLocalFranklinBackups,
  FRANKLIN_STATE_SCHEMA_VERSION,
  migrateFranklinState,
  migrateStoredFranklinState,
  readLocalFranklinBackup,
  validateRestoredCandidate
} from "./migration.js";
import {
  attachRequirementSetIdentityToReport,
  applyHistoricalRequirementLifecycle,
  normalizeHistoricalRequirementSets,
  prepareHistoricalRequirementEvaluation
} from "../externalAnalysis/historicalRequirements.js";
import { availableQuarterlyScorecardYears } from "../externalAnalysis/quarterlyScorecard.js";
import {
  applyQuarterlyEarningsLifecycle,
  normalizeQuarterlyEarningsHistory
} from "../externalAnalysis/quarterlyHistory.js";
import { mergeExternalAnalysisSupplement } from "../externalAnalysis/supplementMerge.js";
import { parseExternalAnalysisSupplement } from "../externalAnalysis/supplementParser.js";
import { validateExternalAnalysisSupplement } from "../externalAnalysis/supplementValidator.js";
import {
  deleteAllExternalAnalysesForTicker,
  deleteExternalAnalysis,
  findDuplicateExternalAnalysis,
  findConflictingExternalAnalysis,
  getExternalAnalysis,
  normalizeExternalAnalysesCollection,
  saveExternalAnalysis,
  saveOrCorrectQuarterlyAnalysis,
  updateSavedExternalAnalysis
} from "../externalAnalysis/storage.js";
import {
  applyParsedPreview,
  approveWorkspaceValuation,
  confirmWorkspaceField,
  createValuationWorkspace,
  markWorkspaceFieldNotAvailable,
  parseWorkspacePaste,
  rejectWorkspaceField,
  runFixedMethodologyValuation,
  runInvestmentAnalystBrainValuation,
  setMethodologyOverride,
  updateAnalystBrainPaste,
  updatePasteDraft,
  updateSectionSource,
  updateWorkspaceField
} from "../valuationWorkflow/workflow.js";

export function createStore(options = {}) {
  const readOnly = Boolean(options.readOnly);
  const storage = accountStorage();
  const saved = options.initialState === undefined ? load(storage) : migrateFranklinState(options.initialState).state;
  const initialLanguage = normalizeLanguage(saved.language || (!readOnly && storage.getItem("equityResearchLanguage")) || "ar");
  setLanguageContext(initialLanguage);
  const initialManualInputs = saved.manualInputs || { averageCost: "", morningstarFairValue: "", notes: "" };
  const initialEvaluatedCompanies = rankEvaluatedCompanies(Array.isArray(saved.evaluatedCompanies) ? saved.evaluatedCompanies : []).map(({ rankingPosition, ...item }) => item);
  const initialEvaluatedSort = normalizeEvaluatedSort(saved.evaluatedSort);
  const initialExternalAnalyses = normalizeExternalAnalysesCollection(saved.externalAnalyses || {});
  const initialHistoricalRequirementSets = normalizeHistoricalRequirementSets(saved.historicalRequirementSets || {}, initialExternalAnalyses);
  const initialQuarterlyEarningsHistory = normalizeQuarterlyEarningsHistory(
    saved.quarterlyEarningsHistory || {},
    initialExternalAnalyses
  ).history;
  const initialCompany = buildUnifiedDataCompany(saved.company || createCompanyShell("NVDA"), {
    manualInputs: initialManualInputs,
    previousCompany: saved.company || null,
    providers: saved.company?.dataPlatform?.providers || []
  });
  const state = {
    company: initialCompany,
    manualInputs: initialManualInputs,
    research: runEquityResearch(initialCompany, initialManualInputs),
    institutionalResearch: null,
    query: "",
    searchResults: [],
    loading: false,
    processingStage: "idle",
    notice: "",
    language: initialLanguage,
    theme: "dark",
    activePanel: "home",
    libraryFilter: saved.libraryFilter || "all",
    librarySort: saved.librarySort || "latest",
    evaluatedSort: initialEvaluatedSort,
    rankingFilter: saved.rankingFilter || "all",
    sectorFilter: saved.sectorFilter || "all",
    compareSelectedTickers: Array.isArray(saved.compareSelectedTickers) ? saved.compareSelectedTickers : [],
    comparisonOpen: saved.comparisonOpen || false,
    evaluatedCompanies: initialEvaluatedCompanies,
    externalAnalyses: initialExternalAnalyses,
    historicalRequirementSets: initialHistoricalRequirementSets,
    quarterlyEarningsHistory: initialQuarterlyEarningsHistory,
    stateSchemaVersion: FRANKLIN_STATE_SCHEMA_VERSION,
    stateRevision: Number.isSafeInteger(saved.stateRevision) ? saved.stateRevision : 0,
    storageConflict: null,
    bootDiagnostics: saved.__franklinMigration || null,
    localBackupRegistry: readOnly ? [] : findLocalFranklinBackups(storage),
    externalImport: createExternalImportState(),
    earningsUpdate: createEarningsUpdateState(),
    externalReportSelection: saved.externalReportSelection || null,
    quarterlyScorecard: createQuarterlyScorecardState(),
    restorePreview: null,
    valuationWorkspace: saved.valuationWorkspace || null,
    history: Array.isArray(saved.history) ? saved.history : [],
    watchList: Array.isArray(saved.watchList) ? saved.watchList : [],
    watchDraft: saved.watchDraft && typeof saved.watchDraft === "object" && !Array.isArray(saved.watchDraft)
      ? saved.watchDraft
      : { thesis: "", targetPrice: "", reviewDate: "", notes: "" }
  };
  state.institutionalResearch = buildInstitutionalResearch(state.research);

  const listeners = new Set();

  function set(patch) {
    if (readOnly) {
      const error = new Error("Franklin audit mode is read-only.");
      error.code = "FRANKLIN_READ_ONLY";
      throw error;
    }
    const resolvedPatch = typeof patch === "function" ? patch(state) : patch;
    const expectedRevision = state.stateRevision;
    const stateRevision = expectedRevision + 1;
    const nextState = { ...state, ...resolvedPatch, stateRevision };
    try {
      persist(storage, nextState, expectedRevision);
    } catch (error) {
      if (error?.code === "FRANKLIN_STORAGE_CONFLICT") {
        state.storageConflict = {
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
          detectedAt: new Date().toISOString()
        };
        listeners.forEach((listener) => listener(state));
        if (typeof document !== "undefined") {
          document.dispatchEvent(new CustomEvent("franklin:storage-conflict", { detail: state.storageConflict }));
        }
      }
      throw error;
    }
    Object.assign(state, resolvedPatch, { stateRevision, storageConflict: null });
    listeners.forEach((listener) => listener(state));
  }

  function updateResearch() {
    const research = runEquityResearch(state.company, state.manualInputs);
    const patch = { research, institutionalResearch: buildInstitutionalResearch(research) };
    const previous = state.evaluatedCompanies.find((item) => item.ticker === state.company.ticker);
    if (previous) {
      const evaluated = buildEvaluatedCompany({ company: state.company, research, manualInputs: state.manualInputs, previous });
      patch.evaluatedCompanies = upsertEvaluatedCompany(state.evaluatedCompanies, evaluated);
    }
    set(patch);
  }

  function setCompany(company) {
    const mergedCompany = mergeCompanyDataHistory(state.company, company);
    const research = runEquityResearch(mergedCompany, state.manualInputs);
    const previous = state.evaluatedCompanies.find((item) => item.ticker === mergedCompany.ticker);
    const evaluated = buildEvaluatedCompany({ company: mergedCompany, research, manualInputs: state.manualInputs, previous });
    set({
      company: mergedCompany,
      activePanel: "summary",
      loading: false,
      processingStage: "idle",
      notice: "",
      research,
      institutionalResearch: buildInstitutionalResearch(research),
      evaluatedCompanies: upsertEvaluatedCompany(state.evaluatedCompanies, evaluated)
    });
  }

  function openValuationWorkspace(company) {
    const workspace = createValuationWorkspace(company, state.valuationWorkspace?.ticker === company.ticker ? state.valuationWorkspace : null);
    set({
      company,
      valuationWorkspace: workspace,
      activePanel: "workspace",
      loading: false,
      processingStage: "idle",
      notice: "",
      searchResults: []
    });
  }

  function startBlankAnalysis() {
    const clean = String(state.query || "").trim();
    const ticker = clean && /^[a-z0-9.-]{1,12}$/i.test(clean) ? clean.toUpperCase() : "NEW";
    const company = {
      ...createCompanyShell(ticker),
      ticker,
      name: clean && clean.toUpperCase() !== ticker ? clean : (ticker === "NEW" ? "" : ticker),
      quote: { price: null }
    };
    set({
      company,
      valuationWorkspace: createValuationWorkspace(company),
      activePanel: "workspace",
      loading: false,
      processingStage: "idle",
      notice: state.language === "ar"
        ? "ألصق بيانات الشركة في الصندوق الرئيسي أو استخدم البيانات التجريبية."
        : "Paste the company data into the main box or load the demo data.",
      searchResults: []
    });
  }

  function loadDemoAnalysis() {
    let workspace = createValuationWorkspace(DEMO_ANALYSIS_FIXTURE.company);
    workspace = updateAnalystBrainPaste(workspace, DEMO_ANALYSIS_FIXTURE.pasteText);
    for (const [field, value] of Object.entries(DEMO_ANALYSIS_FIXTURE.fields)) {
      workspace = updateWorkspaceField(workspace, field, value, {
        source: DEMO_ANALYSIS_FIXTURE.source,
        sourceDate: DEMO_ANALYSIS_FIXTURE.sourceDate,
        mode: "Automatic",
        confidence: 0.96,
        userConfirmed: true,
        originalTextReference: "Loaded from demo fixture"
      });
    }
    set({
      company: DEMO_ANALYSIS_FIXTURE.company,
      valuationWorkspace: workspace,
      activePanel: "workspace",
      loading: false,
      processingStage: "idle",
      notice: state.language === "ar"
        ? "تم تحميل بيانات تجريبية. راجع البيانات ثم شغّل التحليل."
        : "Demo data loaded. Review the data, then run the analysis.",
      searchResults: []
    });
  }

  function loadDemoExternalAnalysis() {
    const reports = createDemoExternalAnalysisScenario();
    let externalAnalyses = state.externalAnalyses;
    let historicalRequirementSets = state.historicalRequirementSets;
    let quarterlyEarningsHistory = state.quarterlyEarningsHistory;
    let latestReport = null;
    for (const report of reports) {
      const validation = validateExternalAnalysisReport(report);
      const prepared = prepareExternalDraftReport(report, validation, historicalRequirementSets);
      const reportForSave = prepareExternalReportForSave(prepared.report);
      const result = saveExternalAnalysis(externalAnalyses, reportForSave, {
        allowDuplicate: true,
        now: new Date(reportForSave.metadata?.importedAt || reportForSave.analysisDate || Date.now())
      });
      externalAnalyses = result.collection;
      historicalRequirementSets = applyHistoricalRequirementLifecycle(
        historicalRequirementSets,
        result.report,
        prepared.requirementMatch,
        new Date(reportForSave.metadata?.importedAt || Date.now())
      );
      quarterlyEarningsHistory = applyQuarterlyEarningsLifecycle(
        quarterlyEarningsHistory,
        result.report,
        { now: new Date(reportForSave.metadata?.importedAt || Date.now()) }
      ).history;
      latestReport = result.report;
    }
    const selectedReport = latestReport || createDemoExternalAnalysisReport();
    set({
      externalAnalyses,
      historicalRequirementSets,
      quarterlyEarningsHistory,
      externalImport: createExternalImportState(),
      externalReportSelection: { ticker: selectedReport.company.ticker, reportId: selectedReport.id },
      company: externalReportCompanyShell(selectedReport),
      activePanel: "external-report",
      loading: false,
      processingStage: "idle",
      notice: state.language === "ar"
        ? "تم فتح سيناريو DEMO خارجي يحتوي على تقرير سابق وتقرير أرباح يقيّم المتطلبات."
        : "DEMO external scenario opened with a prior report and an earnings report that evaluates requirements.",
      searchResults: []
    });
  }

  function openExternalImport() {
    set({
      externalImport: createExternalImportState(),
      activePanel: "external-import",
      loading: false,
      processingStage: "idle",
      notice: "",
      searchResults: []
    });
  }

  function resolvePreviousReportForImport(value = {}) {
    const identity = resolveImportIdentity(value);
    const targetId = identity.targetAnalysisId || identity.previousAnalysisId;
    if (targetId) {
      return Object.values(state.externalAnalyses || {})
        .flatMap((reports) => Array.isArray(reports) ? reports : [])
        .find((report) => report?.id === targetId) || null;
    }
    if (identity.schemaVersion === "external-analysis-supplement/v1" && identity.ticker) {
      const reports = state.externalAnalyses?.[identity.ticker] || [];
      return reports.length === 1 ? reports[0] : null;
    }
    if (identity.analysisType === "EARNINGS_REVALUATION" && identity.ticker) {
      return getExternalAnalysis(state.externalAnalyses, identity.ticker, "latest");
    }
    return null;
  }

  function setExternalImportMode(mode) {
    const inputMode = mode === "paste" ? "paste" : "file";
    set({
      externalImport: {
        ...state.externalImport,
        inputMode,
        draftReport: null,
        draftJson: "",
        validation: { valid: false, errors: [], warnings: [] },
        duplicate: null,
        conflict: null,
        stage: inputMode === "file" && state.externalImport?.file?.text ? "file-ready" : "paste"
      },
      notice: ""
    });
  }

  async function selectExternalJsonFile(file) {
    set({ loading: true, processingStage: "reading-json-file", notice: state.language === "ar" ? "جاري قراءة الملف محليًا..." : "Reading the file locally..." });
    try {
      const selected = await readLocalJsonFile(file);
      const preliminary = inspectJsonImportText(selected.text);
      const currentReport = resolvePreviousReportForImport(preliminary.value);
      const inspected = inspectJsonImportText(selected.text, { validationContext: { currentReport } });
      const validationErrors = describeImportValidationErrors(inspected.validation.errors, inspected.value);
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          inputMode: "file",
          rawText: selected.text,
          tickerHint: normalizeTickerHint(inspected.summary.ticker || state.externalImport?.tickerHint),
          file: {
            name: selected.name,
            size: selected.size,
            text: selected.text,
            summary: inspected.summary,
            status: inspected.validation.valid ? "valid" : "errors",
            errors: validationErrors,
            warnings: inspected.validation.warnings || [],
            technicalDetails: ""
          },
          validation: { ...inspected.validation, errors: validationErrors },
          stage: "file-ready"
        },
        notice: inspected.validation.valid
          ? (state.language === "ar" ? "الملف صالح وجاهز للتحقق والاستيراد." : "The file is valid and ready to import.")
          : (state.language === "ar" ? "يحتوي الملف على أخطاء يجب إصلاحها قبل الاستيراد." : "The file contains validation errors.")
      });
    } catch (error) {
      const importErrors = error.importErrors?.length
        ? error.importErrors
        : [{ field: "file", currentValue: file?.name || "—", requiredValue: ".json كامل وصالح", suggestion: "نزّل الملف الكامل من ChatGPT ثم اختره من جديد.", message: error.userMessage || "تعذر قراءة الملف." }];
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          inputMode: "file",
          rawText: "",
          file: {
            name: file?.name || "",
            size: Number(file?.size) || 0,
            text: "",
            summary: {},
            status: "errors",
            errors: importErrors,
            warnings: [],
            technicalDetails: error.technicalDetails || error.message || ""
          },
          validation: { valid: false, errors: importErrors, warnings: [] },
          stage: "file-error"
        },
        notice: error.userMessage || (state.language === "ar" ? "تعذر قراءة ملف التحليل." : "Could not read the analysis file.")
      });
    }
  }

  async function parseExternalImport(text, context = {}) {
    const rawText = String(text || "").trim();
    const tickerHint = normalizeTickerHint(context.tickerHint ?? state.externalImport?.tickerHint);
    const inputMethod = context.inputMethod === "file" ? "file" : "paste";
    if (!rawText) {
      set({ notice: state.language === "ar" ? "ألصق تحليل ChatGPT أولًا." : "Paste the ChatGPT analysis first." });
      return;
    }
    set({
      loading: true,
      processingStage: "parsing-external-analysis",
      externalImport: {
        ...state.externalImport,
        rawText,
        tickerHint,
        stage: "parsing",
        validation: { valid: false, errors: [], warnings: [] },
        duplicate: null,
        parserSource: null,
        usedAi: false
      },
      notice: state.language === "ar" ? "جاري استخراج التحليل بدون إعادة حساب الأرقام..." : "Parsing the report without recalculating numbers..."
    });
    try {
      const candidate = parseJsonCandidate(rawText);
      const currentReport = context.currentReport || resolvePreviousReportForImport(candidate.value);
      const parsed = await parseExternalAnalysisInput(rawText, {
        currentReport,
        expectedTicker: tickerHint || null,
        strictJson: inputMethod === "file",
        parseUnstructured: (inputText) => parseExternalAnalysisBlock({ text: inputText, language: state.language })
      });
      if (parsed.route === JSON_IMPORT_ROUTES.SUPPLEMENT) {
        const targetReport = currentReport || resolvePreviousReportForImport(parsed.supplement);
        if (!targetReport) {
          const error = new Error("تعذر تحديد التحليل المستهدف بأمان. أضف targetAnalysisId صحيحًا أو افتح التحليل ثم استخدم استكمال البيانات.");
          error.userMessage = error.message;
          throw error;
        }
        const supplementValidation = validateExternalAnalysisSupplement(parsed.supplement, targetReport);
        const mergePreview = supplementValidation.valid
          ? mergeExternalAnalysisSupplement(targetReport, parsed.supplement)
          : null;
        set({
          loading: false,
          processingStage: "idle",
          externalImport: {
            ...createExternalImportState(),
            rawText: targetReport.rawAnalysisOriginal || targetReport.rawAnalysis || "",
            tickerHint: targetReport.company?.ticker || tickerHint,
            draftReport: targetReport,
            draftJson: JSON.stringify(targetReport, null, 2),
            validation: validateExternalAnalysisReport(targetReport),
            parserSource: parsed.parserSource,
            usedAi: parsed.usedAi,
            inputMode: inputMethod,
            stage: "preview",
            editing: true,
            supplement: {
              ...createSupplementState(),
              open: true,
              rawText,
              parsedSupplement: parsed.supplement,
              validation: supplementValidation,
              mergePreview,
              parserSource: parsed.parserSource,
              usedAi: parsed.usedAi,
              stage: "preview"
            }
          },
          notice: supplementValidation.valid
            ? (state.language === "ar" ? "تم توجيه الرد إلى استكمال البيانات. راجع الحقول قبل الحفظ." : "The payload was routed to data completion. Review the fields before saving.")
            : (state.language === "ar" ? "تم اكتشاف Supplement لكنه لم يجتز التحقق." : "A supplement was detected, but it failed validation.")
        });
        return;
      }
      if (!parsed.report) throw new Error("External parser did not return a report.");
      const parsedReport = applyImportContextHints(parsed.report, { tickerHint });
      const validation = validateExternalAnalysisReport(parsedReport);
      const prepared = prepareExternalDraftReport(parsedReport, validation, state.historicalRequirementSets);
      const duplicate = findDuplicateExternalAnalysis(state.externalAnalyses, prepared.report);
      const conflict = findConflictingExternalAnalysis(state.externalAnalyses, prepared.report);
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          rawText,
          tickerHint,
          draftReport: prepared.report,
          draftJson: JSON.stringify(prepared.report, null, 2),
          validation: prepared.validation,
          duplicate,
          conflict,
          requirementMatch: prepared.requirementMatch,
          parserSource: parsed.parserSource,
          usedAi: parsed.usedAi,
          inputMode: inputMethod,
          stage: "preview"
        },
        notice: validation.valid
          ? (state.language === "ar" ? "تم تجهيز Preview. راجع ثم احفظ." : "Preview is ready. Review, then save.")
          : (state.language === "ar" ? "تم استخراج التقرير لكن توجد أخطاء قبل الحفظ." : "Report parsed, but validation errors must be fixed before saving.")
      });
    } catch (error) {
      const importErrors = error.importErrors?.length
        ? error.importErrors
        : describeImportValidationErrors(error.validation?.errors || [{ field: "json", message: error.userMessage || error.message || "External parser failed." }], parseJsonCandidate(rawText).value || {});
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          rawText,
          tickerHint,
          inputMode: inputMethod,
          stage: inputMethod === "file" ? "file-error" : "paste",
          technicalDetails: error.technicalDetails || error.message || "",
          validation: { valid: false, errors: importErrors, warnings: [] }
        },
        notice: error.userMessage || error.message || (state.language === "ar" ? "تعذر استخراج التحليل." : "Could not parse the analysis.")
      });
    }
  }

  function clearExternalImport() {
    set({
      externalImport: createExternalImportState(),
      notice: state.language === "ar" ? "تم مسح مسودة الاستيراد." : "External import draft cleared."
    });
  }

  function cancelExternalImport() {
    set({
      externalImport: createExternalImportState(),
      activePanel: "home",
      notice: ""
    });
  }

  function updateExternalDraftField(path, value) {
    if (!state.externalImport?.draftReport) return;
    const updatedReport = updateExternalAnalysisField(state.externalImport.draftReport, path, value);
    const validation = validateExternalAnalysisReport(updatedReport);
    const prepared = prepareExternalDraftReport(updatedReport, validation, state.historicalRequirementSets, {
      selectedRequirementSetId: state.externalImport?.requirementMatch?.selectedRequirementSetId
    });
    set({
      externalImport: {
        ...state.externalImport,
        draftReport: prepared.report,
        draftJson: JSON.stringify(prepared.report, null, 2),
        validation: prepared.validation,
        requirementMatch: prepared.requirementMatch,
        duplicate: findDuplicateExternalAnalysis(state.externalAnalyses, prepared.report)
      }
    });
  }

  function updateExternalDraftJson(value) {
    try {
      const rawOriginal = state.externalImport?.draftReport?.rawAnalysisOriginal || state.externalImport?.rawText || "";
      const parsedValue = JSON.parse(value || "{}");
      const dispatched = dispatchJsonPayload(parsedValue, {
        intendedRoute: JSON_IMPORT_ROUTES.FULL_ANALYSIS,
        existingReport: state.externalImport?.draftReport,
        rawText: rawOriginal
      });
      if (dispatched.action !== "accept" || dispatched.route !== JSON_IMPORT_ROUTES.FULL_ANALYSIS) throw new Error(dispatched.recommendedRoute);
      const normalizedReport = normalizeExternalAnalysisReport(dispatched.value, rawOriginal, {
        importMethod: state.externalImport?.draftReport?.metadata?.importMethod || "manual_json_edit"
      });
      const validation = validateExternalAnalysisReport(normalizedReport);
      const prepared = prepareExternalDraftReport(normalizedReport, validation, state.historicalRequirementSets, {
        selectedRequirementSetId: state.externalImport?.requirementMatch?.selectedRequirementSetId
      });
      set({
        externalImport: {
          ...state.externalImport,
          draftReport: prepared.report,
          draftJson: value,
          validation: prepared.validation,
          requirementMatch: prepared.requirementMatch,
          duplicate: findDuplicateExternalAnalysis(state.externalAnalyses, prepared.report)
        }
      });
    } catch {
      set({
        externalImport: {
          ...state.externalImport,
          draftJson: value,
          validation: { valid: false, errors: [{ field: "json", message: "JSON editor contains invalid JSON." }], warnings: [] }
        }
      });
    }
  }

  function saveExternalDraft(allowDuplicate = false) {
    const draft = state.externalImport?.draftReport;
    if (!draft) return;
    const validation = validateExternalAnalysisReport(draft);
    if (!validation.valid) {
      set({
        externalImport: { ...state.externalImport, validation },
        notice: state.language === "ar" ? "أصلح أخطاء التحقق قبل الحفظ." : "Fix validation errors before saving."
      });
      return;
    }
    const conflict = findConflictingExternalAnalysis(state.externalAnalyses, draft);
    if (conflict) {
      set({
        externalImport: { ...state.externalImport, conflict },
        notice: state.language === "ar" ? "يوجد تعارض مع تحليل محفوظ سابقًا للفترة والتاريخ نفسيهما." : "This conflicts with a saved analysis for the same period and date."
      });
      return;
    }
    const draftForSave = prepareExternalReportForSave(draft);
    if (state.externalImport.editing) {
      const result = updateSavedExternalAnalysis(state.externalAnalyses, draftForSave);
      const historicalRequirementSets = applyHistoricalRequirementLifecycle(
        state.historicalRequirementSets,
        result.report,
        state.externalImport?.requirementMatch
      );
      const quarterlyEarningsHistory = applyQuarterlyEarningsLifecycle(
        state.quarterlyEarningsHistory,
        result.report
      ).history;
      set({
        externalAnalyses: result.collection,
        historicalRequirementSets,
        quarterlyEarningsHistory,
        externalImport: createExternalImportState(),
        externalReportSelection: { ticker: result.report.company.ticker, reportId: result.report.id },
        company: externalReportCompanyShell(result.report),
        activePanel: "external-report",
        notice: state.language === "ar" ? "تم تحديث التحليل المستورد مع حفظ النص الأصلي." : "Imported analysis updated while preserving the original raw text."
      });
      return;
    }
    const result = saveExternalAnalysis(state.externalAnalyses, draftForSave, { allowDuplicate });
    if (result.duplicate && !allowDuplicate) {
      set({
        externalImport: {
          ...state.externalImport,
          duplicate: result.duplicate
        },
        notice: state.language === "ar" ? "هذا التحليل محفوظ مسبقًا." : "This analysis is already saved."
      });
      return;
    }
    const historicalRequirementSets = applyHistoricalRequirementLifecycle(
      state.historicalRequirementSets,
      result.report,
      state.externalImport?.requirementMatch
    );
    const quarterlyEarningsHistory = applyQuarterlyEarningsLifecycle(
      state.quarterlyEarningsHistory,
      result.report
    ).history;
    set({
      externalAnalyses: result.collection,
      historicalRequirementSets,
      quarterlyEarningsHistory,
      externalImport: createExternalImportState(),
      externalReportSelection: { ticker: result.report.company.ticker, reportId: result.report.id },
      company: externalReportCompanyShell(result.report),
      activePanel: "external-report",
      notice: state.language === "ar" ? "تم حفظ تحليل ChatGPT وإضافته إلى الصفحة الرئيسية." : "External ChatGPT analysis saved and added to Home."
    });
  }

  function saveExternalIncompleteDraft(allowDuplicate = false) {
    const draft = state.externalImport?.draftReport;
    if (!draft) return;
    const ticker = draft.company?.ticker;
    if (!ticker) {
      set({ notice: state.language === "ar" ? "لا يمكن حفظ المسودة بدون رمز السهم." : "A ticker is required before saving a draft." });
      return;
    }
    const validation = validateExternalAnalysisReport(draft);
    const draftReport = attachCompletionStatus(draft, validation, { draft: true });
    const draftForSave = prepareExternalReportForSave(draftReport);
    const result = state.externalImport.editing
      ? updateSavedExternalAnalysis(state.externalAnalyses, draftForSave)
      : saveExternalAnalysis(state.externalAnalyses, draftForSave, { allowDuplicate });
    if (result.duplicate && !allowDuplicate) {
      set({
        externalImport: { ...state.externalImport, duplicate: result.duplicate },
        notice: state.language === "ar" ? "هذه المسودة موجودة مسبقًا." : "This draft already exists."
      });
      return;
    }
    const historicalRequirementSets = applyHistoricalRequirementLifecycle(
      state.historicalRequirementSets,
      result.report,
      state.externalImport?.requirementMatch
    );
    const quarterlyEarningsHistory = applyQuarterlyEarningsLifecycle(
      state.quarterlyEarningsHistory,
      result.report
    ).history;
    set({
      externalAnalyses: result.collection,
      historicalRequirementSets,
      quarterlyEarningsHistory,
      externalImport: createExternalImportState(),
      externalReportSelection: { ticker: result.report.company.ticker, reportId: result.report.id },
      company: externalReportCompanyShell(result.report),
      activePanel: "external-report",
      notice: state.language === "ar" ? "تم حفظ التقرير كمسودة غير مكتملة." : "Incomplete draft saved."
    });
  }

  function currentMissingRequirementsPrompt() {
    const report = state.externalImport?.draftReport || selectedExternalReportFromState();
    if (!report) return { text: "", count: 0, fields: [] };
    const validation = validateExternalAnalysisReport(report);
    const completion = analyzeExternalAnalysisCompletion(report, validation);
    return buildMissingRequirementsPrompt(report, completion);
  }

  function currentFullAnalysisPrompt(tickerHint = "") {
    return buildFullAnalysisPrompt({ tickerHint: tickerHint || state.externalImport?.tickerHint });
  }

  function currentExternalAnalysisJsonTemplate(tickerHint = "") {
    return buildExternalAnalysisJsonTemplate({ tickerHint: tickerHint || state.externalImport?.tickerHint });
  }

  function currentNewEarningsAnalysisPrompt() {
    const report = selectedExternalReportFromState();
    const selection = resolveEarningsPeriodSelection(report);
    return report ? buildNewEarningsAnalysisPrompt(report, selection) : "";
  }

  function openEarningsUpdate(options = {}) {
    const report = selectedExternalReportFromState();
    if (!report) return;
    const selection = resolveEarningsPeriodSelection(report, options);
    set({
      earningsUpdate: {
        ...createEarningsUpdateState(),
        open: true,
        step: 1,
        ticker: report.company?.ticker || "",
        reportId: report.id || "",
        selectedQuarter: selection.quarter,
        selectedYear: selection.year,
        selectedPeriod: selection.reportPeriod,
        generatedPrompt: buildNewEarningsAnalysisPrompt(report, selection)
      },
      notice: ""
    });
  }

  function closeEarningsUpdate() {
    set({ earningsUpdate: createEarningsUpdateState(), notice: "" });
  }

  function updateEarningsUpdateField(field, value) {
    set({
      earningsUpdate: {
        ...state.earningsUpdate,
        [field]: value
      }
    });
  }

  function prepareEarningsUpdatePrompt() {
    const report = selectedExternalReportFromState();
    if (!report) return "";
    const earningsText = String(state.earningsUpdate?.earningsText || "").trim();
    const selection = earningsPeriodSelectionFromWorkflow(state.earningsUpdate);
    const prompt = [
      buildNewEarningsAnalysisPrompt(report, selection),
      "",
      "مواد إعلان الأرباح الجديدة التي ألصقها المستخدم:",
      earningsText || "- لم يتم لصق مواد أرباح بعد. ابحث أولًا عن مصادر الربع المحدد الرسمية والموثوقة: Investor Relations، ملفات SEC، بيان الأرباح الرسمي، ومواد مكالمة الأرباح الرسمية. لا تستخدم ربعًا آخر. اطلب من المستخدم تزويدك بالمواد فقط إذا لم تتوفر معلومات رسمية موثوقة.",
      "",
      "تعليمات إضافية لـ Franklin:",
      "- أخرج JSON واحدًا فقط مطابقًا للقالب أعلاه.",
      "- لا تضع شرحًا خارج JSON.",
      "- اجعل كل التفسيرات والسرد باللغة العربية.",
      "- أخرج franklin-fair-value/v3 فقط لمسار التحديث الأساسي.",
      "- حافظ على status وpartialCreditPct وassessment كما تراها تحليليًا؛ Franklin سيتحقق من الحسابات فقط ولن يستبدل حكمك المالي."
    ].join("\n");
    set({
      earningsUpdate: {
        ...state.earningsUpdate,
        open: true,
        step: 2,
        generatedPrompt: prompt
      }
    });
    return prompt;
  }

  function currentEarningsUpdatePrompt() {
    if (state.earningsUpdate?.generatedPrompt) return state.earningsUpdate.generatedPrompt;
    return prepareEarningsUpdatePrompt();
  }

  async function parseEarningsUpdateJson(text) {
    const rawText = String(text || "").trim();
    const currentReport = selectedExternalReportFromState();
    if (!currentReport || !rawText) {
      set({ notice: state.language === "ar" ? "ألصق JSON تحديث الأرباح أولًا." : "Paste the earnings update JSON first." });
      return;
    }
    set({
      loading: true,
      processingStage: "parsing-earnings-update",
      earningsUpdate: {
        ...state.earningsUpdate,
        responseText: rawText,
        preview: null,
        validation: { valid: false, errors: [], warnings: [] },
        error: "",
        step: 3
      },
      notice: state.language === "ar" ? "جاري فحص JSON بدون أي إعادة تحليل..." : "Validating JSON without recalculating analysis..."
    });
    try {
      const parsed = await parseExternalAnalysisInput(rawText, {
        currentReport,
        expectedReportPeriod: state.earningsUpdate?.selectedPeriod
      });
      if (parsed.route !== JSON_IMPORT_ROUTES.FULL_ANALYSIS && parsed.route !== JSON_IMPORT_ROUTES.QUARTERLY_EARNINGS) {
        throw new Error("هذا JSON ليس تحديث أرباح. استخدم مسار استكمال البيانات للـSupplement.");
      }
      const report = parsed.report;
      const currentTicker = normalizeTickerHint(currentReport.company?.ticker);
      const incomingTicker = normalizeTickerHint(report.company?.ticker);
      const validation = validateExternalAnalysisReport(report);
      const errors = [...(validation.errors || [])];
      if (currentTicker && incomingTicker && currentTicker !== incomingTicker) {
        errors.push({ field: "company.ticker", message: `Ticker mismatch. Expected ${currentTicker}, received ${incomingTicker}.` });
      }
      const finalValidation = validateEarningsUpdateSelection(
        report,
        { ...validation, valid: validation.valid && errors.length === 0, errors },
        state.earningsUpdate,
        state.language
      );
      const preview = createEarningsUpdatePreview(currentReport, report, finalValidation);
      set({
        loading: false,
        processingStage: "idle",
        earningsUpdate: {
          ...state.earningsUpdate,
          responseText: rawText,
          parsedReport: report,
          validation: finalValidation,
          preview,
          error: "",
          step: "preview"
        },
        notice: finalValidation.valid
          ? (state.language === "ar" ? "تم فحص JSON. راجع ملخص التغييرات ثم حدّث السهم." : "JSON validated. Review the change summary, then update the stock.")
          : (state.language === "ar" ? "JSON يحتاج مراجعة قبل تحديث السهم." : "JSON needs review before updating the stock.")
      });
    } catch (error) {
      set({
        loading: false,
        processingStage: "idle",
        earningsUpdate: {
          ...state.earningsUpdate,
          responseText: rawText,
          validation: { valid: false, errors: [{ field: "json", message: error.message || "Invalid earnings update JSON." }], warnings: [] },
          preview: null,
          error: error.message || "Invalid earnings update JSON.",
          step: 3
        },
        notice: error.message || (state.language === "ar" ? "تعذر قراءة JSON." : "Could not read the JSON.")
      });
    }
  }

  function saveEarningsUpdate() {
    const parsedReport = state.earningsUpdate?.parsedReport;
    if (!parsedReport) return;
    const validation = validateEarningsUpdateSelection(
      parsedReport,
      validateExternalAnalysisReport(parsedReport),
      state.earningsUpdate,
      state.language
    );
    if (!validation.valid) {
      set({
        earningsUpdate: { ...state.earningsUpdate, validation },
        notice: state.language === "ar" ? "أصلح أخطاء JSON قبل تحديث السهم." : "Fix JSON errors before updating the stock."
      });
      return;
    }
    const prepared = prepareExternalDraftReport(parsedReport, validation, state.historicalRequirementSets);
    const reportForSave = prepareExternalReportForSave(prepared.report);
    const result = saveOrCorrectQuarterlyAnalysis(state.externalAnalyses, reportForSave);
    const historicalRequirementSets = applyHistoricalRequirementLifecycle(
      state.historicalRequirementSets,
      result.report,
      prepared.requirementMatch
    );
    const quarterlyEarningsHistory = applyQuarterlyEarningsLifecycle(
      state.quarterlyEarningsHistory,
      result.report
    ).history;
    const preview = state.earningsUpdate?.preview || createEarningsUpdatePreview(selectedExternalReportFromState(), result.report, validation);
    set({
      externalAnalyses: result.collection,
      historicalRequirementSets,
      quarterlyEarningsHistory,
      earningsUpdate: {
        ...state.earningsUpdate,
        open: true,
        step: "success",
        parsedReport: result.report,
        preview
      },
      externalReportSelection: { ticker: result.report.company.ticker, reportId: result.report.id },
      company: externalReportCompanyShell(result.report),
      activePanel: "external-report",
      loading: false,
      processingStage: "idle",
      notice: state.language === "ar" ? `تم تحديث ${result.report.company.ticker} بنجاح.` : `${result.report.company.ticker} updated successfully.`
    });
  }

  function openSupplementInput() {
    if (!state.externalImport?.draftReport) return;
    set({
      externalImport: {
        ...state.externalImport,
        supplement: {
          ...createSupplementState(),
          open: true,
          stage: "paste"
        }
      }
    });
  }

  function cancelExternalSupplement() {
    set({
      externalImport: {
        ...state.externalImport,
        supplement: createSupplementState()
      }
    });
  }

  async function parseExternalSupplement(text) {
    const rawText = String(text || "").trim();
    const existingReport = state.externalImport?.draftReport;
    if (!existingReport || !rawText) {
      set({ notice: state.language === "ar" ? "ألصق الرد التكميلي أولًا." : "Paste the supplementary response first." });
      return;
    }
    set({
      loading: true,
      processingStage: "parsing-external-supplement",
      externalImport: {
        ...state.externalImport,
        supplement: {
          ...(state.externalImport.supplement || createSupplementState()),
          open: true,
          rawText,
          stage: "parsing",
          validation: { valid: false, errors: [], warnings: [] }
        }
      },
      notice: state.language === "ar" ? "جاري قراءة البيانات المكملة فقط..." : "Parsing supplementary fields only..."
    });
    try {
      const currentCompletion = analyzeExternalAnalysisCompletion(existingReport, validateExternalAnalysisReport(existingReport));
      const missingFields = [
        ...(currentCompletion.details?.criticalRequired || []),
        ...(currentCompletion.details?.recommended || [])
      ];
      const parsed = await parseExternalAnalysisSupplement(rawText, {
        existingReport,
        missingFields,
        parseUnstructured: (inputText) => parseExternalAnalysisSupplementBlock({
          text: inputText,
          language: state.language,
          missingFields,
          reportContext: externalSupplementContext(existingReport)
        })
      });
      const supplementValidation = validateExternalAnalysisSupplement(parsed.supplement, existingReport);
      const mergePreview = supplementValidation.valid
        ? mergeExternalAnalysisSupplement(existingReport, parsed.supplement)
        : null;
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          supplement: {
            ...(state.externalImport.supplement || createSupplementState()),
            open: true,
            rawText,
            parsedSupplement: parsed.supplement,
            validation: supplementValidation,
            mergePreview,
            parserSource: parsed.parserSource,
            usedAi: parsed.usedAi,
            conflictResolutions: {},
            manualValues: {},
            stage: "preview"
          }
        },
        notice: supplementValidation.valid
          ? (mergePreview?.summary?.[state.language === "ar" ? "messageAr" : "messageEn"] || (state.language === "ar" ? "تم تجهيز Preview للحقول المكملة." : "Supplement preview is ready."))
          : (state.language === "ar" ? "الرد التكميلي غير صالح." : "Supplement is not valid.")
      });
    } catch (error) {
      set({
        loading: false,
        processingStage: "idle",
        externalImport: {
          ...state.externalImport,
          supplement: {
            ...(state.externalImport.supplement || createSupplementState()),
            open: true,
            rawText,
            stage: "paste",
            validation: { valid: false, errors: [{ field: "supplement", message: error.userMessage || error.message || "Supplement parser failed." }], warnings: [] }
          }
        },
        notice: error.userMessage || error.message || (state.language === "ar" ? "تعذر قراءة الرد التكميلي." : "Could not parse the supplement.")
      });
    }
  }

  function resolveSupplementConflict(path, resolution, manualValue = undefined) {
    const supplementState = state.externalImport?.supplement;
    const existingReport = state.externalImport?.draftReport;
    if (!supplementState?.parsedSupplement || !existingReport) return;
    const conflictResolutions = {
      ...(supplementState.conflictResolutions || {}),
      [path]: resolution
    };
    const manualValues = {
      ...(supplementState.manualValues || {})
    };
    if (manualValue !== undefined) manualValues[path] = manualValue;
    const mergePreview = mergeExternalAnalysisSupplement(existingReport, supplementState.parsedSupplement, {
      resolutions: conflictResolutions,
      manualValues
    });
    set({
      externalImport: {
        ...state.externalImport,
        supplement: {
          ...supplementState,
          conflictResolutions,
          manualValues,
          mergePreview
        }
      }
    });
  }

  function applyExternalSupplement() {
    const supplementState = state.externalImport?.supplement;
    if (!supplementState?.mergePreview) return;
    if (supplementState.mergePreview.conflicts?.length) {
      set({ notice: state.language === "ar" ? "حل جميع تعارضات الحقول قبل الحفظ. لم يتغير السجل." : "Resolve every field conflict before saving. The record was not changed." });
      return;
    }
    const mergedReport = supplementState.mergePreview.report;
    const validation = validateExternalAnalysisReport(mergedReport);
    const draftReportWithCompletion = attachCompletionStatus(mergedReport, validation, {
      conflictingPaths: supplementState.mergePreview.conflicts.map((item) => item.path)
    });
    const prepared = prepareExternalDraftReport(draftReportWithCompletion, validation, state.historicalRequirementSets, {
      selectedRequirementSetId: state.externalImport?.requirementMatch?.selectedRequirementSetId
    });
    const before = state.externalImport?.draftReport?.completionStatus || {};
    let persistedReport = prepared.report;
    let externalAnalyses = state.externalAnalyses;
    if (state.externalImport?.editing && prepared.report.id) {
      const saved = updateSavedExternalAnalysis(state.externalAnalyses, prepared.report);
      if (!saved.report) return;
      persistedReport = saved.report;
      externalAnalyses = saved.collection;
    }
    const after = persistedReport.completionStatus || {};
    try {
      set({
        externalAnalyses,
        externalImport: {
          ...state.externalImport,
          draftReport: persistedReport,
          draftJson: JSON.stringify(persistedReport, null, 2),
          validation: prepared.validation,
          requirementMatch: prepared.requirementMatch,
          duplicate: findDuplicateExternalAnalysis(externalAnalyses, persistedReport),
          supplement: {
            ...supplementState,
            stage: state.externalImport?.editing ? "saved" : "applied-to-draft",
            open: false
          }
        },
        notice: state.externalImport?.editing
          ? (state.language === "ar"
            ? `تم حفظ البيانات المكملة والتحقق من التخزين. قبل الإكمال: ${before.requiredComplete || 0}/${before.requiredTotal || 0}. بعد الإكمال: ${after.requiredComplete || 0}/${after.requiredTotal || 0}.`
            : `Supplement saved and storage verified. Before: ${before.requiredComplete || 0}/${before.requiredTotal || 0}. After: ${after.requiredComplete || 0}/${after.requiredTotal || 0}.`)
          : (state.language === "ar" ? "أضيفت البيانات إلى المسودة؛ احفظ التحليل لتثبيتها." : "The supplement was applied to the draft; save the analysis to persist it.")
      });
    } catch (error) {
      state.notice = state.language === "ar"
        ? "فشل التخزين الدائم، لذلك لم يُطبّق أي تغيير على التحليل."
        : "Persistent storage failed, so no analysis changes were applied.";
      state.externalImport = {
        ...state.externalImport,
        supplement: { ...supplementState, stage: "persistence-error", open: true },
        technicalDetails: String(error?.message || error)
      };
      listeners.forEach((listener) => listener(state));
    }
  }

  function selectHistoricalRequirementSet(requirementSetId) {
    const draft = state.externalImport?.draftReport;
    if (!draft) return;
    const validation = validateExternalAnalysisReport(draft);
    const prepared = prepareExternalDraftReport(draft, validation, state.historicalRequirementSets, { selectedRequirementSetId: requirementSetId });
    set({
      externalImport: {
        ...state.externalImport,
        draftReport: prepared.report,
        draftJson: JSON.stringify(prepared.report, null, 2),
        validation: prepared.validation,
        requirementMatch: {
          ...prepared.requirementMatch,
          selectedRequirementSetId: requirementSetId
        },
        duplicate: findDuplicateExternalAnalysis(state.externalAnalyses, prepared.report)
      },
      notice: state.language === "ar"
        ? "تم ربط التقرير بمجموعة المتطلبات التاريخية المحددة."
        : "The report is linked to the selected historical requirement set."
    });
  }

  function selectedExternalReportFromState() {
    const selection = state.externalReportSelection || {};
    return ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, selection.ticker, selection.reportId));
  }

  function openExternalReport(ticker, reportId = "latest") {
    const report = ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, ticker, reportId));
    if (!report) return;
    set({
      externalReportSelection: { ticker: report.company.ticker, reportId: report.id },
      company: externalReportCompanyShell(report),
      activePanel: "external-report",
      notice: "",
      searchResults: []
    });
  }

  function openCompanyProfile(ticker, reportId = "latest") {
    const report = ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, ticker, reportId));
    if (!report) return;
    set({
      externalReportSelection: { ticker: report.company.ticker, reportId: report.id },
      company: externalReportCompanyShell(report),
      activePanel: "company-profile",
      notice: "",
      searchResults: []
    });
  }

  function openQuarterlyScorecard(ticker, reportId = "latest") {
    const report = ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, ticker, reportId));
    const normalizedTicker = normalizeTickerHint(report?.company?.ticker || ticker);
    if (!report || !normalizedTicker) return;
    const years = availableQuarterlyScorecardYears(state.historicalRequirementSets, normalizedTicker);
    const historyYears = (state.quarterlyEarningsHistory?.[normalizedTicker] || [])
      .map((record) => Number(record?.fiscalYear))
      .filter(Number.isFinite)
      .sort((left, right) => right - left);
    set({
      quarterlyScorecard: {
        ticker: normalizedTicker,
        year: historyYears[0] || years[0] || Number(String(report.reportPeriod || report.analysisDate || "").match(/20\d{2}/)?.[0]) || null,
        selectedMetricKey: null,
        selectedQuarter: null,
        selectedEarningsQuarter: null,
        originTicker: report.company?.ticker || normalizedTicker,
        originReportId: report.id || reportId
      },
      activePanel: "quarterly-scorecard",
      notice: "",
      searchResults: []
    });
  }

  function closeQuarterlyScorecard() {
    const scorecard = state.quarterlyScorecard || {};
    openExternalReport(scorecard.originTicker || scorecard.ticker, scorecard.originReportId || "latest");
  }

  function setQuarterlyScorecardYear(year) {
    set({
      quarterlyScorecard: {
        ...state.quarterlyScorecard,
        year: Number(year) || null,
        selectedMetricKey: null,
        selectedQuarter: null,
        selectedEarningsQuarter: null
      }
    });
  }

  function selectQuarterlyScorecardCell(metricKey, quarter) {
    set({
      quarterlyScorecard: {
        ...state.quarterlyScorecard,
        selectedMetricKey: metricKey || null,
        selectedQuarter: Number(quarter) || null
      }
    });
  }

  function selectQuarterlyEarningsQuarter(quarterKey) {
    set({
      quarterlyScorecard: {
        ...state.quarterlyScorecard,
        selectedEarningsQuarter: quarterKey || null
      }
    });
  }

  function editExternalReport(ticker, reportId) {
    const report = ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, ticker, reportId));
    if (!report) return;
    set({
      externalImport: {
        rawText: report.rawAnalysisOriginal || report.rawAnalysis || "",
        draftReport: report,
        draftJson: JSON.stringify(report, null, 2),
        validation: validateExternalAnalysisReport(report),
        duplicate: null,
        parserSource: report.metadata?.importMethod || "Saved External Analysis",
        usedAi: report.metadata?.importMethod === "openai_backend_parser",
        stage: "preview",
        editing: true
      },
      activePanel: "external-import",
      notice: state.language === "ar" ? "يمكنك تعديل الحقول. النص الأصلي سيبقى محفوظًا." : "Edit fields as needed. The original raw text will remain preserved."
    });
  }

  function startExternalReportCompletion(ticker, reportId) {
    const report = ensureExternalCompletionStatus(getExternalAnalysis(state.externalAnalyses, ticker, reportId));
    if (!report) return;
    const validation = validateExternalAnalysisReport(report);
    set({
      externalImport: {
        ...createExternalImportState(),
        rawText: report.rawAnalysisOriginal || report.rawAnalysis || "",
        draftReport: report,
        draftJson: JSON.stringify(report, null, 2),
        validation,
        parserSource: report.metadata?.importMethod || "Saved External Analysis",
        stage: "preview",
        editing: true,
        supplement: {
          ...createSupplementState(),
          open: true,
          stage: "paste"
        }
      },
      activePanel: "external-import",
      notice: state.language === "ar" ? "ألصق رد ChatGPT التكميلي لإكمال التقرير." : "Paste the supplementary ChatGPT response to complete the report."
    });
  }

  function removeExternalReport(ticker, reportId) {
    const externalAnalyses = deleteExternalAnalysis(state.externalAnalyses, ticker, reportId);
    const history = reconcileDeletedReportHistory(state, ticker, [reportId]);
    set({
      externalAnalyses,
      ...history,
      externalReportSelection: null,
      activePanel: "home",
      notice: state.language === "ar" ? "تم حذف نسخة التحليل المستورد." : "Imported analysis version deleted."
    });
    const symbol = String(ticker || "").trim().toUpperCase();
    if (symbol && !externalAnalyses[symbol]?.length) {
      clearJournal(symbol);
      void clearMarket(symbol);
    }
  }

  function removeAllExternalReports(ticker) {
    const reportIds = (state.externalAnalyses?.[String(ticker || "").toUpperCase()] || []).map((report) => report?.id).filter(Boolean);
    const externalAnalyses = deleteAllExternalAnalysesForTicker(state.externalAnalyses, ticker);
    const history = reconcileDeletedReportHistory(state, ticker, reportIds);
    set({
      externalAnalyses,
      ...history,
      externalReportSelection: null,
      activePanel: "home",
      notice: state.language === "ar" ? "تم حذف جميع التحليلات المستوردة لهذا السهم." : "All imported analyses for this ticker were deleted."
    });
    const symbol = String(ticker || "").trim().toUpperCase();
    if (symbol && !externalAnalyses[symbol]?.length) {
      clearJournal(symbol);
      void clearMarket(symbol);
    }
  }

  function clearAnalystPaste() {
    if (!state.valuationWorkspace) {
      startBlankAnalysis();
      return;
    }
    const workspace = createValuationWorkspace({
      ticker: state.valuationWorkspace.ticker || "NEW",
      name: state.valuationWorkspace.companyName || "",
      quote: { price: null }
    });
    set({
      valuationWorkspace: workspace,
      loading: false,
      processingStage: "idle",
      notice: state.language === "ar" ? "تم مسح مسودة التحليل." : "Analysis draft cleared."
    });
  }

  function setWorkspaceField(field, value) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: updateWorkspaceField(state.valuationWorkspace, field, value) });
  }

  function setWorkspaceSectionSource(sectionId, patch) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: updateSectionSource(state.valuationWorkspace, sectionId, patch) });
  }

  function setWorkspacePaste(sectionId, text) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: updatePasteDraft(state.valuationWorkspace, sectionId, text) });
  }

  function parseWorkspaceSection(sectionId) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: parseWorkspacePaste(state.valuationWorkspace, sectionId) });
  }

  function saveParsedWorkspaceValues() {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: applyParsedPreview(state.valuationWorkspace) });
  }

  function confirmWorkspaceValue(fieldId) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: confirmWorkspaceField(state.valuationWorkspace, fieldId) });
  }

  function rejectWorkspaceValue(fieldId) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: rejectWorkspaceField(state.valuationWorkspace, fieldId) });
  }

  function markWorkspaceValueNotAvailable(fieldId) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: markWorkspaceFieldNotAvailable(state.valuationWorkspace, fieldId) });
  }

  function setWorkspaceOverride(field, key, value) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: setMethodologyOverride(state.valuationWorkspace, field, { [key]: value }) });
  }

  function setWorkspaceInvestorNotes(value) {
    if (!state.valuationWorkspace) return;
    set({ valuationWorkspace: { ...state.valuationWorkspace, investorNotes: value, updatedAt: new Date().toISOString() } });
  }

  async function runWorkspaceValuation() {
    if (!state.valuationWorkspace) return;
    set({
      loading: true,
      processingStage: "reviewing-data",
      notice: state.language === "ar" ? "جاري تثبيت البيانات وتشغيل محرك التقييم..." : "Confirming data and running the valuation engine..."
    });
    await wait(360);
    const result = runFixedMethodologyValuation(state.valuationWorkspace, state.language);
    set({
      valuationWorkspace: result.workspace,
      loading: false,
      processingStage: "idle",
      notice: result.error || "",
      activePanel: "workspace"
    });
  }

  async function runAnalystBrainValuation(pasteText) {
    if (!state.valuationWorkspace) return;
    const text = String(pasteText || state.valuationWorkspace.analystBrainPaste || "").trim();
    if (!text) {
      set({ notice: state.language === "ar" ? "ألصق بيانات الشركة أولًا." : "Paste company data first." });
      return;
    }
    const draftWorkspace = updateAnalystBrainPaste(state.valuationWorkspace, text);
    set({
      valuationWorkspace: draftWorkspace,
      loading: true,
      processingStage: "parsing-paste",
      notice: state.language === "ar" ? "جاري قراءة البيانات وتشغيل المنهجية..." : "Parsing data and running the methodology..."
    });
    const methodology = await loadAnalystBrainMethodology();
    await wait(360);
    const aiParsed = await parseInvestmentAnalystBlock({
      text,
      methodology,
      language: state.language
    });
    set({
      loading: true,
      processingStage: "running-engine",
      notice: state.language === "ar" ? "تم استخراج البيانات. يجري الآن حساب التقييم deterministically." : "Data extracted. Running deterministic valuation now."
    });
    await wait(300);
    const result = runInvestmentAnalystBrainValuation(draftWorkspace, {
      text,
      language: state.language,
      schema: methodology.outputSchema,
      parsedFields: aiParsed.parsedFields,
      explanations: aiParsed.explanations,
      aiSource: aiParsed.source
    });
    set({
      valuationWorkspace: result.workspace,
      loading: false,
      processingStage: "idle",
      notice: result.error || (state.language === "ar" ? "تم إنشاء التقرير. راجعه ثم اعتمده للتصدير." : "Report generated. Review and approve it before export."),
      activePanel: "workspace"
    });
  }

  function editWorkspaceData() {
    if (!state.valuationWorkspace) return;
    set({
      valuationWorkspace: { ...state.valuationWorkspace, status: "Collecting Data", researchStatus: "Collecting Data" },
      activePanel: "workspace"
    });
  }

  function approveAndExportWorkspace() {
    if (!state.valuationWorkspace) return;
    const result = approveWorkspaceValuation(state.valuationWorkspace, state.valuationWorkspace.investorNotes || "");
    if (result.error) {
      set({ valuationWorkspace: result.workspace, notice: result.error, activePanel: "workspace" });
      return;
    }
    const previous = state.evaluatedCompanies.find((item) => item.ticker === result.evaluatedCompany.ticker);
    const evaluatedCompany = previous
      ? {
        ...result.evaluatedCompany,
        valuationVersions: [...(result.evaluatedCompany.valuationVersions || []), ...(previous.valuationVersions || [])],
        history: [previous, ...(previous.history || [])]
      }
      : result.evaluatedCompany;
    set({
      valuationWorkspace: result.workspace,
      evaluatedCompanies: upsertEvaluatedCompany(state.evaluatedCompanies, evaluatedCompany),
      notice: state.language === "ar" ? "تم اعتماد التقييم وتصديره إلى الصفحة الرئيسية." : "Valuation approved and exported to Home.",
      activePanel: "home"
    });
  }

  function setManualInput(field, value) {
    state.manualInputs[field] = value;
    updateResearch();
  }

  async function clearLocalData() {
    if (readOnly) return;
    createLocalStateBackup(storage, storage.getItem(STORAGE_KEY), "manual-clear");
    clearJournal();
    await clearMarket();
    storage.removeItem(STORAGE_KEY);
    storage.removeItem("equityResearchLanguage");
    window.sessionStorage?.clear();
    window.location.reload();
  }

  function createInvestmentBackup() {
    storage.assertCurrent();
    return createInvestmentDataBackup(state);
  }

  function refreshLocalBackupRegistry() {
    if (readOnly) return;
    set({ localBackupRegistry: findLocalFranklinBackups(storage) });
  }

  function previewLocalBackupRestore(key) {
    if (readOnly) return;
    const result = readLocalFranklinBackup(storage, key);
    if (!result.valid) {
      set({
        restorePreview: { valid: false, errors: result.errors || ["Backup could not be read."], backup: null, preview: null },
        notice: state.language === "ar" ? "تعذر قراءة النسخة المحلية." : "Could not read the local backup."
      });
      return;
    }
    const backup = {
      schemaVersion: "franklin-investment-backup/v1",
      appName: "Franklin Research",
      exportedAt: result.preview.exportedAt,
      data: result.state,
      diagnostics: result.diagnostics,
      localBackupKey: key
    };
    set({
      restorePreview: {
        valid: true,
        errors: [],
        backup,
        preview: {
          exportedAt: result.preview.exportedAt,
          companyCount: result.preview.tickerCount,
          externalReportCount: result.preview.reportCount,
          historicalRequirementSets: result.preview.historicalRequirementSetCount,
          supplementCount: result.preview.supplementCount,
          evaluatedCompanies: result.preview.evaluatedCompanyCount,
          currentReportCount: Object.values(state.externalAnalyses || {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0),
          source: "localStorage"
        }
      },
      notice: state.language === "ar"
        ? "تم العثور على نسخة محلية قابلة للاستعادة. راجع الملخص قبل الاستعادة."
        : "A local recovery backup is ready. Review the preview before restoring."
    });
  }

  function previewInvestmentRestore(text) {
    const result = parseInvestmentDataBackup(text);
    set({
      restorePreview: result,
      notice: result.valid
        ? (state.language === "ar" ? "تمت قراءة النسخة الاحتياطية. راجع الملخص ثم اختر دمج أو استبدال." : "Backup parsed. Review the preview, then merge or replace.")
        : (state.language === "ar" ? "النسخة الاحتياطية غير صالحة." : "Backup is not valid.")
    });
  }

  function cancelInvestmentRestore() {
    set({ restorePreview: null, notice: "" });
  }

  function restoreInvestmentBackup(mode = "merge") {
    if (readOnly) return;
    if (!state.restorePreview?.valid || !state.restorePreview.backup) return;
    const next = mode === "replace"
      ? replaceInvestmentDataBackup(state, state.restorePreview.backup)
      : mergeInvestmentDataBackup(state, state.restorePreview.backup);
    const migrated = migrateFranklinState(next).state;
    const validation = validateRestoredCandidate(state.restorePreview.backup.data || {}, migrated);
    if (!validation.valid) {
      set({
        notice: state.language === "ar"
          ? "أوقفت الاستعادة لأن التحقق وجد أن تقارير أو متطلبات ستنقص."
          : "Restore was stopped because validation detected dropped reports or requirements."
      });
      return;
    }
    createLocalStateBackup(storage, storage.getItem(STORAGE_KEY), "pre-restore");
    const normalizedExternalAnalyses = normalizeExternalAnalysesCollection(migrated.externalAnalyses || {});
    set({
      ...migrated,
      externalAnalyses: normalizedExternalAnalyses,
      historicalRequirementSets: normalizeHistoricalRequirementSets(migrated.historicalRequirementSets || {}, normalizedExternalAnalyses),
      localBackupRegistry: readOnly ? [] : findLocalFranklinBackups(storage),
      restorePreview: null,
      notice: state.language === "ar"
        ? (mode === "replace" ? "تم استبدال بيانات Franklin من النسخة الاحتياطية." : "تم دمج النسخة الاحتياطية مع بيانات Franklin الحالية.")
        : (mode === "replace" ? "Franklin data replaced from backup." : "Backup merged with current Franklin data.")
    });
  }

  function setLanguage(language) {
    if (readOnly) return;
    const normalized = normalizeLanguage(language);
    setLanguageContext(normalized);
    storage.setItem("equityResearchLanguage", normalized);
    const research = runEquityResearch(state.company, state.manualInputs);
    set({
      language: normalized,
      research,
      institutionalResearch: buildInstitutionalResearch(research)
    });
  }

  function setEvaluatedSort(key) {
    const current = state.evaluatedSort || { key: "rankingPosition", direction: "asc" };
    const direction = current.key === key && current.direction === "desc" ? "asc" : "desc";
    set({ evaluatedSort: { key, direction } });
  }

  function setRankingFilter(filter) {
    set({ rankingFilter: filter, comparisonOpen: false });
  }

  function setSectorFilter(sector) {
    set({ sectorFilter: sector, comparisonOpen: false });
  }

  function toggleCompareSelection(ticker) {
    const selected = new Set(state.compareSelectedTickers);
    if (selected.has(ticker)) selected.delete(ticker);
    else if (selected.size < 5) selected.add(ticker);
    set({ compareSelectedTickers: [...selected] });
  }

  function openComparison() {
    const selected = state.compareSelectedTickers.filter((ticker) => state.evaluatedCompanies.some((item) => item.ticker === ticker));
    set({ compareSelectedTickers: selected, comparisonOpen: selected.length >= 2 && selected.length <= 5 });
  }

  function closeComparison() {
    set({ comparisonOpen: false });
  }

  function openEvaluatedCompany(ticker) {
    const item = state.evaluatedCompanies.find((entry) => entry.ticker === ticker);
    if (!item) return;
    if (item.approvedReport) {
      const workspace = createValuationWorkspace({
        ticker: item.ticker,
        name: item.companyName,
        sector: item.sector,
        quote: { price: item.currentPrice }
      }, {
        id: `approved-${item.valuationVersion || item.ticker}`,
        ticker: item.ticker,
        companyName: item.companyName,
        status: "Approved",
        researchStatus: "Approved",
        inputs: item.approvedInputSnapshot || {},
        sectionSources: item.approvedSourceSnapshot || {},
        report: item.approvedReport,
        renderedReport: item.approvedReportText || "",
        investorNotes: item.investorNotes || "",
        versions: item.valuationVersions || []
      });
      set({
        valuationWorkspace: {
          ...workspace,
          status: "Approved",
          researchStatus: "Approved",
          approvedVersionId: item.valuationVersion,
          approvedAt: item.approvalTimestamp
        },
        activePanel: "workspace",
        notice: "",
        searchResults: []
      });
      return;
    }
    const manualInputs = item.manualInputsSnapshot || state.manualInputs;
    const company = item.companySnapshot || createCompanyShell(ticker);
    const research = runEquityResearch(company, manualInputs);
    set({
      company,
      manualInputs,
      research,
      institutionalResearch: buildInstitutionalResearch(research),
      activePanel: "summary",
      loading: false,
      processingStage: "idle",
      notice: "",
      searchResults: []
    });
  }

  function saveRun() {
    const item = {
      id: String(Date.now()),
      date: new Date().toISOString().slice(0, 10),
      ticker: state.company.ticker,
      decision: state.research.decision.label,
      confidence: state.research.decision.confidence,
      status: state.research.decision.status,
      price: toNumber(state.company.quote?.price),
      fairValue: state.research.valuation.compositeFairValue,
      marginOfSafety: state.research.valuation.marginOfSafety
    };
    set({ history: [item, ...state.history], activePanel: "history" });
  }

  function setWatchDraft(field, value) {
    state.watchDraft[field] = value;
    set({ watchDraft: { ...state.watchDraft } });
  }

  function saveWatchItem() {
    const item = {
      id: state.company.ticker,
      ticker: state.company.ticker,
      name: state.company.name,
      decision: state.research.decision.label,
      confidence: state.research.decision.confidence,
      investmentThesis: state.watchDraft.thesis || state.institutionalResearch.thesis.whyInvest.join(" "),
      targetPrice: toNumber(state.watchDraft.targetPrice),
      reviewDate: state.watchDraft.reviewDate,
      notes: state.watchDraft.notes,
      updatedAt: new Date().toISOString()
    };
    const rest = state.watchList.filter((entry) => entry.id !== item.id);
    set({ watchList: [item, ...rest], activePanel: "watchlist" });
  }

  function removeWatchItem(id) {
    set({ watchList: state.watchList.filter((item) => item.id !== id) });
  }

  function setLibraryFilter(value) {
    set({ libraryFilter: value || "all" });
  }

  function setLibrarySort(value) {
    set({ librarySort: value || "latest" });
  }

  return {
    state,
    set,
    refreshPresentation() {
      listeners.forEach(listener => listener(state, { presentationOnly: true }));
    },
    setCompany,
    openValuationWorkspace,
    startBlankAnalysis,
    loadDemoAnalysis,
    loadDemoExternalAnalysis,
    openExternalImport,
    parseExternalImport,
    setExternalImportMode,
    selectExternalJsonFile,
    clearExternalImport,
    cancelExternalImport,
    updateExternalDraftField,
    updateExternalDraftJson,
    saveExternalDraft,
    saveExternalIncompleteDraft,
    currentMissingRequirementsPrompt,
    currentFullAnalysisPrompt,
    currentExternalAnalysisJsonTemplate,
    currentNewEarningsAnalysisPrompt,
    openEarningsUpdate,
    closeEarningsUpdate,
    updateEarningsUpdateField,
    prepareEarningsUpdatePrompt,
    currentEarningsUpdatePrompt,
    parseEarningsUpdateJson,
    saveEarningsUpdate,
    openSupplementInput,
    cancelExternalSupplement,
    parseExternalSupplement,
    resolveSupplementConflict,
    applyExternalSupplement,
    selectHistoricalRequirementSet,
    openExternalReport,
    openCompanyProfile,
    openQuarterlyScorecard,
    closeQuarterlyScorecard,
    setQuarterlyScorecardYear,
    selectQuarterlyScorecardCell,
    selectQuarterlyEarningsQuarter,
    editExternalReport,
    startExternalReportCompletion,
    removeExternalReport,
    removeAllExternalReports,
    clearAnalystPaste,
    setWorkspaceField,
    setWorkspaceSectionSource,
    setWorkspacePaste,
    parseWorkspaceSection,
    saveParsedWorkspaceValues,
    confirmWorkspaceValue,
    rejectWorkspaceValue,
    markWorkspaceValueNotAvailable,
    setWorkspaceOverride,
    setWorkspaceInvestorNotes,
    runWorkspaceValuation,
    runAnalystBrainValuation,
    editWorkspaceData,
    approveAndExportWorkspace,
    setManualInput,
    clearLocalData,
    createInvestmentBackup,
    refreshLocalBackupRegistry,
    previewLocalBackupRestore,
    previewInvestmentRestore,
    cancelInvestmentRestore,
    restoreInvestmentBackup,
    setLibraryFilter,
    setLibrarySort,
    setLanguage,
    setEvaluatedSort,
    setRankingFilter,
    setSectorFilter,
    toggleCompareSelection,
    openComparison,
    closeComparison,
    openEvaluatedCompany,
    saveRun,
    setWatchDraft,
    saveWatchItem,
    removeWatchItem,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

export function reconcileDeletedReportHistory(state = {}, ticker = "", reportIds = [], now = new Date()) {
  const normalizedTicker = String(ticker || "").trim().toUpperCase();
  const deleted = new Set(reportIds.filter(Boolean));
  const deletedAt = now.toISOString();
  const requirementBucket = (state.historicalRequirementSets?.[normalizedTicker] || []).map((item) => deleted.has(item?.createdFromAnalysisId)
    ? { ...item, sourceAnalysisDeletedAt: deletedAt }
    : item);
  const quarterBucket = (state.quarterlyEarningsHistory?.[normalizedTicker] || []).map((item) => {
    const removed = [...new Set([
      ...(item?.analysisId && deleted.has(item.analysisId) ? [item.analysisId] : []),
      ...(item?.sourceAnalysisIds || []).filter((id) => deleted.has(id))
    ])];
    if (!removed.length) return item;
    return {
      ...item,
      analysisId: deleted.has(item.analysisId) ? null : item.analysisId,
      sourceAnalysisIds: (item.sourceAnalysisIds || []).filter((id) => !deleted.has(id)),
      deletedSourceAnalysisIds: [...new Set([...(item.deletedSourceAnalysisIds || []), ...removed])],
      sourceAnalysisDeletedAt: deletedAt
    };
  });
  return {
    historicalRequirementSets: { ...(state.historicalRequirementSets || {}), [normalizedTicker]: requirementBucket },
    quarterlyEarningsHistory: { ...(state.quarterlyEarningsHistory || {}), [normalizedTicker]: quarterBucket }
  };
}

function normalizeEvaluatedSort(sort) {
  const defaultSort = { key: "rankingPosition", direction: "asc" };
  if (!sort?.key) return defaultSort;
  if (sort.key === "maxFairValueUpside" && sort.direction === "desc") return defaultSort;
  return sort;
}

function load(storage) {
  return migrateStoredFranklinState(storage, STORAGE_KEY).state;
}

function persist(storage, state, expectedRevision) {
  const serialized = JSON.stringify({
    stateSchemaVersion: FRANKLIN_STATE_SCHEMA_VERSION,
    stateRevision: state.stateRevision,
    __franklinMigration: state.bootDiagnostics,
    company: state.company,
    manualInputs: state.manualInputs,
    language: state.language,
    theme: "dark",
    activePanel: state.activePanel,
    libraryFilter: state.libraryFilter,
    librarySort: state.librarySort,
    evaluatedSort: state.evaluatedSort,
    rankingFilter: state.rankingFilter,
    sectorFilter: state.sectorFilter,
    compareSelectedTickers: state.compareSelectedTickers,
    comparisonOpen: state.comparisonOpen,
    evaluatedCompanies: state.evaluatedCompanies,
    externalAnalyses: state.externalAnalyses,
    externalReportSelection: state.externalReportSelection,
    historicalRequirementSets: state.historicalRequirementSets,
    quarterlyEarningsHistory: state.quarterlyEarningsHistory,
    history: state.history,
    watchList: state.watchList,
    watchDraft: state.watchDraft
  });
  const previous = storage.getItem(STORAGE_KEY);
  const actualRevision = readPersistedRevision(previous);
  if (actualRevision !== expectedRevision) {
    const error = new Error(`Franklin state changed in another tab (expected revision ${expectedRevision}, found ${actualRevision}).`);
    error.code = "FRANKLIN_STORAGE_CONFLICT";
    error.expectedRevision = expectedRevision;
    error.actualRevision = actualRevision;
    throw error;
  }
  try {
    storage.setItem(STORAGE_KEY, serialized);
    if (storage.getItem(STORAGE_KEY) !== serialized) throw new Error("Persistent storage verification failed.");
  } catch (error) {
    try {
      if (previous === null) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, previous);
    } catch {
      // Preserve the original storage exception; rollback is best-effort.
    }
    throw error;
  }
}

function readPersistedRevision(raw) {
  if (raw === null) return 0;
  try {
    const parsed = JSON.parse(raw);
    return Number.isSafeInteger(parsed?.stateRevision) && parsed.stateRevision >= 0 ? parsed.stateRevision : 0;
  } catch {
    const error = new Error("Franklin cannot compare state revisions because persistent storage is malformed.");
    error.code = "FRANKLIN_STORAGE_INVALID";
    throw error;
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createExternalImportState() {
  return {
    journeyStep: 1,
    companyQuery: "",
    companyError: "",
    promptCopied: false,
    inputMode: "file",
    rawText: "",
    tickerHint: "",
    draftReport: null,
    draftJson: "",
    validation: { valid: false, errors: [], warnings: [] },
    duplicate: null,
    conflict: null,
    file: null,
    technicalDetails: "",
    requirementMatch: { status: "none", candidates: [] },
    parserSource: null,
    usedAi: false,
    missingPromptFallback: "",
    copyFallbackText: "",
    copyFallbackTitle: "",
    copyFallbackAction: "",
    supplement: createSupplementState(),
    stage: "paste",
    editing: false
  };
}

function resolveImportIdentity(value = {}) {
  const embedded = value?.metadata?.franklinV3Report || {};
  const identity = value?.reportIdentity || embedded.reportIdentity || {};
  return {
    schemaVersion: String(value?.schemaVersion || "").trim(),
    ticker: normalizeTickerHint(identity.ticker || value?.company?.ticker || value?.ticker),
    targetAnalysisId: String(value?.targetAnalysisId || "").trim(),
    previousAnalysisId: String(identity.previousAnalysisId || "").trim(),
    analysisType: String(value?.analysisType || value?.metadata?.analysisType || embedded.analysisType || "").trim()
  };
}

function applyImportContextHints(report, { tickerHint } = {}) {
  if (!report) return report;
  if (!tickerHint || report.company?.ticker) return report;
  return updateExternalAnalysisField(report, "company.ticker", tickerHint);
}

function normalizeTickerHint(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, "")
    .slice(0, 12);
}

function createSupplementState() {
  return {
    open: false,
    rawText: "",
    parsedSupplement: null,
    validation: { valid: false, errors: [], warnings: [] },
    mergePreview: null,
    parserSource: null,
    usedAi: false,
    conflictResolutions: {},
    manualValues: {},
    stage: "idle"
  };
}

function createEarningsUpdateState() {
  return {
    open: false,
    step: 1,
    ticker: "",
    reportId: "",
    selectedQuarter: null,
    selectedEarningsQuarter: null,
    selectedYear: null,
    selectedPeriod: "",
    earningsText: "",
    generatedPrompt: "",
    responseText: "",
    parsedReport: null,
    preview: null,
    validation: { valid: false, errors: [], warnings: [] },
    error: ""
  };
}

function earningsPeriodSelectionFromWorkflow(workflow = {}) {
  return resolveEarningsPeriodSelection({}, {
    quarter: workflow.selectedQuarter,
    year: workflow.selectedYear,
    reportPeriod: workflow.selectedPeriod
  });
}

function validateEarningsUpdateSelection(report = {}, validation = {}, workflow = {}, language = "ar") {
  const errors = [...(validation.errors || [])];
  const expectedPeriod = workflow.selectedPeriod || "";
  if (!earningsPeriodMatches(report.reportPeriod, expectedPeriod)) {
    errors.push({
      field: "reportPeriod",
      message: language === "ar"
        ? `الربع غير مطابق. اخترت ${expectedPeriod} لكن JSON يحتوي على ${report.reportPeriod || "فترة غير محددة"}.`
        : `Quarter mismatch. Expected ${expectedPeriod}, received ${report.reportPeriod || "an unspecified period"}.`
    });
  }
  return { ...validation, valid: Boolean(validation.valid) && errors.length === 0, errors };
}

function createQuarterlyScorecardState() {
  return {
    ticker: "",
    year: null,
    selectedMetricKey: null,
    selectedQuarter: null,
    originTicker: "",
    originReportId: ""
  };
}

export function createEarningsUpdatePreview(currentReport = {}, incomingReport = {}, validation = {}) {
  const paths = [
    ["analysisDate", "Analysis Date"],
    ["reportPeriod", "Report Period"],
    ["fairValueSummary.currentPrice", "Current Price"],
    ["fairValueSummary.fairValueLow", "Bear Fair Value"],
    ["fairValueSummary.fairValueBase", "Base Fair Value"],
    ["fairValueSummary.fairValueHigh", "Bull Fair Value"],
    ["fairValueSummary.probabilityWeightedFairValue", "Weighted Fair Value"],
    ["fairValueSummary.upsideDownsidePercent", "Base Upside"],
    ["metadata.franklinV3.reviewStatus", "Valuation Review"],
    ["metadata.franklinV3.valuationBridge.whyBaseChangedOrNot", "Valuation Bridge"],
    ["metadata.franklinV3.thesisStatus", "Thesis Status"],
    ["scores.quality", "Quality"],
    ["scores.growth", "Growth"],
    ["scores.valuation", "Valuation"],
    ["scores.risk", "Risk severity / شدة المخاطر"],
    ["decision.investmentScore", "Overall"],
    ["decision.action", "Recommendation"],
    ["decision.confidence", "Confidence"],
    ["thesis.shortSummary", "Thesis"],
    ["earningsQuality.status", "Earnings Quality"],
    ["financialHighlights.revenue", "Revenue"],
    ["financialHighlights.revenueGrowthPct", "Revenue Growth"],
    ["financialHighlights.epsReported", "Reported EPS"],
    ["financialHighlights.operatingMarginPct", "Operating Margin"],
    ["financialHighlights.freeCashFlow", "Free Cash Flow"],
    ["financialHighlights.cash", "Cash"],
    ["financialHighlights.debt", "Debt"],
    ["growthHighlights.marginTrend", "Margin Trend"],
    ["previousRequirementsEvaluation.summary", "Earnings Summary"],
    ["previousRequirementsEvaluation.requirementsAssessment.weightedAchievement", "Requirement Achievement"],
    ["previousRequirementsEvaluation.requirementsAssessment.coverageWeightPct", "Requirement Coverage"],
    ["previousRequirementsEvaluation.requirementsAssessment.achievementOfTotalWeightPct", "Total Weight Achievement"],
    ["previousRequirementsEvaluation.requirementsAssessment.overallStatus", "Requirement Status"],
    ["priceTargetRequirements.currentJustifiedValue", "Current Justified Value"],
    ["priceTargetRequirements.mode", "Requirement Mode"],
    ["priceTargetRequirements.targetValue", "Next Target"]
  ];
  const changes = [];
  let newFields = 0;
  let updatedFields = 0;
  for (const [path, label] of paths) {
    const before = path === "scores.risk" ? riskPreviewValue(currentReport) : getPathValue(currentReport, path);
    const after = path === "scores.risk" ? riskPreviewValue(incomingReport) : getPathValue(incomingReport, path);
    if (isDisplayMissing(after)) continue;
    if (isDisplayMissing(before)) {
      newFields += 1;
      changes.push({ path, label, type: "new", before, after });
      continue;
    }
    if (!sameDisplayValue(before, after)) {
      updatedFields += 1;
      changes.push({ path, label, type: "changed", before, after });
    }
  }
  const collectionFields = [
    ["risks", "Risks"],
    ["catalysts", "Catalysts"],
    ["monitoringChecklist", "Monitoring Checklist"],
    ["guidance", "Guidance"],
    ["estimateRevisions", "Estimate Revisions"],
    ["companySpecificKpis", "Company KPIs"],
    ["previousRequirementsEvaluation.requirements", "Previous Requirements Results"],
    ["priceTargetRequirements.requirements", "Next Requirements"]
  ];
  for (const [path, label] of collectionFields) {
    const before = path === "scores.risk" ? riskPreviewValue(currentReport) : getPathValue(currentReport, path);
    const after = path === "scores.risk" ? riskPreviewValue(incomingReport) : getPathValue(incomingReport, path);
    const beforeCount = Array.isArray(before) ? before.length : isDisplayMissing(before) ? 0 : 1;
    const afterCount = Array.isArray(after) ? after.length : isDisplayMissing(after) ? 0 : 1;
    if (afterCount > 0 && (afterCount !== beforeCount || !sameDisplayValue(before, after))) {
      if (beforeCount === 0) newFields += 1;
      else updatedFields += 1;
      changes.push({ path, label, type: beforeCount === 0 ? "new" : "changed", before: beforeCount, after: afterCount });
    }
  }
  return {
    fieldsToUpdate: changes.length,
    newFields,
    updatedFields,
    missingOrInvalidFields: (validation.errors || []).length,
    warningFields: (validation.warnings || []).length,
    changes: changes.slice(0, 12)
  };
}

function riskPreviewValue(report = {}) {
  const risk = report.scores?.risk;
  if (risk == null) return null;
  return `${risk}/100 (${hasComparableRiskScore(report) ? "الأعلى أخطر / higher is riskier" : "اتجاه غير موثق / unknown direction"})`;
}

function getPathValue(object = {}, path = "") {
  return String(path || "").split(".").reduce((current, key) => current == null ? undefined : current[key], object);
}

function isDisplayMissing(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function sameDisplayValue(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function prepareExternalDraftReport(report, validation, historicalRequirementSets = {}, options = {}) {
  const historical = prepareHistoricalRequirementEvaluation(report, historicalRequirementSets, options);
  const reportWithCompletion = attachCompletionStatus(historical.report, validation);
  return {
    report: reportWithCompletion,
    validation,
    requirementMatch: historical.match
  };
}

function prepareExternalReportForSave(report) {
  return attachRequirementSetIdentityToReport(ensureLocalExternalReportId(report));
}

function ensureLocalExternalReportId(report) {
  if (report?.id) return report;
  const ticker = normalizeTickerHint(report?.company?.ticker || "EXT") || "EXT";
  const date = String(report?.analysisDate || new Date().toISOString().slice(0, 10)).replace(/[^0-9A-Za-z-]/g, "");
  const hash = report?.metadata?.rawHash || String(Date.now());
  const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  return { ...report, id: `${ticker}-${date}-${hash}-${stamp}` };
}

function ensureExternalCompletionStatus(report) {
  if (!report) return null;
  if (report.completionStatus?.status && report.completionStatus?.requiredTotal) return report;
  const validation = validateExternalAnalysisReport(report);
  return attachCompletionStatus(report, validation);
}

function externalSupplementContext(report) {
  return {
    ticker: report.company?.ticker || null,
    company: report.company?.name || null,
    targetAnalysisId: report.id || null,
    analysisDate: report.analysisDate || null,
    reportPeriod: report.reportPeriod || null,
    priceAtAnalysis: report.fairValueSummary?.currentPrice ?? null
  };
}

function externalReportCompanyShell(report) {
  return {
    ...createCompanyShell(report.company?.ticker || "EXT"),
    ticker: report.company?.ticker || "EXT",
    name: report.company?.name || report.company?.ticker || "",
    sector: report.company?.sector || "",
    industry: report.company?.industry || "",
    currency: report.company?.currency || "USD",
    quote: { price: report.fairValueSummary?.currentPrice ?? null }
  };
}
