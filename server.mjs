import crypto from "node:crypto";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lastCompletedSession } from "./src/timing/engine.js";
import { SECTOR_SYMBOLS, sectorETF } from "./src/timing/provider.js";
import { isBillingId } from "./billing/subscriptions.mjs";

export const APP_VERSION = "10.0.0";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultPublicDir = path.join(__dirname, "public");
const SESSION_COOKIE = "franklin_research_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const DEFAULT_BODY_LIMIT = 24_000;
const PARSER_BODY_LIMIT = 260_000;
const FMP_TIMEOUT_MS = 12_000;
const OPENAI_TIMEOUT_MS = 24_000;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

const publicUnauthenticatedPaths = new Set([
  "/login.html",
  "/manifest.webmanifest",
  "/offline.html",
  "/src/login.js",
  "/assets/app-icon.png",
  "/assets/apple-touch-icon.png",
  "/assets/icon-192.png",
  "/assets/icon-512.png",
  "/assets/franklin-make-money-coin-icon-1024.png"
]);

export function createAppServer(options = {}) {
  const env = options.env || process.env;
  const publicDir = options.publicDir || defaultPublicDir;
  const rateStore = options.rateStore || new Map();
  const fetchImpl = options.fetch || globalThis.fetch;
  const historyCache = new Map();
  const billingMode = env.FRANKLIN_REQUIRE_SUBSCRIPTION === undefined
    ? "false" : String(env.FRANKLIN_REQUIRE_SUBSCRIPTION).trim().toLowerCase();

  return http.createServer(async (request, response) => {
    applySecurityHeaders(response, env);

    try {
      const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

      if (url.pathname.startsWith("/api/")) {
        if (!isAllowedOrigin(request, env)) {
          sendApiError(response, request, 403, "ORIGIN_NOT_ALLOWED");
          return;
        }
        applyCorsHeaders(response, request, env);
        if (request.method === "OPTIONS") {
          response.writeHead(204);
          response.end();
          return;
        }
      }

      if (request.method === "GET" && url.pathname === "/api/health") {
        sendJson(response, 200, {
          status: "ok",
          version: APP_VERSION,
          fmpConfigured: Boolean(env.FMP_API_KEY),
          openAiConfigured: Boolean(env.OPENAI_API_KEY),
          accessProtectionConfigured: Boolean(env.APP_ACCESS_PASSWORD)
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/session") {
        sendJson(response, 200, {
          authenticated: isAuthenticated(request, env),
          accessProtectionConfigured: Boolean(env.APP_ACCESS_PASSWORD),
          version: APP_VERSION
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/login") {
        await checkRateLimit(request, response, rateStore, env, "login", 10);
        await handleLogin(request, response, env);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/logout") {
        clearSessionCookie(response, request, env);
        sendJson(response, 200, { ok: true });
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        if (!isAuthenticated(request, env)) {
          sendApiError(response, request, 401, "AUTH_REQUIRED");
          return;
        }
        await checkRateLimit(request, response, rateStore, env, `${request.method}:${url.pathname}`, rateLimitFor(url.pathname, env));
        // The existing private login is shared. It cannot prove membership.
        // A commercial host must resolve an independent authenticated owner.
        if (billingMode !== "false") {
          if (billingMode !== "true" && billingMode !== "1") throw new HttpError(503, "BILLING_UNAVAILABLE");
          const accountView = request.method === "GET" && url.pathname === "/api/subscription";
          const membership = await checkSubscription(request, options, accountView);
          if (accountView) return sendJson(response, 200, membership);
        }
      }

      if (request.method === "POST" && url.pathname === "/api/search") {
        await handleSearch(request, response, env, fetchImpl);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/research-data") {
        await handleResearchData(request, response, env, fetchImpl);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/timing-market") {
        await handleTimingMarket(request, response, env, fetchImpl, historyCache, options.now?.() ?? new Date());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/parse-investment-analyst") {
        await handleInvestmentAnalystParse(request, response, env, fetchImpl);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/parse-external-analysis") {
        await handleExternalAnalysisParse(request, response, env, fetchImpl);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/parse-external-analysis-supplement") {
        await handleExternalAnalysisSupplementParse(request, response, env, fetchImpl);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        sendApiError(response, request, 404, "NOT_FOUND");
        return;
      }

      await serveStatic(request, response, url, { env, publicDir });
    } catch (error) {
      if (error instanceof HttpError) {
        sendApiError(response, request, error.status, error.code);
        return;
      }
      if ((request.url || "").startsWith("/api/")) {
        sendApiError(response, request, 500, "SERVER_ERROR");
        return;
      }
      sendText(response, 404, "Not found", "text/plain; charset=utf-8");
    }
  });
}

// Authorization runs before any paid handler or provider cache lookup. Resolve
// an authenticated identity independently of query parameters and request JSON.
async function checkSubscription(request, options, accountView) {
  const ledger = options.subscriptionLedger;
  if (typeof options.resolveSubscriber !== "function" || typeof ledger?.status !== "function") {
    throw new HttpError(503, "BILLING_UNAVAILABLE");
  }
  const clock = () => Number(options.now ? options.now() : Date.now());
  try {
    const owner = await options.resolveSubscriber(request);
    if (!isBillingId(owner)) throw new HttpError(401, "AUTH_REQUIRED");
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) throw new HttpError(503, "BILLING_UNAVAILABLE");
    const status = await ledger.status(owner, at);
    if (typeof status?.active !== "boolean" || (status.owner !== undefined && status.owner !== owner)) {
      throw new HttpError(503, "BILLING_UNAVAILABLE");
    }
    if (status.active && !Number.isSafeInteger(status.paidThrough)) throw new HttpError(503, "BILLING_UNAVAILABLE");
    const active = status.active && status.paidThrough > at && status.paidThrough > clock();
    if (!accountView) {
      if (!active) throw new HttpError(403, "SUBSCRIPTION_REQUIRED");
      return;
    }
    // Inactive users may still see their own billing history. Never reflect
    // extra provider fields, payment IDs or owner metadata to a browser.
    const rows = await ledger.invoices(owner);
    const invoices = rows.map(({ id, owner: billedTo, amount, currency, starts, ends, refunded }) => {
      if ((billedTo !== undefined && billedTo !== owner) || !isBillingId(id) ||
          !Number.isSafeInteger(amount) || amount <= 0 || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
          !Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || starts < 0 || ends <= starts ||
          ![0, 1, true, false].includes(refunded)) throw new HttpError(503, "BILLING_UNAVAILABLE");
      return { id, amount, currency, starts, ends, refunded };
    });
    return { active, paidThrough: active ? status.paidThrough : null, renews: active && status.renews === true, invoices };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "BILLING_UNAVAILABLE");
  }
}

export function startServer(options = {}) {
  const env = options.env || process.env;
  const preferredPort = Number(env.PORT || 4321);
  const host = env.HOST || "0.0.0.0";
  const server = createAppServer(options);
  let activePort = preferredPort;
  let attempts = 0;

  server.on("error", (error) => {
    if ((error.code === "EADDRINUSE" || error.code === "EPERM") && attempts < 20 && !env.PORT) {
      attempts += 1;
      activePort += 1;
      server.listen(activePort, host);
      return;
    }
    throw error;
  });

  server.on("listening", () => {
    console.log(`Franklin Research ${APP_VERSION} is running at http://${host}:${activePort}`);
  });

  server.listen(activePort, host);
  return server;
}

async function serveStatic(request, response, url, { env, publicDir }) {
  const authenticated = isAuthenticated(request, env);
  const pathname = normalizePathname(url.pathname);

  if (!authenticated && !publicUnauthenticatedPaths.has(pathname)) {
    if (acceptsHtml(request, pathname)) {
      await sendFile(response, path.join(publicDir, "login.html"));
      return;
    }
    sendText(response, 401, "Authentication required", "text/plain; charset=utf-8");
    return;
  }

  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(publicDir, safePath.replace(/^\/+/, "")));
  if (!filePath.startsWith(publicDir + path.sep) && filePath !== publicDir) {
    sendText(response, 403, "Forbidden", "text/plain; charset=utf-8");
    return;
  }

  try {
    await sendFile(response, filePath, { env, publicDir });
  } catch {
    if (acceptsHtml(request, pathname) && authenticated) {
      await sendFile(response, path.join(publicDir, "index.html"), { env, publicDir });
      return;
    }
    sendText(response, 404, "Not found", "text/plain; charset=utf-8");
  }
}

async function sendFile(response, filePath, { env, publicDir } = {}) {
  let body = await readFile(filePath);
  const relative = publicDir && path.relative(publicDir, filePath);
  const headers = {
    "Content-Type": mime[path.extname(filePath)] || "application/octet-stream",
    // Login and app HTML share a URL. Re-check the private cookie after every
    // login, logout or session expiry, including requests for protected assets.
    "Cache-Control": "private, no-store",
    "Vary": "Cookie"
  };
  if (relative === "index.html") {
    // Only an authenticated private app document offers a server session lock.
    body = Buffer.from(body.toString("utf8").replace("<html ", "<html data-franklin-private "));
  }
  if (relative === "index.html" || relative === "rescue.html") {
    // These two files are immutable trusted templates with no interpolated data.
    // Permit their exact classic scripts while retaining the ban on handlers.
    const html = body.toString("utf8").replace(/\r\n?/g, "\n");
    const hashes = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), ([, source]) =>
      `'sha256-${crypto.createHash("sha256").update(source).digest("base64")}'`);
    headers["Content-Security-Policy"] = contentSecurityPolicy(env, hashes);
  } else if (relative === "service-worker.js") {
    // Cache Storage is independent of HTTP Cache-Control. Pages keeps the
    // static worker; the authenticated host may only store the offline page.
    body = Buffer.concat([Buffer.from("self.FRANKLIN_PRIVATE_SERVER = true;\n"), body]);
  }
  response.writeHead(200, headers);
  response.end(body);
}

async function handleLogin(request, response, env) {
  if (!env.APP_ACCESS_PASSWORD) {
    sendApiError(response, request, 503, "ACCESS_PASSWORD_MISSING");
    return;
  }
  const body = await readJson(request, DEFAULT_BODY_LIMIT);
  const password = String(body.password || "");
  if (password.length > 200 || !constantTimeEqual(password, env.APP_ACCESS_PASSWORD)) {
    sendApiError(response, request, 401, "INVALID_PASSWORD");
    return;
  }
  setSessionCookie(response, request, env);
  sendJson(response, 200, { ok: true, version: APP_VERSION });
}

async function handleSearch(request, response, env, fetchImpl) {
  assertConfigured(env.FMP_API_KEY, "FMP_NOT_CONFIGURED");
  const body = await readJson(request, DEFAULT_BODY_LIMIT);
  const query = validateSearchQuery(body.query);
  const data = await fetchFmp(`/stable/search-symbol?query=${encodeURIComponent(query)}`, env.FMP_API_KEY, fetchImpl);
  if (!Array.isArray(data)) throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
  const results = data.slice(0, 10).map((item) => ({
    ticker: item.symbol || item.ticker,
    name: item.name || item.companyName || item.symbol,
    sector: item.exchange || item.exchangeShortName || "Market",
    industry: item.currency || "Equity",
    exchange: item.exchangeShortName || item.exchange || "",
    currency: item.currency || "USD"
  })).filter((item) => item.ticker);
  sendJson(response, 200, { results });
}

async function handleInvestmentAnalystParse(request, response, env, fetchImpl) {
  assertConfigured(env.OPENAI_API_KEY, "OPENAI_NOT_CONFIGURED");
  const body = await readJson(request, PARSER_BODY_LIMIT);
  const text = validatePastedText(body.text);
  const openAiResponse = await fetchProviderJson("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${env.OPENAI_API_KEY}`
    },
    body: JSON.stringify(openAiParserRequest({ ...body, text }, env)),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS)
  }, fetchImpl, "openai");

  const raw = openAiResponse.output_text
    || (Array.isArray(openAiResponse.output) ? openAiResponse.output.flatMap((item) => item.content || []).map((item) => item.text || "").join("\n") : "");
  try {
    const parsed = JSON.parse(raw || "{}");
    sendJson(response, 200, {
      source: parsed.source || "OpenAI",
      parsedFields: Array.isArray(parsed.parsedFields) ? parsed.parsedFields : [],
      explanations: Array.isArray(parsed.explanations) ? parsed.explanations : []
    });
  } catch {
    throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
  }
}

async function handleExternalAnalysisParse(request, response, env, fetchImpl) {
  assertConfigured(env.OPENAI_API_KEY, "OPENAI_NOT_CONFIGURED");
  const body = await readJson(request, PARSER_BODY_LIMIT);
  const text = validatePastedText(body.text);
  const openAiResponse = await fetchProviderJson("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${env.OPENAI_API_KEY}`
    },
    body: JSON.stringify(openAiExternalAnalysisParserRequest({ ...body, text }, env)),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS)
  }, fetchImpl, "openai");

  const raw = openAiResponse.output_text
    || (Array.isArray(openAiResponse.output) ? openAiResponse.output.flatMap((item) => item.content || []).map((item) => item.text || "").join("\n") : "");
  try {
    const parsed = JSON.parse(raw || "{}");
    sendJson(response, 200, {
      source: parsed.source || "OpenAI",
      report: parsed.report || parsed,
      explanations: Array.isArray(parsed.explanations) ? parsed.explanations : []
    });
  } catch {
    throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
  }
}

async function handleExternalAnalysisSupplementParse(request, response, env, fetchImpl) {
  assertConfigured(env.OPENAI_API_KEY, "OPENAI_NOT_CONFIGURED");
  const body = await readJson(request, PARSER_BODY_LIMIT);
  const text = validatePastedText(body.text);
  const openAiResponse = await fetchProviderJson("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${env.OPENAI_API_KEY}`
    },
    body: JSON.stringify(openAiExternalAnalysisSupplementParserRequest({ ...body, text }, env)),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS)
  }, fetchImpl, "openai");

  const raw = openAiResponse.output_text
    || (Array.isArray(openAiResponse.output) ? openAiResponse.output.flatMap((item) => item.content || []).map((item) => item.text || "").join("\n") : "");
  try {
    const parsed = JSON.parse(raw || "{}");
    sendJson(response, 200, {
      source: parsed.source || "OpenAI",
      supplement: parsed.supplement || parsed,
      explanations: Array.isArray(parsed.explanations) ? parsed.explanations : []
    });
  } catch {
    throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
  }
}

function openAiParserRequest(body, env) {
  return {
    model: env.OPENAI_MODEL || "gpt-4.1-mini",
    input: [
      {
        role: "system",
        content: [
          "You parse unstructured equity research data for a deterministic valuation engine.",
          "Use the supplied methodology as policy context, but do not calculate final fair value, recommendation, or investment score.",
          "Never invent missing financial values. Preserve standard financial terms in English.",
          "Return JSON only."
        ].join("\n")
      },
      {
        role: "user",
        content: JSON.stringify({
          language: body.language || "ar",
          task: "Extract company data fields from the pasted block. Return parsedFields only for values explicitly present or clearly stated.",
          methodologyText: truncate(String(body.methodologyText || ""), 80_000),
          outputSchema: body.outputSchema || null,
          expectedJsonShape: {
            source: "OpenAI",
            parsedFields: [
              {
                fieldId: "ticker",
                value: "AAPL",
                source: "User Paste",
                sourceDate: "YYYY-MM-DD or blank",
                confidence: 0.9,
                originalTextReference: "short supporting excerpt"
              }
            ],
            explanations: ["short Arabic notes about parsing limitations"]
          },
          pastedBlock: body.text
        })
      }
    ],
    text: { format: { type: "json_object" } }
  };
}

function openAiExternalAnalysisParserRequest(body, env) {
  return {
    model: env.OPENAI_MODEL || "gpt-4.1-mini",
    input: [
      {
        role: "system",
        content: [
          "You are a strict parser for completed external ChatGPT equity analysis reports.",
          "Extract only values explicitly contained in the supplied analysis.",
          "Do not perform new financial analysis.",
          "Do not calculate a new fair value.",
          "Do not change the original scores, fair values, or verdict.",
          "Do not create missing information. Missing values must be null.",
          "Preserve Arabic text where appropriate and preserve financial terminology in English when originally used.",
          "Never infer a recommendation not stated in the pasted analysis.",
          "Never recalculate valuation methods.",
          "Return valid JSON only with a top-level report object matching the requested shape."
        ].join("\n")
      },
      {
        role: "user",
        content: JSON.stringify({
          language: body.language || "ar",
          task: "Parse this completed external ChatGPT analysis into ExternalAnalysisReport JSON. Keep every missing field null and never compute or infer financial values.",
          expectedJsonShape: externalAnalysisJsonShape(),
          pastedAnalysis: body.text
        })
      }
    ],
    text: { format: { type: "json_object" } }
  };
}

function openAiExternalAnalysisSupplementParserRequest(body, env) {
  return {
    model: env.OPENAI_MODEL || "gpt-4.1-mini",
    input: [
      {
        role: "system",
        content: [
          "You are a strict parser for supplementary data that completes a previously imported equity research report.",
          "Extract only fields requested by the application.",
          "Do not rewrite the original analysis.",
          "Do not change old values unless the requested field is explicitly present in the supplement.",
          "Do not calculate a new Fair Value, recommendation, score, or thesis.",
          "Do not invent missing values. Use null when the supplementary response does not contain the requested value.",
          "Return valid JSON only with a top-level supplement object matching external-analysis-supplement/v1."
        ].join("\n")
      },
      {
        role: "user",
        content: JSON.stringify({
          language: body.language || "ar",
          task: "Parse this supplementary response into ExternalAnalysisSupplement JSON. Include only requested field paths.",
          missingFields: Array.isArray(body.missingFields) ? body.missingFields : [],
          reportContext: body.reportContext || null,
          expectedJsonShape: externalAnalysisSupplementJsonShape(),
          supplementaryResponse: body.text
        })
      }
    ],
    text: { format: { type: "json_object" } }
  };
}

function externalAnalysisSupplementJsonShape() {
  return {
    source: "OpenAI",
    supplement: {
      schemaVersion: "external-analysis-supplement/v1",
      ticker: "AAPL",
      targetAnalysisId: "existing report id or null",
      analysisDate: "YYYY-MM-DD or null",
      fields: {
        "fairValue.base": null,
        "decision.verdict": null
      },
      notes: [],
      sources: []
    },
    explanations: []
  };
}

function externalAnalysisJsonShape() {
  return {
    source: "OpenAI",
    report: {
      schemaVersion: "external-analysis-report/v1",
      analysisOrigin: "external_chatgpt",
      source: "ChatGPT",
      sourceModel: null,
      sourceConversation: null,
      analysisDate: "YYYY-MM-DD or null",
      reportPeriod: null,
      company: { ticker: null, name: null, sector: null, industry: null, currency: "USD" },
      market: { priceAtAnalysis: null, userAverageCost: null },
      scores: { quality: null, growth: null, valuation: null, risk: null, overall: null, moat: null, management: null },
      fairValue: { bear: null, base: null, bull: null, weightedFairValue: null, analystFairValue: null, upsideToBasePct: null, downsideToBearPct: null, upsideToBullPct: null },
      valuationMethods: { dcf: null, pe: null, evEbitda: null, ps: null, peg: null, sotp: null, other: null },
      financialHighlights: { revenue: null, revenueGrowthPct: null, operatingIncome: null, operatingIncomeGrowthPct: null, operatingMarginPct: null, epsReported: null, epsNormalized: null, operatingCashFlow: null, freeCashFlow: null, capex: null, cash: null, debt: null },
      growthHighlights: { revenueGrowth: null, epsGrowth: null, fcfGrowth: null, majorSegmentGrowth: null, marginTrend: null, marketShareTrend: null, tamComment: null },
      quality: { summary: null, strengths: [], weaknesses: [], moat: null, profitability: null, balanceSheet: null, capitalAllocation: null, earningsQuality: null },
      risks: [{ title: null, severity: null, explanation: null }],
      catalysts: [{ title: null, explanation: null }],
      thesis: { shortSummary: null, fullSummary: null },
      earningsQuality: { status: null, reportedVsNormalizedExplanation: null, oneOffItems: [] },
      watchItems: [],
      decision: { verdict: null, rationale: null, buyZone: null, fairZone: null, expensiveZone: null },
      sources: [{ title: null, url: null, sourceType: null }]
    },
    explanations: []
  };
}

async function handleResearchData(request, response, env, fetchImpl) {
  assertConfigured(env.FMP_API_KEY, "FMP_NOT_CONFIGURED");
  const body = await readJson(request, DEFAULT_BODY_LIMIT);
  const ticker = validateTicker(body.ticker);
  const [quoteData, profileData, consensusData, incomeData, balanceData, cashflowData, quarterlyIncomeData, quarterlyBalanceData, quarterlyCashflowData] = await Promise.all([
    fetchFmp(`/stable/quote?symbol=${encodeURIComponent(ticker)}`, env.FMP_API_KEY, fetchImpl),
    fetchFmp(`/stable/profile?symbol=${encodeURIComponent(ticker)}`, env.FMP_API_KEY, fetchImpl),
    fetchFmp(`/stable/price-target-consensus?symbol=${encodeURIComponent(ticker)}`, env.FMP_API_KEY, fetchImpl).catch(() => []),
    fetchFmp(`/stable/income-statement?symbol=${encodeURIComponent(ticker)}&limit=4`, env.FMP_API_KEY, fetchImpl),
    fetchFmp(`/stable/balance-sheet-statement?symbol=${encodeURIComponent(ticker)}&limit=4`, env.FMP_API_KEY, fetchImpl),
    fetchFmp(`/stable/cash-flow-statement?symbol=${encodeURIComponent(ticker)}&limit=4`, env.FMP_API_KEY, fetchImpl),
    fetchFmp(`/stable/income-statement?symbol=${encodeURIComponent(ticker)}&period=quarter&limit=8`, env.FMP_API_KEY, fetchImpl).catch(() => []),
    fetchFmp(`/stable/balance-sheet-statement?symbol=${encodeURIComponent(ticker)}&period=quarter&limit=8`, env.FMP_API_KEY, fetchImpl).catch(() => []),
    fetchFmp(`/stable/cash-flow-statement?symbol=${encodeURIComponent(ticker)}&period=quarter&limit=8`, env.FMP_API_KEY, fetchImpl).catch(() => [])
  ]);
  const quote = Array.isArray(quoteData) ? quoteData[0] || {} : quoteData || {};
  const profile = Array.isArray(profileData) ? profileData[0] || {} : profileData || {};
  if (!Object.keys(quote).length && !Object.keys(profile).length) throw new HttpError(404, "COMPANY_NOT_FOUND");

  const consensus = Array.isArray(consensusData) ? consensusData[0] || {} : consensusData || {};
  const financials = normalizeFinancials(incomeData, balanceData, cashflowData);
  const providerTimestamp = new Date().toISOString();
  const company = {
    ticker,
    name: quote.name || profile.companyName || ticker,
    sector: profile.sector || "Unknown",
    industry: profile.industry || "Unknown",
    currency: profile.currency || "USD",
    exchange: profile.exchangeShortName || profile.exchange || "",
    quote: {
      price: number(quote.price),
      marketCap: number(quote.marketCap),
      changePercent: percentNumber(quote.changesPercentage),
      enterpriseValue: number(quote.enterpriseValue),
      updatedAt: providerTimestamp
    },
    consensus: {
      target: firstNumber(consensus.targetConsensus, consensus.targetMean, consensus.priceTargetAverage, consensus.targetPrice),
      low: firstNumber(consensus.targetLow, consensus.priceTargetLow),
      high: firstNumber(consensus.targetHigh, consensus.priceTargetHigh),
      rating: "Consensus"
    },
    financials,
    financialTimeline: {
      annual: {
        incomeStatements: normalizeIncomeStatements(incomeData, "annual"),
        balanceSheets: normalizeBalanceSheets(balanceData, "annual"),
        cashFlowStatements: normalizeCashFlowStatements(cashflowData, "annual")
      },
      quarterly: {
        incomeStatements: normalizeIncomeStatements(quarterlyIncomeData, "quarterly"),
        balanceSheets: normalizeBalanceSheets(quarterlyBalanceData, "quarterly"),
        cashFlowStatements: normalizeCashFlowStatements(quarterlyCashflowData, "quarterly")
      }
    },
    qualitative: {
      moatSignals: [],
      riskSignals: [],
      managementNotes: []
    },
    researchProfile: normalizeResearchProfile(profile, providerTimestamp),
    earningsCenter: {},
    analystResearch: {},
    researchTimeline: []
  };
  sendJson(response, 200, {
    provider: {
      id: "fmp",
      name: "Financial Modeling Prep",
      timestamp: providerTimestamp,
      providerTypes: ["QuoteProvider", "FinancialProvider", "AnalystProvider"]
    },
    company
  });
}

// Only public price series and listing metadata enter this bounded cache. Reuse
// in-flight requests across the same sector and discard failures immediately.
function cachedHistory(cache, key, load) {
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise;
  if (cache.size >= 192) cache.delete(cache.keys().next().value);
  const promise = load().catch(error => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { expires: Date.now() + 10 * 60_000, promise });
  return promise;
}

function normalizeDailyPrices(rows, symbol, from, to) {
  if (!Array.isArray(rows)) throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
  const seen = new Set();
  const bars = [];
  for (const row of rows) {
    const { date, open, high, low, close, volume } = row || {};
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date || String(row.symbol).toUpperCase() !== symbol) {
      throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
    }
    if (date < from || date > to || [0, 6].includes(new Date(date).getUTCDay())) continue;
    if (seen.has(date) || ![open, high, low, close, volume].every(Number.isFinite) || low <= 0 ||
        high < Math.max(open, close) || low > Math.min(open, close) || volume <= 0) {
      throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
    }
    seen.add(date);
    // FMP full EOD close is split-adjusted; adjClose additionally includes dividends.
    bars.push({ date, open, high, low, close, volume });
  }
  if (!bars.length) throw new HttpError(404, "NO_MARKET_HISTORY");
  return bars.sort((a, b) => a.date.localeCompare(b.date)).slice(-300);
}

async function handleTimingMarket(request, response, env, fetchImpl, cache, now) {
  assertConfigured(env.FMP_API_KEY, "FMP_NOT_CONFIGURED");
  const body = await readJson(request, DEFAULT_BODY_LIMIT);
  if (typeof body?.ticker !== "string") throw new HttpError(400, "INVALID_TICKER");
  const ticker = validateTicker(body.ticker);
  const override = body.sectorSymbol ? validateTicker(body.sectorSymbol) : null;
  if (override && (!SECTOR_SYMBOLS.includes(override) || override === ticker)) throw new HttpError(400, "INVALID_SECTOR_PROXY");
  const to = lastCompletedSession(now);
  const from = new Date(Date.parse(to) - 510 * 86400000).toISOString().slice(0, 10);
  const profile = await cachedHistory(cache, "listing:" + ticker, async () => {
    const items = await fetchFmp(`/stable/profile?symbol=${encodeURIComponent(ticker)}`, env.FMP_API_KEY, fetchImpl);
    const listing = Array.isArray(items) && items.find(item => item?.symbol === ticker);
    if (!listing) throw new HttpError(404, "COMPANY_NOT_FOUND");
    const exchange = listing.exchangeShortName || listing.exchange || "";
    if (listing.currency !== "USD" || !/^(NASDAQ|NYSE|AMEX|CBOE|BATS|ARCA)/i.test(exchange)) {
      throw new HttpError(422, "UNSUPPORTED_MARKET");
    }
    return { sector: listing.sector };
  });
  const proxy = override || sectorETF(profile.sector) || sectorETF(body.sector);
  const sectorSymbol = proxy === ticker ? null : proxy;
  const series = symbol => cachedHistory(cache, to + ":" + symbol, async () => {
    const data = await fetchFmp(`/stable/historical-price-eod/full?symbol=${encodeURIComponent(symbol)}&from=${from}&to=${to}`, env.FMP_API_KEY, fetchImpl);
    return { bars: normalizeDailyPrices(data, symbol, from, to), fetchedAt: now.toISOString() };
  });
  // Only the ticker goes upstream. Ask for separately reported revenue, not
  // any value or link supplied by an analyst. Keep failed lookups retryable.
  const statements = () => cachedHistory(cache, "quarterly:" + ticker, async () => {
    const data = await fetchFmp(`/stable/income-statement?symbol=${encodeURIComponent(ticker)}&period=quarter&limit=8`, env.FMP_API_KEY, fetchImpl);
    if (!Array.isArray(data) || !data.length) throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
    return data.map(row => {
      if (row?.symbol !== ticker || !/^Q[1-4]$/.test(row.period) || !/^\d{4}$/.test(row.fiscalYear) ||
          !/^[A-Z]{3}$/.test(row.reportedCurrency) || !Number.isFinite(row.revenue) ||
          ![row.date, row.filingDate].every(date => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
            Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date))) {
        throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
      }
      const { symbol, period, fiscalYear, date, reportedCurrency, filingDate, revenue } = row;
      return { symbol, period, fiscalYear, date, reportedCurrency, filingDate, revenue };
    });
  });
  const [stock, benchmark, sector, quarterly] = await Promise.all([
    series(ticker), series("SPY").catch(() => null), sectorSymbol ? series(sectorSymbol).catch(() => null) : null,
    body.includeStatements === true ? statements().catch(() => null) : undefined
  ]);
  // Never substitute the broad market for missing sector data or manufacture
  // an aligned price. The decision engine requires actual matching sessions.
  sendJson(response, 200, {
    ticker, currency: "USD", source: "FMP", priceBasis: "SPLIT_ADJUSTED", asOf: stock.bars.at(-1).date,
    fetchedAt: stock.fetchedAt, bars: stock.bars, benchmarkSymbol: "SPY", benchmarkBars: benchmark?.bars || [],
    sectorSymbol, sectorBars: sector?.bars || [], statements: quarterly
  });
}

function normalizeResearchProfile(profile = {}, timestamp) {
  const management = [];
  if (profile.ceo) management.push(`CEO: ${profile.ceo}`);
  if (profile.fullTimeEmployees) management.push(`Employees: ${profile.fullTimeEmployees}`);
  return {
    source: "Financial Modeling Prep",
    updatedAt: timestamp,
    businessSummary: profile.description || profile.companyDescription || null,
    businessModel: null,
    revenueSegments: [],
    geographicExposure: compactList([profile.country]),
    customers: [],
    competitiveAdvantages: [],
    keyProducts: [],
    management,
    competitors: [],
    marketShare: [],
    competitiveStrengths: [],
    competitiveWeaknesses: [],
    peerComparison: [],
    website: profile.website || null
  };
}

function normalizeFinancials(income = [], balance = [], cashflow = []) {
  const byYear = new Map();
  for (const row of Array.isArray(income) ? income : []) {
    const year = Number(String(row.calendarYear || row.year || row.date || "").slice(0, 4));
    if (!year) continue;
    byYear.set(year, {
      year,
      revenue: number(row.revenue),
      grossProfit: number(row.grossProfit),
      operatingIncome: number(row.operatingIncome),
      netIncome: number(row.netIncome),
      eps: number(row.eps),
      ebitda: number(row.ebitda),
      shares: number(row.weightedAverageShsOutDil)
    });
  }
  for (const row of Array.isArray(balance) ? balance : []) {
    const year = Number(String(row.calendarYear || row.year || row.date || "").slice(0, 4));
    if (!year || !byYear.has(year)) continue;
    Object.assign(byYear.get(year), {
      cash: number(row.cashAndCashEquivalents),
      debt: firstNumber(row.totalDebt, sumNumbers(row.shortTermDebt, row.longTermDebt)),
      equity: number(row.totalStockholdersEquity)
    });
  }
  for (const row of Array.isArray(cashflow) ? cashflow : []) {
    const year = Number(String(row.calendarYear || row.year || row.date || "").slice(0, 4));
    if (!year || !byYear.has(year)) continue;
    Object.assign(byYear.get(year), {
      freeCashFlow: number(row.freeCashFlow),
      operatingCashFlow: number(row.netCashProvidedByOperatingActivities),
      capex: number(row.capitalExpenditure),
      dividends: absNumber(row.dividendsPaid),
      buybacks: absNumber(row.commonStockRepurchased)
    });
  }
  return [...byYear.values()].sort((a, b) => b.year - a.year);
}

function normalizeIncomeStatements(rows = [], period = "annual") {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    date: row.date || null,
    year: statementYear(row),
    fiscalPeriod: row.period || row.fiscalPeriod || period,
    period,
    revenue: number(row.revenue),
    grossProfit: number(row.grossProfit),
    operatingIncome: number(row.operatingIncome),
    netIncome: number(row.netIncome),
    eps: number(row.eps),
    ebitda: number(row.ebitda),
    shares: number(row.weightedAverageShsOutDil)
  })).filter((row) => row.year || row.date);
}

function normalizeBalanceSheets(rows = [], period = "annual") {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    date: row.date || null,
    year: statementYear(row),
    fiscalPeriod: row.period || row.fiscalPeriod || period,
    period,
    cash: number(row.cashAndCashEquivalents),
    debt: firstNumber(row.totalDebt, sumNumbers(row.shortTermDebt, row.longTermDebt)),
    equity: number(row.totalStockholdersEquity)
  })).filter((row) => row.year || row.date);
}

function normalizeCashFlowStatements(rows = [], period = "annual") {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    date: row.date || null,
    year: statementYear(row),
    fiscalPeriod: row.period || row.fiscalPeriod || period,
    period,
    freeCashFlow: number(row.freeCashFlow),
    operatingCashFlow: number(row.netCashProvidedByOperatingActivities),
    capex: number(row.capitalExpenditure),
    dividends: absNumber(row.dividendsPaid),
    buybacks: absNumber(row.commonStockRepurchased)
  })).filter((row) => row.year || row.date);
}

async function fetchFmp(pathname, apiKey, fetchImpl) {
  const separator = pathname.includes("?") ? "&" : "?";
  const url = `https://financialmodelingprep.com${pathname}${separator}apikey=${encodeURIComponent(apiKey)}`;
  return fetchProviderJson(url, {
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(FMP_TIMEOUT_MS)
  }, fetchImpl, "fmp");
}

async function fetchProviderJson(url, options, fetchImpl, provider) {
  try {
    const response = await fetchImpl(url, options);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new HttpError(502, "MALFORMED_PROVIDER_RESPONSE");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new HttpError(502, provider === "openai" ? "OPENAI_INVALID_KEY" : "FMP_INVALID_KEY");
      if (response.status === 404) throw new HttpError(404, "COMPANY_NOT_FOUND");
      if (response.status === 429) throw new HttpError(429, provider === "openai" ? "OPENAI_RATE_LIMIT" : "FMP_RATE_LIMIT");
      throw new HttpError(502, "PROVIDER_UNAVAILABLE");
    }
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === "AbortError" || error.name === "TimeoutError") throw new HttpError(504, "PROVIDER_TIMEOUT");
    throw new HttpError(503, "INTERNET_CONNECTION_FAILURE");
  }
}

function validateSearchQuery(query) {
  const clean = String(query || "").trim();
  if (!clean) throw new HttpError(400, "INVALID_QUERY");
  if (clean.length > 80) throw new HttpError(400, "INPUT_TOO_LONG");
  if (!/^[\p{L}\p{N} .&,'/-]+$/u.test(clean)) throw new HttpError(400, "INVALID_QUERY");
  return clean;
}

function validateTicker(symbol) {
  const clean = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(clean)) throw new HttpError(400, "INVALID_TICKER");
  return clean;
}

function validatePastedText(text) {
  const clean = String(text || "").trim();
  if (!clean) throw new HttpError(400, "INVALID_PASTE");
  if (clean.length > 180_000) throw new HttpError(400, "INPUT_TOO_LONG");
  return clean;
}

function assertConfigured(value, code) {
  if (!value) throw new HttpError(503, code);
}

async function checkRateLimit(request, response, rateStore, env, bucket, maxRequests) {
  const windowMs = Number(env.RATE_LIMIT_WINDOW_MS || 60_000);
  const now = Date.now();
  const key = `${clientIp(request)}:${bucket}`;
  const entry = rateStore.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  rateStore.set(key, entry);
  if (entry.count > maxRequests) {
    response.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
    throw new HttpError(429, "RATE_LIMITED");
  }
}

function rateLimitFor(pathname, env) {
  if (pathname === "/api/parse-investment-analyst" || pathname === "/api/parse-external-analysis" || pathname === "/api/parse-external-analysis-supplement") return Number(env.PARSER_RATE_LIMIT_MAX || 8);
  return Number(env.RATE_LIMIT_MAX || 45);
}

function readJson(request, maxBytes) {
  return new Promise((resolve, reject) => {
    let data = "";
    let rejected = false;
    request.on("data", (chunk) => {
      data += chunk;
      if (data.length > maxBytes && !rejected) {
        rejected = true;
        reject(new HttpError(413, "REQUEST_TOO_LARGE"));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (rejected) return;
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        reject(new HttpError(400, "MALFORMED_JSON"));
      }
    });
    request.on("error", () => {
      if (!rejected) reject(new HttpError(400, "MALFORMED_JSON"));
    });
  });
}

function isAuthenticated(request, env) {
  if (!env.APP_ACCESS_PASSWORD) return false;
  const token = parseCookies(request.headers.cookie || "")[SESSION_COOKIE];
  return verifySessionToken(token, env);
}

function setSessionCookie(response, request, env) {
  const issuedAt = Date.now();
  const token = `${issuedAt}.${signSession(issuedAt, env)}`;
  const secure = shouldUseSecureCookie(request, env) ? "; Secure" : "";
  response.setHeader("Set-Cookie", `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
}

function clearSessionCookie(response, request, env) {
  const secure = shouldUseSecureCookie(request, env) ? "; Secure" : "";
  response.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function verifySessionToken(token, env) {
  if (!token) return false;
  const [issuedAtRaw, signature] = String(token).split(".");
  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > SESSION_TTL_MS) return false;
  return constantTimeEqual(signature || "", signSession(issuedAt, env));
}

function signSession(issuedAt, env) {
  const secret = env.APP_SESSION_SECRET || env.APP_ACCESS_PASSWORD || "development-session-secret";
  return crypto.createHmac("sha256", secret).update(`FranklinResearch:${issuedAt}`).digest("base64url");
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function parseCookies(cookieHeader) {
  return Object.fromEntries(String(cookieHeader || "").split(";").map((part) => {
    const [name, ...rest] = part.trim().split("=");
    return [name, decodeURIComponent(rest.join("=") || "")];
  }).filter(([name]) => name));
}

function shouldUseSecureCookie(request, env) {
  const host = request.headers.host || "";
  const proto = request.headers["x-forwarded-proto"];
  return env.NODE_ENV === "production" || proto === "https" || (!host.startsWith("localhost") && !host.startsWith("127.0.0.1"));
}

function isAllowedOrigin(request, env) {
  const origin = request.headers.origin;
  if (!origin) return true;
  const allowed = new Set((env.APP_ORIGIN || "").split(",").map((item) => item.trim()).filter(Boolean));
  const proto = request.headers["x-forwarded-proto"] || "http";
  if (request.headers.host) allowed.add(`${proto}://${request.headers.host}`);
  return allowed.has(origin);
}

function applyCorsHeaders(response, request, env) {
  const origin = request.headers.origin;
  if (!origin || !isAllowedOrigin(request, env)) return;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Vary", "Origin");
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function applySecurityHeaders(response, env = {}) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Content-Security-Policy", contentSecurityPolicy(env));
}

function contentSecurityPolicy(env, scriptHashes = []) {
  const cloudOrigin = safeOrigin(env.FRANKLIN_SUPABASE_URL);
  return [
    "default-src 'self'",
    ["script-src 'self'", ...scriptHashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src 'self'${cloudOrigin ? ` ${cloudOrigin}` : ""}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'"
  ].join("; ");
}

function safeOrigin(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

function sendApiError(response, request, status, code) {
  const message = userMessage(code, request);
  sendJson(response, status, { error: { code, message } });
}

function sendJson(response, status, body) {
  sendText(response, status, JSON.stringify(body), "application/json; charset=utf-8");
}

function sendText(response, status, body, contentType) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  response.end(body);
}

function userMessage(code, request) {
  const language = preferredLanguage(request);
  const messages = {
    BILLING_UNAVAILABLE: ["Membership verification unavailable.", "تعذر التحقق من الاشتراك."],
    SUBSCRIPTION_REQUIRED: ["An active subscription is required.", "يلزم اشتراك نشط."],
    ACCESS_PASSWORD_MISSING: ["Private access password is not configured on the server.", "لم يتم ضبط كلمة دخول التطبيق على الخادم."],
    AUTH_REQUIRED: ["Please sign in to open Franklin Research.", "سجل الدخول أولًا لفتح Franklin Research."],
    COMPANY_NOT_FOUND: ["Company was not found by the market data provider.", "لم يتم العثور على الشركة لدى مزود بيانات السوق."],
    FMP_INVALID_KEY: ["Market data provider rejected the server API key.", "رفض مزود بيانات السوق مفتاح الخادم."],
    FMP_NOT_CONFIGURED: ["Market data is not configured on the server.", "بيانات السوق غير مفعلة على الخادم."],
    NO_MARKET_HISTORY: ["No completed daily prices are available.", "لا تتوفر أسعار إغلاق يومية مكتملة."],
    UNSUPPORTED_MARKET: ["Timing requires a US listing priced in USD.", "يتطلب تحليل التوقيت سهما مدرجا في السوق الأمريكية بالدولار."],
    INVALID_SECTOR_PROXY: ["Select a supported sector ETF.", "اختر صندوق قطاع متاحا للمقارنة."],
    FMP_RATE_LIMIT: ["Market data provider rate limit reached. Try again later.", "تم الوصول إلى حد طلبات مزود بيانات السوق. حاول لاحقًا."],
    INPUT_TOO_LONG: ["Input is too long for production processing.", "المدخلات طويلة جدًا للمعالجة."],
    INTERNET_CONNECTION_FAILURE: ["Provider connection failed. Try again later.", "فشل الاتصال بمزود البيانات. حاول لاحقًا."],
    INVALID_PASSWORD: ["Invalid access password.", "كلمة الدخول غير صحيحة."],
    INVALID_PASTE: ["Paste a company data block first.", "ألصق بيانات الشركة أولًا."],
    INVALID_QUERY: ["Enter a valid company name or ticker.", "أدخل اسم شركة أو رمز سهم صحيح."],
    INVALID_TICKER: ["Enter a valid ticker symbol.", "أدخل رمز سهم صحيح."],
    MALFORMED_JSON: ["Request body is not valid JSON.", "صيغة الطلب غير صحيحة."],
    MALFORMED_PROVIDER_RESPONSE: ["Provider returned data in an unexpected format.", "أعاد مزود البيانات صيغة غير متوقعة."],
    NOT_FOUND: ["Endpoint not found.", "المسار غير موجود."],
    OPENAI_INVALID_KEY: ["OpenAI rejected the server API key.", "رفض OpenAI مفتاح الخادم."],
    OPENAI_NOT_CONFIGURED: ["OpenAI parsing is not configured on the server.", "تحليل OpenAI غير مفعل على الخادم."],
    OPENAI_RATE_LIMIT: ["OpenAI rate limit reached. Try again later.", "تم الوصول إلى حد طلبات OpenAI. حاول لاحقًا."],
    ORIGIN_NOT_ALLOWED: ["This origin is not allowed to call the private API.", "هذا المصدر غير مسموح له باستخدام API الخاص."],
    PROVIDER_TIMEOUT: ["Provider request timed out. Try again.", "انتهت مهلة مزود البيانات. حاول مرة أخرى."],
    PROVIDER_UNAVAILABLE: ["Provider is temporarily unavailable.", "مزود البيانات غير متاح مؤقتًا."],
    RATE_LIMITED: ["Too many requests. Please slow down.", "طلبات كثيرة جدًا. حاول بعد قليل."],
    REQUEST_TOO_LARGE: ["Request is too large.", "حجم الطلب كبير جدًا."],
    SERVER_ERROR: ["A safe server error occurred.", "حدث خطأ آمن في الخادم."]
  };
  const pair = messages[code] || messages.SERVER_ERROR;
  return language === "ar" ? pair[1] : pair[0];
}

function preferredLanguage(request) {
  return String(request.headers["accept-language"] || "").toLowerCase().startsWith("ar") ? "ar" : "en";
}

function acceptsHtml(request, pathname) {
  // Do not send the login or app document as a successful JavaScript response.
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const extension = path.extname(pathname);
  return !extension || extension === ".html" || String(request.headers.accept || "").includes("text/html");
}

function normalizePathname(pathname) {
  try {
    const decoded = decodeURIComponent(pathname || "/");
    return decoded.startsWith("/") ? decoded : `/${decoded}`;
  } catch {
    return "/";
  }
}

function clientIp(request) {
  return String(request.headers["x-forwarded-for"] || request.socket.remoteAddress || "local").split(",")[0].trim();
}

function statementYear(row = {}) {
  return Number(String(row.calendarYear || row.year || row.date || "").slice(0, 4)) || null;
}

function number(value) {
  if (value === null || value === undefined || value === "") return null;
  const cleaned = String(value).replace(/[%,$\s,]/g, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstNumber(...values) {
  for (const value of values) {
    const parsed = number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function sumNumbers(...values) {
  const clean = values.map(number).filter(Number.isFinite);
  if (!clean.length) return null;
  return clean.reduce((sum, value) => sum + value, 0);
}

function percentNumber(value) {
  const parsed = number(value);
  return Number.isFinite(parsed) ? parsed / 100 : null;
}

function absNumber(value) {
  const parsed = number(value);
  return Number.isFinite(parsed) ? Math.abs(parsed) : null;
}

function compactList(values = []) {
  return values.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim());
}

function truncate(value, limit) {
  return value.length > limit ? value.slice(0, limit) : value;
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}
