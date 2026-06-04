export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return jsonResponse({ ok: true, message: "API is working", generatedAt: new Date().toISOString() }, 200);
    }

    if (url.pathname === "/api/analyze") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Only GET requests are supported." }, 405);
      }
      return handleAnalyze(request);
    }

    return env.ASSETS.fetch(request);
  },
};

const INFO_NA = "Info not available";

const STOCK_BASE = "https://stockanalysis.com/stocks/{ticker}/";
const STOCK_URLS = {
  income: STOCK_BASE + "financials/",
  cashflow: STOCK_BASE + "financials/cash-flow-statement/",
  ratios: STOCK_BASE + "financials/ratios/",
};

const STOCK_HEADERS = {
  "User-Agent": "Mozilla/5.0 Stock Quality Analyzer / personal research",
  "Accept-Language": "en-US,en;q=0.9",
};

const SEC_USER_AGENT = "Jun Hong (personal research; contact: phuajunhong@outlook.com)";
const SEC_HEADERS = {
  "User-Agent": SEC_USER_AGENT,
  "Accept": "application/json,text/plain,*/*",
  "Accept-Encoding": "gzip, deflate",
};

const SEC_TICKER_CIK_URL = "https://www.sec.gov/files/company_tickers.json";
const SEC_COMPANYFACTS_URL = "https://data.sec.gov/api/xbrl/companyfacts/CIK{cik10}.json";
const SEC_SOURCE_LINK = "https://www.sec.gov/search-filings/edgar-application-programming-interfaces";

const ROW_LABELS = {
  revenue: ["Revenue"],
  eps: ["EPS (Diluted)", "EPS Diluted", "Diluted EPS"],
  dividend_per_share: ["Dividend Per Share", "Dividends Per Share"],
  operating_margin: ["Operating Margin"],
  profit_margin: ["Profit Margin", "Net Margin"],
  ebit: ["EBIT", "Operating Income (EBIT)", "Operating Income"],
  interest_expense: ["Interest Expense", "Interest Expense (Income)", "Interest Expense / Income"],
  operating_cash_flow: ["Operating Cash Flow", "Net Cash from Operating Activities"],
  free_cash_flow: ["Free Cash Flow"],
  roe: ["Return on Equity (ROE)", "ROE"],
  debt_to_equity: ["Debt / Equity Ratio", "Debt to Equity Ratio", "D/E Ratio"],
};

const SEC_RETAINED_EARNINGS_TAGS = [
  ["us-gaap", "RetainedEarningsAccumulatedDeficit"],
  ["us-gaap", "RetainedEarningsAccumulatedDeficitIncludingPortionAttributableToNoncontrollingInterest"],
  ["us-gaap", "RetainedEarnings"],
];

const SEC_BUYBACK_TAGS = [
  ["us-gaap", "PaymentsForRepurchaseOfCommonStock"],
  ["us-gaap", "PaymentsForRepurchaseOfEquity"],
  ["us-gaap", "PaymentsForRepurchaseOfCommonShares"],
];

async function handleAnalyze(request) {
  const url = new URL(request.url);
  const tickerRaw = (url.searchParams.get("ticker") || "").trim().toUpperCase();

  if (!/^[A-Z0-9.\-]{1,12}$/.test(tickerRaw)) {
    return jsonResponse({ error: "Please enter a valid US stock ticker, e.g. AAPL or MSFT." }, 400);
  }

  try {
    const result = await analyzeTicker(tickerRaw);
    return jsonResponse(result, 200);
  } catch (error) {
    return jsonResponse({ error: error.message || "Unable to analyze this ticker." }, 500);
  }
}

async function analyzeTicker(ticker) {
  const t = ticker.toLowerCase();
  const links = {
    income: STOCK_URLS.income.replace("{ticker}", t),
    cashflow: STOCK_URLS.cashflow.replace("{ticker}", t),
    ratios: STOCK_URLS.ratios.replace("{ticker}", t),
    stockPage: STOCK_BASE.replace("{ticker}", t),
  };

  const [incomeHtml, cashHtml, ratiosHtml] = await Promise.all([
    fetchText(links.income, STOCK_HEADERS),
    fetchText(links.cashflow, STOCK_HEADERS),
    fetchText(links.ratios, STOCK_HEADERS),
  ]);

  if (!incomeHtml && !cashHtml && !ratiosHtml) {
    throw new Error(`Could not fetch financial data for ${ticker}. Check that the ticker exists on StockAnalysis.com.`);
  }

  const incomeTable = parseBestTable(incomeHtml || "");
  const cashTable = parseBestTable(cashHtml || "");
  const ratiosTable = parseBestTable(ratiosHtml || "");

  const metrics = [];
  const debug = {
    tableRows: {
      income: incomeTable.rows.length,
      cashflow: cashTable.rows.length,
      ratios: ratiosTable.rows.length,
    },
    sec: [],
  };

  function addMetric(metric, value, category, score, maxScore, notes, source, debugNote = "") {
    metrics.push({
      metric,
      value,
      category,
      score: score === "" || score === null || score === undefined ? null : score,
      maxScore,
      notes,
      source,
      debug: debugNote,
    });
  }

  const trendSpecs = [
    ["Revenue", incomeTable, ROW_LABELS.revenue, links.income, false],
    ["EPS (Diluted)", incomeTable, ROW_LABELS.eps, links.income, true],
    ["Operating Cash Flow", cashTable, ROW_LABELS.operating_cash_flow, links.cashflow, false],
    ["Free Cash Flow", cashTable, ROW_LABELS.free_cash_flow, links.cashflow, false],
  ];

  for (const [metricName, table, candidates, source, isEps] of trendSpecs) {
    const series = extractSeries(table, candidates);
    if (!series.values.length) {
      addMetric(metricName, INFO_NA, INFO_NA, null, 2, INFO_NA, source);
      continue;
    }

    const valuesUsed = series.values.slice(-8);
    const labelsUsed = series.labels.slice(-8);
    const [category, score] = trendCategoryAndScore(valuesUsed, {
      growthThreshold: isEps ? 0.15 : 0.10,
      negativeThreshold: isEps ? -0.10 : -0.05,
      maxDipsForGrowth: 3,
      minUpPeriodRatio: 0.60,
      dipRatio: 0.25,
    });

    addMetric(
      metricName,
      fmtNumber(valuesUsed[valuesUsed.length - 1]),
      category,
      score,
      2,
      `Trend over ${labelsUsed.length ? labelsUsed.join(", ") : "recent periods"}.`,
      source
    );
  }

  const divNum = toNumber(extractPreferredValue(incomeTable, ROW_LABELS.dividend_per_share));
  if (divNum === null) {
    addMetric("Dividends", INFO_NA, INFO_NA, null, 1, INFO_NA, links.income);
  } else {
    const [category, score] = scoreDividends(divNum);
    addMetric("Dividends", category, category, score, 1, "Dividend per share is above zero.", links.income);
  }

  const opm = toNumber(extractPreferredValue(incomeTable, ROW_LABELS.operating_margin));
  if (opm === null) {
    addMetric("Operating Margin", INFO_NA, INFO_NA, null, 2, INFO_NA, links.income);
  } else {
    const [category, score] = scoreMargin(opm);
    addMetric("Operating Margin", `${opm.toFixed(2)}%`, category, score, 2, "TTM margin threshold scoring.", links.income);
  }

  const pm = toNumber(extractPreferredValue(incomeTable, ROW_LABELS.profit_margin));
  if (pm === null) {
    addMetric("Profit Margin", INFO_NA, INFO_NA, null, 2, INFO_NA, links.income);
  } else {
    const [category, score] = scoreMargin(pm);
    addMetric("Profit Margin", `${pm.toFixed(2)}%`, category, score, 2, "TTM margin threshold scoring.", links.income);
  }

  const roe = toNumber(extractPreferredValue(ratiosTable, ROW_LABELS.roe));
  if (roe === null) {
    addMetric("Return on Equity", INFO_NA, INFO_NA, null, 2, INFO_NA, links.ratios);
  } else {
    const [category, score] = scoreRoe(roe);
    addMetric("Return on Equity", `${roe.toFixed(2)}%`, category, score, 2, "Current ROE threshold scoring.", links.ratios);
  }

  const de = toNumber(extractPreferredValue(ratiosTable, ROW_LABELS.debt_to_equity));
  if (de === null) {
    addMetric("Debt to Equity Ratio", INFO_NA, INFO_NA, null, 1, INFO_NA, links.ratios);
  } else {
    const [category, score] = scoreDebtToEquity(de);
    addMetric("Debt to Equity Ratio", trimNumber(de, 3), category, score, 1, "Current debt-to-equity threshold scoring.", links.ratios);
  }

  const ebitSeries = extractSeries(incomeTable, ROW_LABELS.ebit).values;
  const interestSeries = extractSeries(incomeTable, ROW_LABELS.interest_expense).values;
  if (!ebitSeries.length || !interestSeries.length) {
    addMetric("Interest Coverage Ratio", INFO_NA, INFO_NA, null, 2, "EBIT or interest expense not available.", links.income);
  } else {
    const ebit = ebitSeries[ebitSeries.length - 1];
    const interest = interestSeries[interestSeries.length - 1];
    if (!interest) {
      addMetric("Interest Coverage Ratio", INFO_NA, INFO_NA, null, 2, "Interest expense is missing or zero.", links.income);
    } else {
      const coverage = ebit / Math.abs(interest);
      const [category, score] = scoreInterestCoverage(coverage);
      addMetric("Interest Coverage Ratio", coverage.toFixed(2), category, score, 2, "EBIT divided by absolute interest expense.", links.income);
    }
  }

  const [secFacts, secDebug] = await getCompanyFacts(ticker);
  debug.sec.push(secDebug);

  if (!secFacts) {
    addMetric("Retained Earnings", INFO_NA, INFO_NA, null, 2, INFO_NA, SEC_SOURCE_LINK, secDebug);
    addMetric("Shares Repurchase", INFO_NA, INFO_NA, null, 1, INFO_NA, SEC_SOURCE_LINK, secDebug);
  } else {
    addRetainedEarningsMetric(secFacts, addMetric, debug);
    addBuybackMetric(secFacts, addMetric, debug);
  }

  const totalScore = metrics.reduce((sum, m) => sum + (Number.isFinite(Number(m.score)) ? Number(m.score) : 0), 0);
  const maxScore = metrics.reduce((sum, m) => sum + (Number.isFinite(Number(m.maxScore)) ? Number(m.maxScore) : 0), 0);

  return {
    ticker,
    totalScore,
    maxScore,
    generatedAt: new Date().toISOString(),
    stockPageUrl: links.stockPage,
    metrics,
    debug,
  };
}

function addRetainedEarningsMetric(secFacts, addMetric, debug) {
  for (const [taxonomy, tag] of SEC_RETAINED_EARNINGS_TAGS) {
    const series = extractFactSeriesUsd(secFacts, taxonomy, tag);
    const points = series
      .map((fact) => ({
        end: parseDate(fact.end),
        endText: fact.end,
        value: Number(fact.val),
        form: fact.form,
        filed: fact.filed,
      }))
      .filter((p) => p.end && Number.isFinite(p.value))
      .sort((a, b) => a.end - b.end);

    if (!points.length) continue;

    const used = points.slice(-8);
    const values = used.map((p) => p.value);
    const labels = used.map((p) => p.endText);
    const [category, score] = values.length === 1
      ? (values[0] > 0 ? ["Positive & Consistent", 1] : ["Decreasing or Negative", 0])
      : trendCategoryAndScore(values, {
          growthThreshold: 0.10,
          negativeThreshold: -0.05,
          maxDipsForGrowth: 3,
          minUpPeriodRatio: 0.60,
          dipRatio: 0.25,
        });

    const debugNote = `SEC tag=${taxonomy}:${tag}; points=${values.length}; last filed=${used[used.length - 1].filed || "unknown"}`;
    debug.sec.push(debugNote);
    addMetric(
      "Retained Earnings",
      fmtNumber(values[values.length - 1]),
      category,
      score,
      2,
      `SEC retained earnings trend over ${labels.join(", ")}.`,
      SEC_SOURCE_LINK,
      debugNote
    );
    return;
  }

  const tried = SEC_RETAINED_EARNINGS_TAGS.map(([tx, tg]) => `${tx}:${tg}`).join(", ");
  const debugNote = `No retained earnings USD facts found. Tags tried: ${tried}`;
  debug.sec.push(debugNote);
  addMetric("Retained Earnings", INFO_NA, INFO_NA, null, 2, INFO_NA, SEC_SOURCE_LINK, debugNote);
}

function addBuybackMetric(secFacts, addMetric, debug) {
  for (const [taxonomy, tag] of SEC_BUYBACK_TAGS) {
    const series = extractFactSeriesUsd(secFacts, taxonomy, tag);
    const [ttm, labels, method] = secTtmQuarters(series);
    if (ttm === null) continue;

    const [category, score] = scoreSharesRepurchase(ttm);
    const debugNote = `SEC tag=${taxonomy}:${tag}; method=${method}; raw_ttm=${ttm}`;
    debug.sec.push(debugNote);
    addMetric(
      "Shares Repurchase",
      `${category} (${fmtNumber(Math.abs(ttm))})`,
      category,
      score,
      1,
      `TTM buybacks are calculated from last 4 SEC quarters: ${labels.join(", ")}.`,
      SEC_SOURCE_LINK,
      debugNote
    );
    return;
  }

  const tried = SEC_BUYBACK_TAGS.map(([tx, tg]) => `${tx}:${tg}`).join(", ");
  const debugNote = `No TTM buyback value derivable. Tags tried: ${tried}`;
  debug.sec.push(debugNote);
  addMetric("Shares Repurchase", INFO_NA, INFO_NA, null, 1, INFO_NA, SEC_SOURCE_LINK, debugNote);
}

async function fetchText(url, headers) {
  try {
    const response = await fetch(url, { headers });
    if (!response.ok) return null;
    return await response.text();
  } catch (_) {
    return null;
  }
}

async function fetchJson(url, headers, ttlSeconds = 3600) {
  const cacheKey = new Request(url, { method: "GET" });

  try {
    const cached = await caches.default.match(cacheKey);
    if (cached) return await cached.json();
  } catch (_) {
    // Cache API may not be available in every local preview mode. Continue without caching.
  }

  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`Fetch failed for ${url}: ${response.status}`);
  const data = await response.json();

  try {
    const cachedResponse = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttlSeconds}`,
      },
    });
    await caches.default.put(cacheKey, cachedResponse);
  } catch (_) {
    // Safe to ignore caching errors.
  }

  return data;
}

async function getCompanyFacts(ticker) {
  try {
    const mapRaw = await fetchJson(SEC_TICKER_CIK_URL, SEC_HEADERS, 60 * 60 * 24 * 30);
    const mapping = {};
    for (const item of Object.values(mapRaw)) {
      const t = String(item.ticker || "").toUpperCase().trim();
      const cik = String(item.cik_str || "").trim();
      if (t && /^\d+$/.test(cik)) mapping[t] = cik.padStart(10, "0");
    }

    const cik10 = mapping[ticker.toUpperCase()];
    if (!cik10) return [null, `CIK not found for ${ticker}`];

    const url = SEC_COMPANYFACTS_URL.replace("{cik10}", cik10);
    const facts = await fetchJson(url, SEC_HEADERS, 60 * 60 * 6);
    return [facts, `companyfacts_ok CIK=${cik10}`];
  } catch (error) {
    return [null, `SEC fetch failed: ${error.message}`];
  }
}

function parseBestTable(html) {
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];
  let best = { rows: [] };
  let bestScore = -1;

  for (const tableHtml of tables) {
    const rows = parseRows(tableHtml);
    if (!rows.length) continue;
    const maxCells = Math.max(...rows.map((r) => r.cells.length));
    const labelsFound = Object.values(ROW_LABELS).flat().filter((label) => findRow({ rows }, [label])).length;
    const score = maxCells + labelsFound * 5 + rows.length / 10;
    if (score > bestScore) {
      best = { rows };
      bestScore = score;
    }
  }

  // Some pages may be rendered as text-like HTML by a proxy. This fallback is intentionally basic.
  if (!best.rows.length) {
    best = { rows: parseTextFallback(html) };
  }

  return best;
}

function parseRows(tableHtml) {
  const rows = [];
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;

  while ((trMatch = trRegex.exec(tableHtml)) !== null) {
    const trHtml = trMatch[1];
    const cells = [];
    const cellRegex = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;
    let cellMatch;

    while ((cellMatch = cellRegex.exec(trHtml)) !== null) {
      const text = cleanHtml(cellMatch[2]);
      if (text !== "") cells.push(text);
    }

    if (cells.length) rows.push({ label: cells[0], cells });
  }

  return rows;
}

function parseTextFallback(html) {
  const text = cleanHtml(html);
  const knownLabels = Object.values(ROW_LABELS).flat();
  const rows = [];

  for (const label of knownLabels) {
    const index = text.toLowerCase().indexOf(label.toLowerCase());
    if (index === -1) continue;
    const slice = text.slice(index, index + 250);
    const nums = slice.match(/-?\(?\d[\d,]*(?:\.\d+)?%?\)?/g) || [];
    rows.push({ label, cells: [label, ...nums.slice(0, 8)] });
  }

  return rows;
}

function cleanHtml(html) {
  return decodeEntities(String(html))
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function normalizeLabel(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function findRow(table, candidates) {
  const targetSet = candidates.map(normalizeLabel);
  for (const row of table.rows || []) {
    const label = normalizeLabel(row.label);
    if (targetSet.includes(label)) return row;
  }
  for (const row of table.rows || []) {
    const label = normalizeLabel(row.label);
    if (targetSet.some((target) => label.includes(target) || target.includes(label))) return row;
  }
  return null;
}

function extractSeries(table, candidates) {
  const row = findRow(table, candidates);
  if (!row) return { values: [], labels: [] };

  const valuesWithIndex = row.cells.slice(1)
    .map((cell, index) => ({ value: toNumber(cell), label: `Period ${index + 1}` }))
    .filter((x) => x.value !== null);

  // StockAnalysis usually shows latest first: TTM, FY 2025, FY 2024, etc.
  // The trend scorer expects oldest to latest, so reverse the row values.
  const chronological = valuesWithIndex.reverse();
  return {
    values: chronological.map((x) => x.value),
    labels: chronological.map((x) => x.label),
  };
}

function extractPreferredValue(table, candidates) {
  const row = findRow(table, candidates);
  if (!row) return null;
  for (const cell of row.cells.slice(1)) {
    if (toNumber(cell) !== null) return cell;
  }
  return null;
}

function toNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isNaN(value)) return value;

  let s = String(value).trim();
  if (["", "—", "-", "N/A", "NA", "nan", "None"].includes(s)) return null;

  s = s.replace(/,/g, "").replace(/\$/g, "").replace(/−/g, "-").trim();
  if (s.endsWith("%")) s = s.slice(0, -1).trim();
  if (s.startsWith("(") && s.endsWith(")")) s = `-${s.slice(1, -1)}`;

  const suffix = s.match(/^(-?\d+(?:\.\d+)?)([KMBT])$/i);
  if (suffix) {
    const num = Number(suffix[1]);
    const mult = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[suffix[2].toUpperCase()];
    return Number.isFinite(num) ? num * mult : null;
  }

  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const num = Number(s);
  return Number.isFinite(num) ? num : null;
}

function fmtNumber(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return INFO_NA;
  const x = Number(value);
  const absX = Math.abs(x);
  if (absX >= 1e12) return `${(x / 1e12).toFixed(2)}T`;
  if (absX >= 1e9) return `${(x / 1e9).toFixed(2)}B`;
  if (absX >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (absX >= 1e3) return Math.round(x).toLocaleString("en-US");
  return trimNumber(x, 4);
}

function trimNumber(value, digits) {
  return Number(value).toLocaleString("en-US", {
    maximumSignificantDigits: digits,
  });
}

function trendCategoryAndScore(values, options) {
  if (!values || !values.length) return [INFO_NA, 0];

  const latest = values[values.length - 1];
  const first = values[0];
  if (first === 0) {
    return latest <= 0 ? ["Decreasing or Negative", 0] : ["Positive & Consistent", 1];
  }

  const diffs = [];
  for (let i = 0; i < values.length - 1; i++) diffs.push(values[i + 1] - values[i]);

  const nSteps = diffs.length;
  const dips = diffs.filter((d) => d < 0).length;
  const ups = diffs.filter((d) => d > 0).length;
  const upPeriodRatio = nSteps > 0 ? ups / nSteps : 0;
  const netGrowth = latest / first - 1;

  if (latest <= 0 || netGrowth <= options.negativeThreshold) return ["Decreasing or Negative", 0];

  const endsStrong = latest === Math.max(...values);
  const allowedDipsProp = Math.floor(nSteps * options.dipRatio);
  const allowedDips = Math.min(options.maxDipsForGrowth, allowedDipsProp);

  if (
    netGrowth >= options.growthThreshold &&
    endsStrong &&
    dips <= allowedDips &&
    upPeriodRatio >= options.minUpPeriodRatio
  ) {
    return ["Increasing", 2];
  }

  return ["Positive & Consistent", 1];
}

function scoreMargin(pct) {
  if (pct < 10) return ["< 10%", 0];
  if (pct >= 20) return ["> 20%", 2];
  return ["> 10%", 1];
}

function scoreRoe(pct) {
  if (pct < 15) return ["< 15%", 0];
  if (pct >= 25) return ["> 25%", 2];
  return ["> 15%", 1];
}

function scoreInterestCoverage(value) {
  if (value < 4) return ["< 4", 0];
  if (value >= 10) return ["> 10", 2];
  return ["> 4", 1];
}

function scoreDebtToEquity(value) {
  if (value > 0.5) return ["> 0.5", 0];
  return ["< 0.5", 1];
}

function scoreDividends(value) {
  return value > 0 ? ["Yes", 1] : ["No", 0];
}

function scoreSharesRepurchase(value) {
  return value !== null && Math.abs(value) > 0 ? ["Yes", 1] : ["No", 0];
}

function extractFactSeriesUsd(companyfacts, taxonomy, tag) {
  try {
    return companyfacts.facts[taxonomy][tag].units.USD || [];
  } catch (_) {
    return [];
  }
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function daysBetween(start, end) {
  return (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24);
}

function secDiscreteQuarterFacts(series) {
  const out = [];
  for (const fact of series) {
    const value = Number(fact.val);
    const end = parseDate(fact.end);
    const start = parseDate(fact.start);
    if (!Number.isFinite(value) || !end || !start) continue;
    const days = daysBetween(start, end);
    if (days >= 70 && days <= 120) {
      const label = fact.frame || `FY${fact.fy || ""} ${String(fact.fp || "").toUpperCase()} ${fact.end}`.trim();
      out.push({ end, value, label });
    }
  }
  return out.sort((a, b) => a.end - b.end);
}

function secQuartersFromYtd(series) {
  const byFy = {};

  for (const fact of series) {
    const value = Number(fact.val);
    const end = parseDate(fact.end);
    const start = parseDate(fact.start);
    const fy = Number(fact.fy);
    const fp = String(fact.fp || "").toUpperCase().trim();
    if (!Number.isFinite(value) || !end || !start || !Number.isFinite(fy)) continue;

    const days = daysBetween(start, end);
    if (days <= 120) continue;
    if (!["Q1", "Q2", "Q3", "Q4", "FY"].includes(fp)) continue;

    byFy[fy] = byFy[fy] || {};
    byFy[fy][fp] = { end, value };
  }

  const derived = [];
  for (const [fy, d] of Object.entries(byFy)) {
    if (!d.Q1) continue;
    derived.push({ end: d.Q1.end, value: d.Q1.value, label: `FY${fy} Q1 (derived)` });

    if (d.Q2) derived.push({ end: d.Q2.end, value: d.Q2.value - d.Q1.value, label: `FY${fy} Q2 (derived)` });
    if (d.Q3 && d.Q2) derived.push({ end: d.Q3.end, value: d.Q3.value - d.Q2.value, label: `FY${fy} Q3 (derived)` });
    if ((d.FY || d.Q4) && d.Q3) {
      if (d.FY) derived.push({ end: d.FY.end, value: d.FY.value - d.Q3.value, label: `FY${fy} Q4 (derived FY-YTDQ3)` });
      else derived.push({ end: d.Q4.end, value: d.Q4.value - d.Q3.value, label: `FY${fy} Q4 (derived)` });
    }
  }

  return derived.sort((a, b) => a.end - b.end);
}

function secTtmQuarters(series) {
  let quarters = secDiscreteQuarterFacts(series);
  let method = "discrete";

  if (quarters.length < 4) {
    quarters = secQuartersFromYtd(series);
    method = "derived_ytd";
  }

  if (quarters.length < 4) return [null, [], method];
  const last4 = quarters.slice(-4);
  const ttm = last4.reduce((sum, q) => sum + q.value, 0);
  return [ttm, last4.map((q) => q.label), method];
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
