/**
 * fundamentalFacts.js — derive the scanner facts from a Screener snapshot.
 *
 * Every derived value uses only fields present in the cached snapshot (plus
 * the optional Yahoo current-ratio / enterprise-value enrichment). If an input
 * is missing, the fact is null — never estimated or silently defaulted.
 *
 * Formula notes (matching Screener.in ratio definitions where available):
 *   PEG Ratio            = Stock P/E / Profit growth 3Years
 *   Earnings yield       = trailing EBIT / Enterprise Value
 *   Interest Coverage    = EBIT / Interest (latest fiscal year)
 *   Debt to equity       = Borrowings / (Equity Capital + Reserves)
 *   Free cash flow 3/5Y  = sum of the last 3/5 annual Free Cash Flow rows
 *   Average OPM/ROCE     = arithmetic mean of last 5/10 annual values
 *   Latest-quarter growth = latest quarter vs same quarter one year earlier
 */

'use strict';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clean = (v) => String(v == null ? '' : v).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

function rowKey(table, names) {
  if (!table || !table.rows) return null;
  const wanted = (Array.isArray(names) ? names : [names]).map(n => n.toLowerCase());
  for (const key of Object.keys(table.rows)) {
    if (wanted.includes(key.toLowerCase())) return key;
  }
  return null;
}

function rowValues(table, names) {
  const key = rowKey(table, names);
  return key ? table.rows[key] : null;
}

function valueAt(table, names, periodLabel) {
  const vals = rowValues(table, names);
  if (!vals || !table.periods) return null;
  const idx = table.periods.findIndex(p => p.label === periodLabel);
  if (idx < 0) return null;
  const v = vals[idx];
  return isNum(v) ? v : null;
}

function periodLabels(table) {
  return (table?.periods || []).map(p => p.label);
}

function isTtm(label) {
  return /^ttm$/i.test(clean(label));
}

function annualLabels(table) {
  if (!table || !table.periods) return [];
  const all = table.periods.map(p => p.label).filter(l => l && !isTtm(l));
  const march = all.filter(l => /^mar\b/i.test(l));
  return march.length ? march : all;
}

function annualValues(table, names) {
  const vals = rowValues(table, names);
  if (!vals || !table.periods) return null;
  const out = [];
  table.periods.forEach((p, i) => {
    if (!isTtm(p.label)) out.push(vals[i]);
  });
  return out;
}

function lastN(values, n) {
  if (!Array.isArray(values) || values.length < n) return null;
  return values.slice(values.length - n);
}

function averageLastN(values, n) {
  const slice = lastN(values, n);
  if (!slice || slice.some(v => !isNum(v))) return null;
  return slice.reduce((a, b) => a + b, 0) / n;
}

function sumLastN(values, n) {
  const slice = lastN(values, n);
  if (!slice || slice.some(v => !isNum(v))) return null;
  return slice.reduce((a, b) => a + b, 0);
}

function trailing(table, names) {
  if (!table || !table.periods) return null;
  const vals = rowValues(table, names);
  if (!vals) return null;
  const ttmIdx = table.periods.findIndex(p => isTtm(p.label));
  if (ttmIdx >= 0 && isNum(vals[ttmIdx])) return vals[ttmIdx];
  const labels = annualLabels(table);
  if (!labels.length) return null;
  return valueAt(table, names, labels[labels.length - 1]);
}

function latestExactFrom(range, heading, field) {
  const h = range?.[heading];
  if (!h) return null;
  return isNum(h[field]) ? h[field] : null;
}

function cagrFromAnnual(annualValuesList, years) {
  if (!Array.isArray(annualValuesList) || annualValuesList.length < years + 1) return null;
  const latest = annualValuesList[annualValuesList.length - 1];
  const base = annualValuesList[annualValuesList.length - 1 - years];
  if (!isNum(latest) || !isNum(base) || base <= 0 || latest <= 0) return null;
  return (Math.pow(latest / base, 1 / years) - 1) * 100;
}

function growthPct(parsed, heading, field, years, annualRowNames) {
  const direct = latestExactFrom(parsed.ranges, heading, field);
  if (isNum(direct)) return direct;
  return cagrFromAnnual(annualValues(parsed.profitLoss, annualRowNames), years);
}

function yoyQuarterGrowth(parsed, rowNames) {
  const table = parsed.quarters;
  if (!table || !table.periods || table.periods.length < 5) return null;
  const vals = rowValues(table, rowNames);
  if (!vals) return null;
  const last = vals.length - 1;
  const latest = vals[last];
  const prior = vals[last - 4];
  if (!isNum(latest) || !isNum(prior) || prior <= 0) return null;
  return ((latest - prior) / prior) * 100;
}

function latestRowEntry(table, rowNames) {
  if (!table || !table.periods) return null;
  const key = rowKey(table, rowNames);
  if (!key) return null;
  const vals = table.rows[key];
  for (let i = vals.length - 1; i >= 0; i--) {
    if (isNum(vals[i])) return { value: vals[i], index: i, period: table.periods[i] };
  }
  return null;
}

function quarterPairDelta(table, rowNames) {
  if (!table || !table.periods) return null;
  const key = rowKey(table, rowNames);
  if (!key) return null;
  const vals = table.rows[key];
  const last = vals.length - 1;
  if (last < 1) return null;
  const a = vals[last];
  const b = vals[last - 1];
  if (!isNum(a) || !isNum(b)) return null;
  return a - b;
}

function promoterChange3Y(table) {
  if (!table || !table.periods) return null;
  const key = rowKey(table, ['Promoters']);
  if (!key) return null;
  const vals = table.rows[key];
  const annual = [];
  table.periods.forEach((p, i) => {
    const label = clean(p.label);
    const year = Number((label.match(/(\d{4})/) || [])[1]);
    const isMarch = /^mar\b/i.test(label);
    if (isMarch && Number.isFinite(year) && isNum(vals[i])) annual.push({ year, value: vals[i] });
  });
  if (annual.length < 2) return null;
  annual.sort((a, b) => a.year - b.year);
  const latest = annual[annual.length - 1];
  const base = annual.find(x => x.year === latest.year - 3);
  if (!base) return null;
  return latest.value - base.value;
}

function balanceSheetValue(table, names, label) {
  return valueAt(table, names, label);
}

function computePiotroski(parsed) {
  const plYears = annualLabels(parsed.profitLoss);
  if (plYears.length < 2) return null;
  const cur = plYears[plYears.length - 1];
  const prev = plYears[plYears.length - 2];

  const np1 = valueAt(parsed.profitLoss, ['Net Profit'], cur);
  const np0 = valueAt(parsed.profitLoss, ['Net Profit'], prev);
  const ta1 = balanceSheetValue(parsed.balanceSheet, ['Total Assets'], cur);
  const ta0 = balanceSheetValue(parsed.balanceSheet, ['Total Assets'], prev);
  const cfo1 = valueAt(parsed.cashFlow, ['Cash from Operating Activity'], cur);
  const borrow1 = balanceSheetValue(parsed.balanceSheet, ['Borrowings', 'Borrowing'], cur);
  const borrow0 = balanceSheetValue(parsed.balanceSheet, ['Borrowings', 'Borrowing'], prev);
  const eqCap1 = balanceSheetValue(parsed.balanceSheet, ['Equity Capital'], cur);
  const eqCap0 = balanceSheetValue(parsed.balanceSheet, ['Equity Capital'], prev);
  const sales1 = valueAt(parsed.profitLoss, ['Sales', 'Revenue'], cur);
  const sales0 = valueAt(parsed.profitLoss, ['Sales', 'Revenue'], prev);
  const opm1 = valueAt(parsed.profitLoss, ['OPM %'], cur);
  const opm0 = valueAt(parsed.profitLoss, ['OPM %'], prev);

  const roa1 = isNum(np1) && isNum(ta1) && ta1 > 0 ? np1 / ta1 : null;
  const roa0 = isNum(np0) && isNum(ta0) && ta0 > 0 ? np0 / ta0 : null;
  const turnover1 = isNum(sales1) && isNum(ta1) && ta1 > 0 ? sales1 / ta1 : null;
  const turnover0 = isNum(sales0) && isNum(ta0) && ta0 > 0 ? sales0 / ta0 : null;
  const lev1 = isNum(borrow1) && isNum(ta1) && ta1 > 0 ? borrow1 / ta1 : null;
  const lev0 = isNum(borrow0) && isNum(ta0) && ta0 > 0 ? borrow0 / ta0 : null;

  const components = [
    { key: 'positiveRoa', label: 'Positive ROA', value: isNum(roa1) ? roa1 > 0 : null },
    { key: 'positiveCfo', label: 'Positive cash from operations', value: isNum(cfo1) ? cfo1 > 0 : null },
    { key: 'roaImproved', label: 'ROA higher than prior year', value: isNum(roa1) && isNum(roa0) ? roa1 > roa0 : null },
    { key: 'accruals', label: 'CFO exceeds net profit', value: isNum(cfo1) && isNum(np1) ? cfo1 > np1 : null },
    { key: 'leverageFell', label: 'Borrowings / total assets lower YoY', value: isNum(lev1) && isNum(lev0) ? lev1 < lev0 : null },
    // Prior-year current ratio is not on the public Screener page. Yahoo only
    // supplies the current ratio, so this standard F-score input stays unknown.
    { key: 'currentRatioImproved', label: 'Current ratio higher YoY', value: null },
    { key: 'noDilution', label: 'No increase in equity capital', value: isNum(eqCap1) && isNum(eqCap0) ? eqCap1 <= eqCap0 : null },
    { key: 'marginImproved', label: 'OPM higher YoY (gross-margin proxy)', value: isNum(opm1) && isNum(opm0) ? opm1 > opm0 : null },
    { key: 'turnoverImproved', label: 'Asset turnover higher YoY', value: isNum(turnover1) && isNum(turnover0) ? turnover1 > turnover0 : null },
  ];

  const passed = components.filter(c => c.value === true).length;
  const failed = components.filter(c => c.value === false).length;
  const unknown = components.filter(c => c.value == null).length;

  let meetsAtLeast8 = false;
  if (passed >= 8) meetsAtLeast8 = true;
  else if (passed + unknown < 8) meetsAtLeast8 = false;
  else meetsAtLeast8 = null; // could reach 8 only if unknown signals pass — cannot claim

  return {
    score: unknown === 0 ? passed : null,
    knownScore: passed,
    failed,
    unknown,
    meetsAtLeast8,
    components,
    period: cur,
    priorPeriod: prev,
  };
}

/**
 * @param {Object} parsed output of parseScreenerHtml
 * @param {Object} [yahoo] { currentRatio, enterpriseValueCr }
 */
function buildFundamentalFacts(parsed, yahoo = {}) {
  const m = parsed.metrics || {};
  const pl = parsed.profitLoss;
  const bs = parsed.balanceSheet;
  const cf = parsed.cashFlow;
  const ratios = parsed.ratios;

  const plYears = annualLabels(pl);
  const latestYear = plYears.length ? plYears[plYears.length - 1] : null;

  const salesGrowth10Pct = growthPct(parsed, 'compounded sales growth', 'y10', 10, ['Sales', 'Revenue']);
  const salesGrowth5Pct = growthPct(parsed, 'compounded sales growth', 'y5', 5, ['Sales', 'Revenue']);
  const salesGrowth3Pct = growthPct(parsed, 'compounded sales growth', 'y3', 3, ['Sales', 'Revenue']);
  const profitGrowth10Pct = growthPct(parsed, 'compounded profit growth', 'y10', 10, ['Net Profit']);
  const profitGrowth5Pct = growthPct(parsed, 'compounded profit growth', 'y5', 5, ['Net Profit']);
  const profitGrowth3Pct = growthPct(parsed, 'compounded profit growth', 'y3', 3, ['Net Profit']);

  const roceHistory = annualValues(ratios, ['ROCE %']);
  const opmHistory = annualValues(pl, ['OPM %']);
  const opmLatestRaw = opmHistory && opmHistory.length ? opmHistory[opmHistory.length - 1] : null;
  const opmPct = isNum(opmLatestRaw) ? opmLatestRaw : null;

  const bsPeriods = bs?.periods || [];
  const lastBsLabel = bsPeriods.length ? bsPeriods[bsPeriods.length - 1].label : null;
  const equityCapBs = lastBsLabel ? balanceSheetValue(bs, ['Equity Capital'], lastBsLabel) : null;
  const reservesBs = lastBsLabel ? balanceSheetValue(bs, ['Reserves'], lastBsLabel) : null;
  const borrowingsBs = lastBsLabel ? balanceSheetValue(bs, ['Borrowings', 'Borrowing'], lastBsLabel) : null;
  const equityBook = isNum(equityCapBs) && isNum(reservesBs) ? equityCapBs + reservesBs : null;
  const debtToEquity = isNum(borrowingsBs) && isNum(equityBook) && equityBook > 0 ? borrowingsBs / equityBook : null;

  const fcfAnnual = annualValues(cf, ['Free Cash Flow']);
  const fcf3YCr = sumLastN(fcfAnnual, 3);
  const fcf5YCr = sumLastN(fcfAnnual, 5);
  const cfoLastYearCr = latestYear ? valueAt(cf, ['Cash from Operating Activity'], latestYear) : null;

  const pbtTrailing = trailing(pl, ['Profit before tax']);
  const interestTrailing = trailing(pl, ['Interest']);
  const trailingEbit = isNum(pbtTrailing) && isNum(interestTrailing) ? pbtTrailing + interestTrailing : null;
  const enterpriseValueCr = isNum(yahoo.enterpriseValueCr) ? yahoo.enterpriseValueCr : null;
  const earningsYieldPct = isNum(trailingEbit) && isNum(enterpriseValueCr) && enterpriseValueCr > 0
    ? (trailingEbit / enterpriseValueCr) * 100 : null;

  const pbtAnnual = latestYear ? valueAt(pl, ['Profit before tax'], latestYear) : null;
  const interestAnnual = latestYear ? valueAt(pl, ['Interest'], latestYear) : null;
  let interestCoverage = null;
  if (isNum(pbtAnnual) && isNum(interestAnnual)) {
    const ebit = pbtAnnual + interestAnnual;
    if (interestAnnual > 0) interestCoverage = ebit / interestAnnual;
    else if (interestAnnual === 0 && ebit > 0) interestCoverage = Infinity;
  }

  const totalAssetsLatest = latestYear ? valueAt(bs, ['Total Assets'], latestYear) : null;
  const netProfitLatest = latestYear ? valueAt(pl, ['Net Profit'], latestYear) : null;
  const returnOnAssetsPct = isNum(netProfitLatest) && isNum(totalAssetsLatest) && totalAssetsLatest > 0
    ? (netProfitLatest / totalAssetsLatest) * 100 : null;

  const currentPrice = isNum(m.currentPrice) ? m.currentPrice : null;
  const high52 = isNum(m.high52) ? m.high52 : null;
  const bookValue = isNum(m.bookValue) ? m.bookValue : null;
  const pe = isNum(m.pe) ? m.pe : null;
  const priceToBook = isNum(currentPrice) && isNum(bookValue) && bookValue > 0 ? currentPrice / bookValue : null;
  const priceVs52wHighPct = isNum(currentPrice) && isNum(high52) && high52 > 0 ? (currentPrice / high52) * 100 : null;
  const pegRatio = isNum(pe) && isNum(profitGrowth3Pct) && profitGrowth3Pct !== 0 ? pe / profitGrowth3Pct : null;

  const q = parsed.shareholding?.quarterly;
  const y = parsed.shareholding?.yearly;
  const promoterEntry = latestRowEntry(q, ['Promoters']) || latestRowEntry(y, ['Promoters']);
  const fiiEntry = latestRowEntry(q, ['FIIs', 'FII']);
  const diiEntry = latestRowEntry(q, ['DIIs', 'DII']);

  const piotroski = computePiotroski(parsed);

  const facts = {
    // Valuation / market snapshot
    marketCapCr: numOrNull(m.marketCapCr),
    currentPrice,
    high52,
    low52: numOrNull(m.low52),
    pe,
    bookValue,
    priceToBook,
    dividendYieldPct: numOrNull(m.dividendYieldPct),
    rocePct: numOrNull(m.rocePct),
    roePct: numOrNull(m.roePct),
    priceVs52wHighPct,
    pegRatio,
    earningsYieldPct,
    enterpriseValueCr,

    // Growth and profitability
    salesGrowth10Pct,
    salesGrowth5Pct,
    salesGrowth3Pct,
    profitGrowth10Pct,
    profitGrowth5Pct,
    profitGrowth3Pct,
    opmPct,
    avgOpm5YPct: averageLastN(opmHistory, 5),
    avgRoce10YPct: averageLastN(roceHistory, 10),
    returnOnAssetsPct,
    debtToEquity,
    interestCoverage,
    currentRatio: isNum(yahoo.currentRatio) ? yahoo.currentRatio : null,
    fcf3YCr,
    fcf5YCr,
    cfoLastYearCr,
    industryPe: numOrNull(parsed.industryPe),
    latestQSalesGrowthYoyPct: yoyQuarterGrowth(parsed, ['Sales', 'Revenue']),
    latestQProfitGrowthYoyPct: yoyQuarterGrowth(parsed, ['Net Profit']),

    // Ownership
    promoterHoldingPct: promoterEntry ? promoterEntry.value : null,
    fiiHoldingPct: fiiEntry ? fiiEntry.value : null,
    diiHoldingPct: diiEntry ? diiEntry.value : null,
    promoterChangeQoQPct: quarterPairDelta(q, ['Promoters']),
    promoterChange3YPct: promoterChange3Y(y),
    fiiChangeQoQPct: quarterPairDelta(q, ['FIIs', 'FII']),
    diiChangeQoQPct: quarterPairDelta(q, ['DIIs', 'DII']),
    pledgedPct: numOrNull(m.pledgedPct),

    // Composite
    piotroski,
    piotroskiMeets8: piotroski ? piotroski.meetsAtLeast8 : null,

    // Metadata for display
    latestFiscalYear: latestYear,
    latestBalanceSheet: lastBsLabel,
  };

  return facts;
}

function numOrNull(v) {
  return isNum(v) ? v : null;
}

module.exports = {
  buildFundamentalFacts,
  computePiotroski,
  // exported for tests
  _helpers: {
    rowValues,
    valueAt,
    annualLabels,
    annualValues,
    averageLastN,
    sumLastN,
    trailing,
    cagrFromAnnual,
    promoterChange3Y,
  },
};
